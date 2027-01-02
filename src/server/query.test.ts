// SM1 to SM13, GR6, SR14, SR15, SR16, MC8, MC9, W11: end-to-end tests for `POST /api/v1/query`,
// MCP `query`, certainty-first combining, caller-scoped `catching_up`, `SM4` `queries:`, `SM6`/`SM10`
// live verification, `GR6` `related`, auth/bans/rate-limits/framing, and SQLite/PostgreSQL parity.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { snapshotOf } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { Kernel } from "../kernel/kernel";
import { cutPassages, PASSAGE_TEXT_BYTES_MAX, projectFallbackFieldsText } from "../kernel/passages";
import { PostgresKernel } from "../kernel/postgres";
import { projectFieldsText } from "../kernel/text";
import { CALIBRATION_DOORS, CALIBRATION_PAIRS } from "../kernel/vec/calibration";
import { sha256Bytes, VecFiller } from "../kernel/vec/filler";
import { PROBE_SENTENCE } from "../kernel/vec/models";
import { packQuantizedVec, quantizeInt8 } from "../kernel/vec/quantize";
import type { VecModelState, VecRowInput } from "../kernel/vec-store";
import { SECRET_FOLDERS } from "./atoms";
import type { Asker, Scope } from "./asker";
import { prepareFileDoc } from "./files/prepare";
import { SIGN_IN_SETTINGS_URN } from "./mcp/bans";
import { frameQueryPayload, LIST_LIMIT_BYTES } from "./mcp/frame";
import { ALL_TOOLS } from "./mcp/tools";
import { guardOf } from "./secrets";
import { runQuery, type QueryOutcome } from "./search/query";
import { loadSeedFresh } from "./seed/upgrade";
import { makeToken } from "./store/tokens";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { openVecRuntime, type VecEndpointConfig, type VecRuntime } from "./vec/runtime";

const SEED = snapshotOf(seedText as unknown as string, "seed/system.yaml");
const silentLog = { info() {}, error() {} };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES;
const pgTest = PG_URL ? test : test.skip;
const DIM = 8;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function sha256(text: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher("sha256").update(text).digest());
}

function normVec(raw: number[]): number[] {
  let sum = 0;
  for (const x of raw) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return raw.map(x => x / norm);
}

function vecForEmbed(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes(PROBE_SENTENCE.toLowerCase()) || lower.includes("private search")) {
    return normVec([0, 0, 0, 1, 0, 0, 0, 0]);
  }
  if (lower.includes("vec_high")) return normVec([1.0, 0, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_mid")) return normVec([0.72, 0.694, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_low_a")) return normVec([0.45, 0.893, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_low_b")) return normVec([0.32, 0.947, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_qmatch")) return normVec([0.78, 0.625, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_best_p")) return normVec([0.74, 0.672, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("vec_other_p")) return normVec([0.1, 0.995, 0, 0, 0, 0, 0, 0]);
  if (lower.includes("target_q")) return normVec([1.0, 0, 0, 0, 0, 0, 0, 0]);
  return normVec([0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5]);
}

function makeModel(opts: {
  calibrated?: boolean;
  sureHigh?: number | null;
  sureMid?: number | null;
  sureMarginFloor?: number | null;
  sureMarginGap?: number | null;
  doorMid?: number | null;
  doorSpread?: number | null;
  modelId?: string;
} = {}): VecModelState {
  const calibrated = opts.calibrated ?? true;
  return {
    model_id: opts.modelId ?? "fake-embed",
    dim: DIM,
    quant: "int8",
    prefix_id: "qwen3",
    digest: null,
    probe_vec: vecForEmbed(PROBE_SENTENCE),
    sure_high: calibrated ? (opts.sureHigh ?? 0.85) : null,
    sure_mid: calibrated ? (opts.sureMid ?? 0.60) : null,
    ...(opts.sureMarginFloor !== undefined ? { sure_margin_floor: opts.sureMarginFloor } : {}),
    ...(opts.sureMarginGap !== undefined ? { sure_margin_gap: opts.sureMarginGap } : {}),
    door_mid: opts.doorMid !== undefined ? opts.doorMid : null,
    door_spread: opts.doorSpread !== undefined ? opts.doorSpread : null,
    calibrated,
  };
}

interface FakeOllama {
  url: string;
  remoteHost: string | null;
  status: number;
  delayMs: number;
  errorBody: string | null;
  close(): Promise<void>;
}

async function createFakeOllama(): Promise<FakeOllama> {
  const state: FakeOllama = {
    url: "",
    remoteHost: null,
    status: 200,
    delayMs: 0,
    errorBody: null,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c as Buffer));
    req.on("end", async () => {
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);
      if (state.status !== 200) {
        res.writeHead(state.status, { "content-type": "application/json" });
        res.end(state.errorBody ?? JSON.stringify({ error: "secret-upstream-detail" }));
        return;
      }
      if (req.url === "/api/show") {
        const body: Record<string, unknown> = { details: { family: "qwen3" } };
        if (state.remoteHost !== null) body.remote_host = state.remoteHost;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      if (req.url === "/api/embed") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input?: string[]; model?: string };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: parsed.model ?? "fake-embed", embeddings: inputs.map(vecForEmbed) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  state.url = `http://127.0.0.1:${addr.port}`;
  return state;
}

function fakeEmbed(vec: number[]): Uint8Array {
  return packQuantizedVec(quantizeInt8(normVec(vec)));
}

async function finishBackfill(kernel: Kernel): Promise<void> {
  while (!(await kernel.vecAdvanceBackfill()).done) {}
}

let seedClaimClockMs = Date.now() + 60_000;

/** Writes exact deterministic `atom_vec` rows for `atomId` via `vecClaimQueue` + `vecWriteAtom`. */
async function seedExactAtomVec(
  kernel: Kernel,
  atomId: Id,
  gen: number,
  text: string,
  opts: {
    readonly vecOfPassage?: (heading: string, body: string, index: number) => number[];
    readonly vecOfQuestion?: (qText: string, index: number) => number[];
    readonly skipPassages?: boolean;
    readonly markdown?: boolean;
    readonly pathKey?: string;
    readonly corruptPassageHash?: boolean;
  } = {},
): Promise<void> {
  seedClaimClockMs += 100;
  const claimed = await kernel.vecClaimQueue({
    nowMs: seedClaimClockMs,
    quietMs: 0,
    leaseMs: 1,
    limit: 500,
  });
  const item = claimed.find(c => c.atomId === atomId);
  if (!item) {
    throw new Error(`atom ${atomId} not in vec_queue; claimed=${claimed.map(c => c.atomId).join(",")}`);
  }
  const token = item.token;
  const cut = cutPassages(text, { markdown: opts.markdown ?? true });
  const rows: VecRowInput[] = [];
  let chunkNo = 0;
  const pathKey = opts.pathKey ?? "text";

  if (!opts.skipPassages) {
    cut.passages.forEach((p, idx) => {
      const vec = opts.vecOfPassage ? opts.vecOfPassage(p.heading, p.text, idx) : vecForEmbed(`${p.heading}\n${p.text}`);
      const cHash = new Uint8Array(p.contentHash);
      if (opts.corruptPassageHash) cHash[0] = (cHash[0]! ^ 0xff) & 0xff;
      rows.push({
        chunkNo: chunkNo++,
        kind: "passage",
        pathKey,
        startU16: p.startU16,
        endU16: p.endU16,
        headingU16: p.headingU16,
        vec: fakeEmbed(vec),
        contentHash: cHash,
        inputHash: sha256(`p:${pathKey}:${p.text}`),
      });
    });
  }
  cut.questions.forEach((q, idx) => {
    const vec = opts.vecOfQuestion ? opts.vecOfQuestion(q.text, idx) : vecForEmbed(q.text);
    rows.push({
      chunkNo: chunkNo++,
      kind: "question",
      pathKey,
      startU16: q.startU16,
      endU16: q.endU16,
      headingU16: 0,
      vec: fakeEmbed(vec),
      contentHash: new Uint8Array(q.contentHash),
      inputHash: sha256(`q:${pathKey}:${q.text}`),
    });
  });

  const wr = await kernel.vecWriteAtom({ atomId, gen, token, rows });
  if (!wr.ok) throw new Error(`vecWriteAtom failed for ${atomId}: ${wr.reason}`);
}

async function createNoteType(kernel: Kernel, by?: Id): Promise<void> {
  const types = (await kernel.byUrn("types"))!;
  await kernel.create(
    {
      parent_id: types.id,
      doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
    },
    by,
  );
}

async function setupServerWithTestAskers(options: {
  endpoint?: () => VecEndpointConfig | null;
  quietMs?: number;
  now?: () => number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "atom-ask-srv-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let guestId = "";
  const askedBy = (req: Request): Asker => {
    const as = req.headers.get("x-test-as");
    if (as === null) return { user: guestId, how: "guest" };
    const session = req.headers.get("x-test-session");
    if (session !== null) return { user: as, how: "session", session };
    const said = JSON.parse(req.headers.get("x-test-token") ?? "{}") as Partial<Scope>;
    return {
      user: as,
      how: "token",
      scope: {
        token: "tok-test",
        permissions: said.permissions ?? [],
        atoms: said.atoms ?? null,
        ...(said.exact !== undefined ? { exact: said.exact } : {}),
        ...(said.app !== undefined ? { app: said.app } : {}),
      },
    };
  };

  const app: Started = await start(
    testSettings({ AVIOOS_STORE: join(dir, "atom.db"), AVIOOS_PORT: "0", AVIOOS_KEY_FILE: join(dir, "atom.key") }),
    silentLog,
    {
      askedBy: standingAskers(() => app.kernel, askedBy),
      flows: options.now ? { now: options.now } : undefined,
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: options.endpoint ?? (() => null),
        outageAskCooldownMs: 0,
        filler: {
          quietMs: options.quietMs ?? 60 * 60 * 1_000,
          noteRestMs: 60 * 60 * 1_000,
          backfillRestMs: 60 * 60 * 1_000,
          syncDuringFillIntervalMs: 0,
          statsCacheMs: 0,
        },
      },
    },
  );
  cleanups.push(() => app.stop());
  guestId = (await app.kernel.byUrn("user/guest"))!.id;
  const rootId = (await app.kernel.byUrn("user/root"))!.id;
  const userdirs = (await app.kernel.byUrn("userdirs"))!;
  await createNoteType(app.kernel, rootId);

  const callAsk = async (
    body: unknown,
    opts: { as?: Id; session?: string; guard?: boolean; token?: Partial<Scope> } = {},
  ) => {
    const headers: Record<string, string> = { host: `localhost:${app.port}`, "content-type": "application/json" };
    if (opts.as !== undefined) headers["x-test-as"] = opts.as;
    if (opts.session !== undefined) {
      headers["x-test-session"] = opts.session;
      if (opts.guard !== false) headers["x-atom-guard"] = guardOf(app.gate.key, opts.session);
    }
    if (opts.token !== undefined) headers["x-test-token"] = JSON.stringify(opts.token);
    const res = await fetch(`http://127.0.0.1:${app.port}/api/v1/query`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = text;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, body: json };
  };

  const callSearch = async (body: unknown, opts: { as: Id; session: string }) => {
    const res = await fetch(`http://127.0.0.1:${app.port}/api/v1/search`, {
      method: "POST",
      headers: {
        host: `localhost:${app.port}`,
        "content-type": "application/json",
        "x-test-as": opts.as,
        "x-test-session": opts.session,
        "x-atom-guard": guardOf(app.gate.key, opts.session),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status };
  };

  return { app, dir, guestId, rootId, userdirs, callAsk, callSearch };
}

async function issueRealToken(
  app: Started,
  ownerId: Id,
  opts: { permissions: string[]; atoms?: Id[] | null; exact?: boolean; app?: string },
): Promise<string> {
  const made = await app.kernel.transaction(tx =>
    makeToken(tx, ownerId, {
      label: `ask-tok-${Math.random().toString(36).slice(2, 8)}`,
      permissions: opts.permissions,
      atoms: opts.atoms ?? null,
      ...(opts.exact !== undefined ? { exact: opts.exact } : {}),
      days: 1,
    }),
  );
  return made.token;
}

async function mcpCall(
  app: Started,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) {
  const headers: Record<string, string> = {
    host: `localhost:${app.port}`,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  const body = await res.json();
  return { status: res.status, headers: res.headers, body: body as any };
}

async function runCoreAskParitySuite(
  kernel: Kernel,
  rootId: Id,
  userdirsId: Id,
  dataDir: string,
) {
  const ollama = await createFakeOllama();
  cleanups.push(() => ollama.close());
  const endpoint: VecEndpointConfig = {
    kind: "ollama_local",
    endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
  };
  const vec = openVecRuntime({
    kernel,
    log: silentLog,
    dataDirPath: dataDir,
    endpoint: () => endpoint,
    outageAskCooldownMs: 0,
    filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
  });
  cleanups.push(() => vec.stop());

  const folder = await kernel.create({ parent_id: userdirsId, doc: { name: "ParityAsk", type: "atom.folder" } }, rootId);
  const subHidden = await kernel.create({ parent_id: userdirsId, doc: { name: "HiddenParity", type: "atom.folder" } }, rootId);
  const roles = (await kernel.byUrn("roles"))!;
  const rbac = (await kernel.byUrn("rbac"))!;
  const users = (await kernel.byUrn("users"))!;
  const readerRole = await kernel.create({ parent_id: roles.id, doc: { name: `p-reader-${Math.random().toString(36).slice(2, 6)}`, type: "atom.role" } }, rootId);
  for (const perm of ["atom.get", "atom.list"]) {
    await kernel.create(
      { parent_id: readerRole.id, doc: { name: (await kernel.byUrn(`permission/${perm}`))!.id, type: "atom.role.permission" } },
      rootId,
    );
  }
  const alice = await kernel.create({ parent_id: users.id, doc: { name: `alice-${Math.random().toString(36).slice(2, 6)}`, type: "atom.user" } }, rootId);
  const pubRbac = await kernel.create({ parent_id: rbac.id, doc: { name: folder.id, type: "atom.rbac" } }, rootId);
  await kernel.create({ parent_id: pubRbac.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: readerRole.id } }, rootId);
  const aliceAsker: Asker = {
    user: alice.id,
    how: "token",
    scope: { token: "parity-tok", permissions: ["atom.get", "atom.list"], atoms: [folder.id] },
  };

  // 1. Words-only mode (before model is turned on): score null, type set, `under` excludes folder itself.
  const n1 = await kernel.create(
    {
      parent_id: folder.id,
      doc: {
        name: "Alpha Rotation",
        type: "atom.file.markdown",
        text: "# Rotation\n\nRotate cluster certificates every ninety days. See [[TopSecretNeighbor]] and [[VisibleLinked]].",
      },
    },
    rootId,
  );
  const offOut = await runQuery(kernel, vec, aliceAsker, {
    query: "certificates rotation schedule",
    under: folder.id,
    excludeSignIn: true,
  });
  expect(offOut.meaning).toBe("off");
  expect(offOut.calibrated).toBe(false);
  expect(offOut.passages[0]?.id).toBe(n1.id);
  expect(offOut.passages[0]?.type).toBe("atom.file.markdown");
  expect(offOut.passages[0]?.score).toBeNull();
  expect(offOut.passages[0]?.names.length).toBe(offOut.passages[0]?.path.length);
  expect(offOut.passages[0]?.names.slice(-2)).toEqual(["ParityAsk", offOut.passages[0]!.name]);

  // 2. Model enabled & calibrated, 10 old weak-meaning notes + 1 brand-new unembedded note (3 of 4 words).
  await kernel.vecSetModel(makeModel({ calibrated: true }));
  const meta = await kernel.vecMeta();
  const gen = meta.gen;
  await finishBackfill(kernel);

  const weakIds: Id[] = [];
  for (let i = 0; i < 10; i++) {
    const w = await kernel.create(
      {
        parent_id: folder.id,
        doc: { name: `OldWeak${i}`, type: "atom.file.markdown", text: `Unrelated archival record number ${i} about weather.` },
      },
      rootId,
    );
    weakIds.push(w.id);
    await seedExactAtomVec(kernel, w.id, gen, `Unrelated archival record number ${i} about weather.`, {
      vecOfPassage: () => [0.40, 0.916, 0, 0, 0, 0, 0, 0],
    });
  }
  const freshNote = await kernel.create(
    {
      parent_id: folder.id,
      doc: {
        name: "Disaster Recovery",
        type: "atom.file.markdown",
        text: "Our postgresql replica failover procedure runs automatically during regional outages.",
      },
    },
    rootId,
  );
  // Keep `freshNote` unembedded (in vec_queue).
  const catchOut = await runQuery(kernel, vec, aliceAsker, {
    query: "target_q postgresql replica failover runbook",
    limit: 5,
    under: folder.id,
    excludeSignIn: true,
  });
  expect(catchOut.meaning).toBe("catching_up");
  expect(catchOut.passages[0]?.id).toBe(freshNote.id);
  expect(catchOut.passages[0]?.found_by).toBe("words");
  expect(catchOut.passages[0]?.sure).toBe("low");

  // 3. SM4 `queries:` returns highest-scoring live passage (never leaks queries text).
  const qText =
    "---\nqueries:\n  - secret frontmatter trigger question\n---\n\n# First\n\nOpening intro text.\n\n# Second\n\nDeep explanation of the failover timer.";
  const qNote = await kernel.create(
    { parent_id: folder.id, doc: { name: "Failover Guide", type: "atom.file.markdown", text: qText } },
    rootId,
  );
  await seedExactAtomVec(kernel, qNote.id, gen, qText, {
    vecOfPassage: (_h, _b, idx) => (idx === 0 ? [0.1, 0.995, 0, 0, 0, 0, 0, 0] : [0.76, 0.65, 0, 0, 0, 0, 0, 0]),
    vecOfQuestion: () => [0.92, 0.39, 0, 0, 0, 0, 0, 0],
  });
  const qRow = (await kernel.vecReadAtomRows([qNote.id], gen)).get(qNote.id)!.find(r => r.kind === "question")!;
  const qState = (await kernel.vecStateByAtomIds([qNote.id])).get(qNote.id)!;
  const qOnlyVec: VecRuntime = {
    ...vec,
    embedQuestion: req => vec.embedQuestion(req),
    syncAndScan: async () => ({
      ok: true,
      gen,
      lastSeq: qState.seq,
      hits: [{ atomId: qNote.id, chunkIdx: qRow.chunkNo, kind: "question", seq: qState.seq, score: 0.92, gen, segmentIndex: 0, slotIndex: 0 }],
    }),
  };
  const qOut = await runQuery(kernel, qOnlyVec, aliceAsker, {
    query: "target_q unrelated phrasing",
    limit: 5,
    under: folder.id,
    excludeSignIn: true,
  });
  const qHit = qOut.passages.find(p => p.id === qNote.id);
  expect(qHit).toBeDefined();
  expect(qHit!.names.length).toBe(qHit!.path.length);
  expect(qHit!.names.slice(-2)).toEqual(["ParityAsk", "Failover Guide"]);
  expect(qHit!.found_by).toBe("queries");
  expect(qHit!.heading).toBe("Second");
  expect(qHit!.text).not.toContain("secret frontmatter trigger");
  expect(["low", "middling"]).toContain(qHit!.sure);

  // 4. SM6 stale content_hash dropped.
  const staleNote = await kernel.create(
    { parent_id: folder.id, doc: { name: "StaleNote", type: "atom.file.markdown", text: "Original body for stale hash." } },
    rootId,
  );
  await seedExactAtomVec(kernel, staleNote.id, gen, "Original body for stale hash.", {
    vecOfPassage: () => [1, 0, 0, 0, 0, 0, 0, 0],
    corruptPassageHash: true,
  });
  const staleOut = await runQuery(kernel, vec, aliceAsker, {
    query: "target_q xyzzy",
    limit: 10,
    under: folder.id,
    excludeSignIn: true,
  });
  expect(staleOut.passages.some(p => p.id === staleNote.id)).toBe(false);

  // 5. Hidden note excluded from both results and `GR6` related.
  const secretNeighbor = await kernel.create(
    { parent_id: subHidden.id, doc: { name: "TopSecretNeighbor", type: "atom.file.markdown", text: "Secret doc." } },
    rootId,
  );
  const visNeighbor = await kernel.create(
    { parent_id: folder.id, doc: { name: "VisibleLinked", type: "atom.file.markdown", text: "Visible doc." } },
    rootId,
  );
  await kernel.applyEdgeDiff({
    fromId: n1.id,
    insertEdges: [
      { kind: "link", anchor_key: "topsecretneighbor", to_id: secretNeighbor.id },
      { kind: "link", anchor_key: "visiblelinked", to_id: visNeighbor.id },
    ],
  });
  const relOut = await runQuery(kernel, vec, aliceAsker, {
    query: "certificates rotation",
    limit: 5,
    under: folder.id,
    excludeSignIn: true,
  });
  const n1Hit = relOut.passages.find(p => p.id === n1.id)!;
  expect(n1Hit.related[0]).toEqual({ id: visNeighbor.id, name: "VisibleLinked", why: "links to" });
  expect(n1Hit.related.some(r => r.id === secretNeighbor.id)).toBe(false);

  // 6. SM10 pre-restart vectors (loaded via VecSync.#reload with startSeq >= st.seq) and mid-reload re-save.
  const preFolder = await kernel.create({ parent_id: userdirsId, doc: { name: `PreRestart-${Math.random().toString(36).slice(2, 6)}`, type: "atom.folder" } }, rootId);
  const preA = await kernel.create(
    { parent_id: preFolder.id, doc: { name: "PreA", type: "atom.file.markdown", text: "Pre-existing alpha body about glaciers." } },
    rootId,
  );
  const preB = await kernel.create(
    { parent_id: preFolder.id, doc: { name: "PreB", type: "atom.file.markdown", text: "Pre-existing beta body about deserts." } },
    rootId,
  );
  await seedExactAtomVec(kernel, preA.id, gen, "Pre-existing alpha body about glaciers.", {
    vecOfPassage: () => [1, 0, 0, 0, 0, 0, 0, 0],
  });
  await seedExactAtomVec(kernel, preB.id, gen, "Pre-existing beta body about deserts.", {
    vecOfPassage: () => [0, 0, 0, 0, 1, 0, 0, 0],
  });
  const preStateA = (await kernel.vecStateByAtomIds([preA.id])).get(preA.id)!;
  const preStateB = (await kernel.vecStateByAtomIds([preB.id])).get(preB.id)!;
  expect(preStateA.seq).toBeLessThan(preStateB.seq);

  const rootAsker: Asker = { user: rootId, how: "session", session: "root-restart" };
  const freshVec = openVecRuntime({
    kernel,
    log: silentLog,
    dataDirPath: join(dataDir, "fresh-pg"),
    endpoint: () => endpoint,
    outageAskCooldownMs: 0,
    filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
  });
  cleanups.push(() => freshVec.stop());
  const preOut = await runQuery(kernel, freshVec, rootAsker, {
    query: "target_q zephyr xylophone",
    limit: 5,
    under: preFolder.id,
    excludeSignIn: true,
  });
  expect(["on", "catching_up"]).toContain(preOut.meaning);
  expect(preOut.passages[0]?.id).toBe(preA.id);
  expect(preOut.passages[0]?.found_by).toBe("meaning");
  expect(preOut.passages[0]?.sure).toBe("high");
  expect(typeof preOut.passages[0]?.score).toBe("number");

  // Mid-reload re-save (both re-embedded and unembedded pending edit) never returns old passage.
  const midFolder = await kernel.create({ parent_id: userdirsId, doc: { name: `MidReload-${Math.random().toString(36).slice(2, 6)}`, type: "atom.folder" } }, rootId);
  const midA = await kernel.create(
    { parent_id: midFolder.id, doc: { name: "MidA", type: "atom.file.markdown", text: "Old stale passage alpha." } },
    rootId,
  );
  const midB = await kernel.create(
    { parent_id: midFolder.id, doc: { name: "MidB", type: "atom.file.markdown", text: "Old stale passage beta." } },
    rootId,
  );
  await seedExactAtomVec(kernel, midA.id, gen, "Old stale passage alpha.", {
    vecOfPassage: () => [1, 0, 0, 0, 0, 0, 0, 0],
  });
  await seedExactAtomVec(kernel, midB.id, gen, "Old stale passage beta.", {
    vecOfPassage: () => [0.95, 0.31, 0, 0, 0, 0, 0, 0],
  });
  const origSlice = kernel.vecReadSlice.bind(kernel);
  let mutated = false;
  (kernel as any).vecReadSlice = async (...args: Parameters<Kernel["vecReadSlice"]>) => {
    const page = await origSlice(...args);
    if (!mutated) {
      mutated = true;
      await kernel.update(midA.id, { doc: { name: "MidA", type: "atom.file.markdown", text: "Replaced brand new body alpha." } }, rootId);
      await seedExactAtomVec(kernel, midA.id, gen, "Replaced brand new body alpha.", {
        vecOfPassage: () => [0, 0, 0, 0, 1, 0, 0, 0],
      });
      await kernel.update(midB.id, { doc: { name: "MidB", type: "atom.file.markdown", text: "Edited body awaiting re-embed beta." } }, rootId);
    }
    return page;
  };
  const midVec = openVecRuntime({
    kernel,
    log: silentLog,
    dataDirPath: join(dataDir, "mid-pg"),
    endpoint: () => endpoint,
    outageAskCooldownMs: 0,
    filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
  });
  cleanups.push(() => midVec.stop());
  try {
    const midOut = await runQuery(kernel, midVec, rootAsker, {
      query: "target_q zephyr xylophone",
      limit: 5,
      under: midFolder.id,
      excludeSignIn: true,
    });
    expect(midOut.passages.some(p => p.text.includes("Old stale passage"))).toBe(false);
    expect(midOut.passages.some(p => p.id === midB.id)).toBe(false);
    for (const p of midOut.passages.filter(p => p.id === midA.id)) {
      expect(p.text).toBe("Replaced brand new body alpha.");
      expect(p.score ?? 0).toBeLessThan(0.1);
    }
  } finally {
    (kernel as any).vecReadSlice = origSlice;
  }
}

describe("POST /api/v1/query and MCP ask (SM1 to SM13, GR6, MC8, MC9)", () => {
  test("words-only mode (meaning: off), <= 1 passage per atom, type present, nothing_sure and MCP prefix", async () => {
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers();
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Docs", type: "atom.folder" } }, rootId);
    const md = [
      "# One",
      "Kubernetes ingress controller notes.",
      "",
      "# Two",
      "Kubernetes ingress routing rules.",
      "",
      "# Three",
      "Kubernetes ingress TLS termination.",
    ].join("\n");
    await app.kernel.create({ parent_id: folder.id, doc: { name: "Ingress", type: "atom.file.markdown", text: md } }, rootId);

    const res = await callAsk({ query: "kubernetes ingress", limit: 5 }, { as: rootId, session: "s-root" });
    expect(res.status).toBe(200);
    expect(res.body.meaning).toBe("off");
    expect(res.body.calibrated).toBe(false);
    expect(res.body.nothing_sure).toBe(false);
    expect(res.body.passages.length).toBe(1); // SM13: capped at <= 1 passage per atom
    for (const p of res.body.passages) {
      expect(p.type).toBe("atom.file.markdown");
      expect(p.score).toBeNull();
      expect(p.found_by).toBe("words");
    }

    // Empty question match sets nothing_sure: true.
    const miss = await callAsk({ query: "unobtainium xylophone zzz" }, { as: rootId, session: "s-root" });
    expect(miss.status).toBe(200);
    expect(miss.body.passages).toEqual([]);
    expect(miss.body.nothing_sure).toBe(true);

    // MCP `query` description and "Nothing sure was found." prefix on `nothing_sure`.
    const askDef = ALL_TOOLS.find(t => t.name === "query")!;
    expect(askDef.description).toBe(
      "Query notes and documents in your own words (a question, symptom, phrase, error, or keywords) and get the passages that match, each with its place. Start here when you want to find something by meaning or topic; use atom_search when you know the name or exact words. Every passage says how closely it matches the query (high, middling, low), not whether it is true. If nothing_sure is true, say that nothing certain was found instead of guessing. Read the whole note with atom_get when a passage is not enough.",
    );

    const tok = await issueRealToken(app, rootId, { permissions: ["atom.get", "atom.list"] });
    const init = await mcpCall(app, tok, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "ask-test", version: "1.0" },
    });
    const sid = init.headers.get("mcp-session-id")!;
    const mcpMiss = await mcpCall(app, tok, "tools/call", { name: "query", arguments: { query: "unobtainium xylophone zzz" } }, sid);
    expect(mcpMiss.status).toBe(200);
    expect(mcpMiss.body.result.isError).toBe(false);
    expect(mcpMiss.body.result.content[0].text.startsWith("Nothing sure was found.")).toBe(true);
    expect(mcpMiss.body.result.structuredContent.trusted.nothing_sure).toBe(true);

    // SM14: one cut, zero alias — old `/api/v1/ask`, old MCP `"ask"`, and old `question` field are refused.
    const oldRouteRes = await fetch(`http://127.0.0.1:${app.port}/api/v1/ask`, {
      method: "POST",
      headers: { host: `localhost:${app.port}`, "content-type": "application/json", "x-test-as": rootId, "x-test-session": "s-root", "x-atom-guard": guardOf(app.gate.key, "s-root") },
      body: JSON.stringify({ query: "kubernetes" }),
    });
    expect(oldRouteRes.status).toBe(404);
    const oldFieldRes = await callAsk({ question: "kubernetes" } as unknown as Record<string, unknown>, { as: rootId, session: "s-root" });
    expect(oldFieldRes.status).toBe(400);
    expect(oldFieldRes.body.error).toBe("input.invalid");
    const mcpOldName = await mcpCall(app, tok, "tools/call", { name: "ask", arguments: { query: "kubernetes" } }, sid);
    expect(mcpOldName.body.error?.code ?? (mcpOldName.body.result?.isError ? -32602 : 0)).toBeLessThan(0);
    const mcpOldField = await mcpCall(app, tok, "tools/call", { name: "query", arguments: { question: "kubernetes" } }, sid);
    expect(mcpOldField.body.error?.code).toBe(-32602);
  });

  test("unembedded new note (3 of 4 words) beats 10 weak-meaning older notes and reports catching_up; stale edited note gets same boost", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Catch", type: "atom.folder" } }, rootId);

    await app.kernel.vecSetModel(makeModel({ calibrated: true }));
    app.vec.notifyModelChanged(makeModel({ calibrated: true }));
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();

    // 10 embedded older notes with weak (low) meaning similarity (< 0.60).
    for (let i = 0; i < 10; i++) {
      const oldNote = await app.kernel.create(
        {
          parent_id: folder.id,
          doc: { name: `WeakOld${i}`, type: "atom.file.markdown", text: `Generic memo number ${i} about cafeteria menus.` },
        },
        rootId,
      );
      await seedExactAtomVec(app.kernel, oldNote.id, gen, `Generic memo number ${i} about cafeteria menus.`, {
        vecOfPassage: () => [0.42, 0.907, 0, 0, 0, 0, 0, 0],
      });
    }

    // 1 brand-new unembedded note holding 3 of 4 content words (stays in vec_queue because filler quietMs is 1 h).
    const freshNote = await app.kernel.create(
      {
        parent_id: folder.id,
        doc: {
          name: "Nightly Job",
          type: "atom.file.markdown",
          text: "Configure automatic backup rotation for primary storage volumes.",
        },
      },
      rootId,
    );

    const res = await callAsk(
      { query: "target_q automatic backup rotation schedule", limit: 5, under: folder.id },
      { as: rootId, session: "s-root" },
    );
    expect(res.status).toBe(200);
    expect(res.body.meaning).toBe("catching_up");
    expect(res.body.passages[0]?.id).toBe(freshNote.id);
    expect(res.body.passages[0]?.found_by).toBe("words");
    expect(res.body.passages[0]?.sure).toBe("low");
    expect(res.body.passages[1]?.found_by).toBe("meaning");

    // Edited note with stale content_hash also receives the unembedded low boost.
    const editedNote = await app.kernel.create(
      {
        parent_id: folder.id,
        doc: { name: "EditedNote", type: "atom.file.markdown", text: "Old placeholder before edit." },
      },
      rootId,
    );
    await seedExactAtomVec(app.kernel, editedNote.id, gen, "Old placeholder before edit.", {
      vecOfPassage: () => [0.1, 0.995, 0, 0, 0, 0, 0, 0],
    });
    await app.kernel.update(
      editedNote.id,
      { doc: { name: "EditedNote", type: "atom.file.markdown", text: "Freshly added ledger reconciliation steps after audit." } },
      rootId,
    );
    const resEdited = await callAsk(
      { query: "target_q ledger reconciliation audit", limit: 5, under: folder.id },
      { as: rootId, session: "s-root" },
    );
    expect(resEdited.status).toBe(200);
    expect(resEdited.body.passages[0]?.id).toBe(editedNote.id);
    expect(resEdited.body.passages[0]?.found_by).toBe("words");
  });

  test("certainty-first combining order and uncalibrated fail-closed mode", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Order", type: "atom.folder" } }, rootId);

    const model = makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60 });
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();

    // Exact name (high, words) -> tier 0
    const exactName = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "target_q cobalt turbine", type: "atom.file.markdown", text: "Overview." } },
      rootId,
    );
    // High meaning -> high tier 1 (must beat middling nameHoldsAllWords)
    const highMean = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "HighMean", type: "atom.file.markdown", text: "Deep turbine physics." } },
      rootId,
    );
    // Middling name holds all words -> middling tier 0
    const midName = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "Extra target_q cobalt turbine guide", type: "atom.file.markdown", text: "Notes." } },
      rootId,
    );
    // Middling all words in one passage -> middling tier 1
    const midAllInP = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "BodyAll", type: "atom.file.markdown", text: "All terms target_q cobalt turbine here." } },
      rootId,
    );
    // Middling meaning -> middling tier 2
    const midMean = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "MidMean", type: "atom.file.markdown", text: "Somewhat close note." } },
      rootId,
    );
    // Low unembedded (1 word in heading -> lowUnembeddedBoost) -> low tier 0
    const lowUnemb = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "UnembHead", type: "atom.file.markdown", text: "# Cobalt\n\nBrief mention." } },
      rootId,
    );
    // Low meaning -> low tier 1
    const lowMean = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "LowMean", type: "atom.file.markdown", text: "Distant similarity note." } },
      rootId,
    );
    // Low embedded single body word -> low tier 2
    const lowEmbWord = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "EmbWord", type: "atom.file.markdown", text: "One mention of turbine in body." } },
      rootId,
    );

    await seedExactAtomVec(app.kernel, highMean.id, gen, "Deep turbine physics.", { vecOfPassage: () => [0.95, 0.312, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(app.kernel, midMean.id, gen, "Somewhat close note.", { vecOfPassage: () => [0.72, 0.694, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(app.kernel, lowMean.id, gen, "Distant similarity note.", { vecOfPassage: () => [0.40, 0.916, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(app.kernel, lowEmbWord.id, gen, "One mention of turbine in body.", { vecOfPassage: () => [0.0, 0.0, 0.0, 0.0, 1, 0, 0, 0] });

    const ordered = await callAsk(
      { query: "target_q cobalt turbine", limit: 10, under: folder.id },
      { as: rootId, session: "s-root" },
    );
    expect(ordered.status).toBe(200);
    expect(ordered.body.calibrated).toBe(true);
    expect(ordered.body.passages.map((p: any) => p.id)).toEqual([
      exactName.id,
      highMean.id,
      midName.id,
      midAllInP.id,
      midMean.id,
      lowUnemb.id,
      lowMean.id,
      lowEmbWord.id,
    ]);

    // Uncalibrated model: raw score still returned, calibrated: false, meaning-only hits are low, exact name stays high.
    const uncal = makeModel({ calibrated: false });
    await app.kernel.vecSetModel(uncal);
    app.vec.notifyModelChanged(uncal);
    await finishBackfill(app.kernel);
    const { gen: gen2 } = await app.kernel.vecMeta();
    await seedExactAtomVec(app.kernel, highMean.id, gen2, "Deep turbine physics.", { vecOfPassage: () => [0.95, 0.312, 0, 0, 0, 0, 0, 0] });

    const uncalRes = await callAsk(
      { query: "target_q cobalt turbine", limit: 5, under: folder.id },
      { as: rootId, session: "s-root" },
    );
    expect(uncalRes.body.calibrated).toBe(false);
    expect(uncalRes.body.passages[0]?.id).toBe(exactName.id);
    expect(uncalRes.body.passages[0]?.sure).toBe("high");
    const hm = uncalRes.body.passages.find((p: any) => p.id === highMean.id);
    expect(hm.sure).toBe("low");
    expect(typeof hm.score).toBe("number");
  });

  test("SM4 frontmatter queries: returns best live passage, never leaks queries text, and falls back to opening passage (low)", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "QFolder", type: "atom.folder" } }, rootId);
    await app.kernel.vecSetModel(makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60 }));
    app.vec.notifyModelChanged(makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60 }));
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();

    const docWithP = "---\nqueries:\n  - hidden query phrase alpha\n---\n\n# Intro\n\nFirst block.\n\n# Answer\n\nDetailed failover explanation.";
    const nWithP = await app.kernel.create({ parent_id: folder.id, doc: { name: "WithP", type: "atom.file.markdown", text: docWithP } }, rootId);
    await seedExactAtomVec(app.kernel, nWithP.id, gen, docWithP, {
      vecOfPassage: (_h, _b, idx) => (idx === 0 ? [0.1, 0.995, 0, 0, 0, 0, 0, 0] : [0.95, 0.31, 0, 0, 0, 0, 0, 0]),
      vecOfQuestion: () => [0.96, 0.28, 0, 0, 0, 0, 0, 0],
    });

    const docNoP = "---\nqueries:\n  - hidden query phrase beta\n---\n\n# Opening\n\nOpening fallback paragraph.";
    const nNoP = await app.kernel.create({ parent_id: folder.id, doc: { name: "NoP", type: "atom.file.markdown", text: docNoP } }, rootId);
    await seedExactAtomVec(app.kernel, nNoP.id, gen, docNoP, {
      skipPassages: true,
      vecOfQuestion: () => [0.96, 0.28, 0, 0, 0, 0, 0, 0],
    });

    const res = await callAsk({ query: "target_q zephyr xylophone", limit: 5, under: folder.id }, { as: rootId, session: "s-root" });
    expect(res.status).toBe(200);
    const hitP = res.body.passages.find((p: any) => p.id === nWithP.id);
    expect(hitP.heading).toBe("Answer");
    expect(hitP.text).not.toContain("hidden query phrase");
    // When both direct passage and question hit the same passage, direct passage `meaning` wins.
    expect(hitP.found_by).toBe("meaning");
    expect(hitP.sure).toBe("high");

    const hitFallback = res.body.passages.find((p: any) => p.id === nNoP.id);
    expect(hitFallback.found_by).toBe("queries");
    expect(hitFallback.heading).toBe("Opening");
    expect(hitFallback.sure).toBe("low");
    expect(hitFallback.text).not.toContain("hidden query phrase");

    // Wide-road case where ONLY the `kind = 'question'` slot made top-K:
    // returns highest-scoring live passage, `found_by: "queries"`, capped at `"middling"` even if passage score >= sureHigh.
    const qRow = (await app.kernel.vecReadAtomRows([nWithP.id], gen)).get(nWithP.id)!.find(r => r.kind === "question")!;
    const qState = (await app.kernel.vecStateByAtomIds([nWithP.id])).get(nWithP.id)!;
    const qOnlyVec: VecRuntime = {
      ...app.vec,
      async embedQuestion(req) {
        return app.vec.embedQuestion(req);
      },
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: qState.seq,
          hits: [{ atomId: nWithP.id, chunkIdx: qRow.chunkNo, kind: "question", seq: qState.seq, score: 0.96, gen, segmentIndex: 0, slotIndex: 0 }],
        };
      },
    };
    const qOnlyOut = await runQuery(app.kernel, qOnlyVec, { user: rootId, how: "session", session: "s" }, {
      query: "target_q zephyr xylophone",
      limit: 5,
      under: folder.id,
      excludeSignIn: true,
    });
    const qOnlyHit = qOnlyOut.passages.find(p => p.id === nWithP.id)!;
    expect(qOnlyHit.found_by).toBe("queries");
    expect(qOnlyHit.heading).toBe("Answer");
    expect(qOnlyHit.sure).toBe("middling");
    expect(qOnlyHit.text).not.toContain("hidden query phrase");
  });

  test("SM6/SM10 stale drops and unavailable status (strictly 'unavailable', still answers by words)", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Verify", type: "atom.folder" } }, rootId);
    const model = makeModel({ calibrated: true });
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();

    const goodNote = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "GoodNote", type: "atom.file.markdown", text: "Zeppelin anchor instructions." } },
      rootId,
    );
    await seedExactAtomVec(app.kernel, goodNote.id, gen, "Zeppelin anchor instructions.", {
      vecOfPassage: () => [0.95, 0.31, 0, 0, 0, 0, 0, 0],
    });

    // SM10: fake VecRuntime returning a stale `seq` slot (`st.seq > hit.seq`) for `goodNote` must be dropped.
    const liveState = (await app.kernel.vecStateByAtomIds([goodNote.id])).get(goodNote.id)!;
    const staleVec: VecRuntime = {
      ...app.vec,
      async embedQuestion(req) {
        return app.vec.embedQuestion(req);
      },
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: liveState.seq,
          hits: [{ atomId: goodNote.id, chunkIdx: 0, kind: "passage", seq: Math.max(0, liveState.seq - 1), score: 0.99, gen, segmentIndex: 0, slotIndex: 0 }],
        };
      },
    };
    const staleSeqOut: QueryOutcome = await runQuery(app.kernel, staleVec, { user: rootId, how: "session", session: "s" }, {
      query: "target_q unmatchable",
      under: folder.id,
      excludeSignIn: true,
    });
    expect(staleSeqOut.passages.some(p => p.id === goodNote.id)).toBe(false);

    // Embedder HTTP error -> strictly `meaning: "unavailable"` (no upstream detail leaked), words still work.
    ollama.status = 500;
    ollama.errorBody = JSON.stringify({ error: "secret-upstream-detail" });
    const errRes = await callAsk({ query: "zeppelin anchor", under: folder.id }, { as: rootId, session: "s-root" });
    expect(errRes.status).toBe(200);
    expect(errRes.body.meaning).toBe("unavailable");
    expect(JSON.stringify(errRes.body)).not.toContain("secret-upstream-detail");
    expect(errRes.body.passages[0]?.id).toBe(goodNote.id);
    expect(errRes.body.passages[0]?.found_by).toBe("words");

    // Stopped (`needs_consent` via remote_host on /api/show) -> `unavailable` and words still work.
    ollama.status = 200;
    ollama.remoteHost = "https://remote.example";
    app.vec.retryNow();
    await app.vec.adminStatus(Date.now() + 60_000);
    const consentRes = await callAsk({ query: "zeppelin anchor", under: folder.id }, { as: rootId, session: "s-root" });
    expect(consentRes.status).toBe(200);
    expect(consentRes.body.meaning).toBe("unavailable");
    expect(consentRes.body.passages[0]?.id).toBe(goodNote.id);
  });

  test("SM2b/SR14/MC8/MC9/W11: auth, guard, scope clipping, exact, sign-in ban, shared SearchRate, and 64 KiB truncation", async () => {
    let clockMs = 1_700_000_000_000;
    const { app, rootId, userdirs, callAsk, callSearch } = await setupServerWithTestAskers({ now: () => clockMs });
    const users = (await app.kernel.byUrn("users"))!;
    const roles = (await app.kernel.byUrn("roles"))!;
    const rbac = (await app.kernel.byUrn("rbac"))!;
    const alice = await app.kernel.create({ parent_id: users.id, doc: { name: "alice-ask", type: "atom.user" } }, rootId);
    const role = await app.kernel.create({ parent_id: roles.id, doc: { name: "ask-role", type: "atom.role" } }, rootId);
    for (const p of ["atom.get", "atom.list"]) {
      await app.kernel.create({ parent_id: role.id, doc: { name: (await app.kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } }, rootId);
    }
    const pub = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "PubScope", type: "atom.folder" } }, rootId);
    const priv = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "PrivScope", type: "atom.folder" } }, rootId);
    const pubRbac = await app.kernel.create({ parent_id: rbac.id, doc: { name: pub.id, type: "atom.rbac" } }, rootId);
    await kernelAddUser(app.kernel, pubRbac.id, alice.id, role.id, rootId);
    const note = await app.kernel.create(
      { parent_id: pub.id, doc: { name: "ScopedNote", type: "atom.file.markdown", text: "Quasar calibration details." } },
      rootId,
    );

    // Guest refused (403)
    expect((await callAsk({ query: "quasar" })).status).toBe(403);
    // App-frame token refused (403)
    expect(
      (await callAsk({ query: "quasar" }, { as: alice.id, token: { permissions: ["atom.get"], app: { id: "some-app", place: pub.id } } })).status,
    ).toBe(403);
    // W11 guard refused when missing on session cookie auth (403)
    expect((await callAsk({ query: "quasar" }, { as: alice.id, session: "s-alice", guard: false })).status).toBe(403);

    // Place-scoped token clips path; exact: true only returns the exact atom.
    const scopedRes = await callAsk(
      { query: "quasar" },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [pub.id] } },
    );
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body.passages[0]?.id).toBe(note.id);
    expect(scopedRes.body.passages[0]?.path[0]).toBe(pub.id);
    expect(scopedRes.body.passages[0]?.names).toEqual(["PubScope", "ScopedNote"]);

    const exactRes = await callAsk(
      { query: "quasar" },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [pub.id], exact: true } },
    );
    expect(exactRes.status).toBe(200);
    expect(exactRes.body.passages).toEqual([]);

    // Non-oracle 404 on `under` outside caller scope
    expect((await callAsk({ query: "quasar", under: priv.id }, { as: alice.id, session: "s-alice" })).status).toBe(404);

    // `under` excludes the folder atom itself (alice with place-scoped token on `pub` holds `atom.get` on `pub`).
    const selfUnder = await callAsk(
      { query: "PubScope", under: pub.id },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [pub.id] } },
    );
    expect(selfUnder.status).toBe(200);
    expect(selfUnder.body.passages.some((p: any) => p.id === pub.id)).toBe(false);

    // MC8: settings/sign-in excluded on MCP `ask`
    const signIn = await app.kernel.byUrn(SIGN_IN_SETTINGS_URN);
    if (signIn) {
      const rootTok = await issueRealToken(app, rootId, { permissions: ["atom.get", "atom.list", "system.get", "system.list"] });
      const init = await mcpCall(app, rootTok, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "mc8-test", version: "1.0" },
      });
      const sid = init.headers.get("mcp-session-id")!;
      const mcpSignIn = await mcpCall(app, rootTok, "tools/call", { name: "query", arguments: { query: "sign-in" } }, sid);
      expect(mcpSignIn.body.result.structuredContent.untrusted_data.passages.some((p: any) => p.id === signIn.id)).toBe(false);
    }

    // Shared SearchRate (10/s) across search and ask -> 429 on 11th call.
    clockMs += 10_000;
    for (let i = 0; i < 6; i++) {
      expect((await callSearch({ q: "quasar" }, { as: alice.id, session: "s-alice" })).status).toBe(200);
    }
    for (let i = 0; i < 4; i++) {
      expect((await callAsk({ query: "quasar" }, { as: alice.id, session: "s-alice" })).status).toBe(200);
    }
    expect((await callAsk({ query: "quasar" }, { as: alice.id, session: "s-alice" })).status).toBe(429);

    // MC9: `frameQueryPayload` 64 KiB structural truncation sets `more: true` and `truncated: true`.
    const bigPassages = Array.from({ length: 10 }, (_, i) => ({
      id: `p-${i}`,
      path: [`p-${i}`],
      names: [`Big ${i}`],
      name: `Big ${i}`,
      type: "atom.file.markdown",
      heading: "Body",
      text: "A".repeat(12_000),
      updated_at: "2026-01-01T00:00:00.000Z",
      score: null,
      sure: "low",
      found_by: "words",
      related: [],
    }));
    const framed = frameQueryPayload(
      { passages: bigPassages, meaning: "off", calibrated: false, more: false, nothing_sure: true },
      LIST_LIMIT_BYTES,
    );
    expect(framed.truncated).toBe(true);
    expect(framed.more).toBe(true);
    expect(framed.passages.length).toBeLessThan(10);
  });

  test("GR6 related: <= 3 visible items, explicit edges before siblings, hidden excluded, max 20 siblings inspected", async () => {
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers();
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "RelFolder", type: "atom.folder" } }, rootId);
    const target = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "HubDoc", type: "atom.file.markdown", text: "Unique magnetosphere telemetry hub. See [[LinkOne]]." } },
      rootId,
    );
    const link1 = await app.kernel.create({ parent_id: folder.id, doc: { name: "LinkOne", type: "atom.file.markdown", text: "A" } }, rootId);
    const ref1 = await app.kernel.create({ parent_id: folder.id, doc: { name: "RefOne", type: "atom.file.markdown", text: "B" } }, rootId);
    await app.kernel.applyEdgeDiff({
      fromId: target.id,
      insertEdges: [
        { kind: "link", anchor_key: "linkone", to_id: link1.id },
        { kind: "ref", anchor_key: "k2", to_id: ref1.id },
      ],
    });
    for (let i = 0; i < 25; i++) {
      await app.kernel.create({ parent_id: folder.id, doc: { name: `Sib${i}`, type: "atom.file.markdown", text: "S" } }, rootId);
    }

    const res = await callAsk({ query: "magnetosphere telemetry", under: folder.id }, { as: rootId, session: "s-root" });
    expect(res.status).toBe(200);
    const rel = res.body.passages[0].related;
    expect(rel.length).toBe(3);
    expect(rel[0]).toEqual({ id: link1.id, name: "LinkOne", why: "links to" });
    expect(rel[1]).toEqual({ id: ref1.id, name: "RefOne", why: "references" });
    expect(rel[2].why).toBe("in the same folder");
  });

  test("whole-name-in-question tie-break prefers named atom inside same certainty level without crossing levels", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "NamedTie", type: "atom.folder" } }, rootId);
    const model = makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60 });
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();

    const jsonBig = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "json-bigint.md", type: "atom.file.markdown", text: "Big integer serialization notes." } },
      rootId,
    );
    const json5 = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "json5.md", type: "atom.file.markdown", text: "Alternate parser serialization notes." } },
      rootId,
    );
    const midNamed = await app.kernel.create(
      { parent_id: folder.id, doc: { name: "stringify.md", type: "atom.file.markdown", text: "General stringify notes." } },
      rootId,
    );
    // `json-bigint.md` scores slightly higher (0.97) than `json5.md` (0.90), both `high`;
    // `stringify.md` is named in the question too, but scores `middling` (0.72) so it must stay below both `high` hits.
    await seedExactAtomVec(app.kernel, jsonBig.id, gen, "Big integer serialization notes.", { vecOfPassage: () => [0.97, 0.243, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(app.kernel, json5.id, gen, "Alternate parser serialization notes.", { vecOfPassage: () => [0.90, 0.436, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(app.kernel, midNamed.id, gen, "General stringify notes.", { vecOfPassage: () => [0.72, 0.694, 0, 0, 0, 0, 0, 0] });

    const res = await callAsk(
      { query: "target_q What is the largest indentation JSON5.stringify accepts", limit: 5, under: folder.id },
      { as: rootId, session: "s-root" },
    );
    expect(res.status).toBe(200);
    expect(res.body.passages.map((p: any) => p.name)).toEqual(["json5.md", "json-bigint.md", "stringify.md"]);
    expect(res.body.passages[0]?.sure).toBe("high");
    expect(res.body.passages[1]?.sure).toBe("high");
    expect(res.body.passages[2]?.sure).toBe("middling");
  });

  test("SM2c names: matches path with clipping, hides parent names, exact: true, and MCP mcpShown framing", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs, callAsk } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const users = (await app.kernel.byUrn("users"))!;
    const roles = (await app.kernel.byUrn("roles"))!;
    const rbac = (await app.kernel.byUrn("rbac"))!;
    const alice = await app.kernel.create({ parent_id: users.id, doc: { name: "alice-names", type: "atom.user" } }, rootId);
    const role = await app.kernel.create({ parent_id: roles.id, doc: { name: "names-role", type: "atom.role" } }, rootId);
    for (const p of ["atom.get", "atom.list"]) {
      await app.kernel.create({ parent_id: role.id, doc: { name: (await app.kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } }, rootId);
    }
    const parentFolder = await app.kernel.create(
      { parent_id: userdirs.id, doc: { name: "SecretParentName", type: "atom.folder" } },
      rootId,
    );
    const nestedSub = await app.kernel.create(
      { parent_id: parentFolder.id, doc: { name: "NestedSub\u202eBidi\u0007", type: "atom.folder" } },
      rootId,
    );
    const subRbac = await app.kernel.create({ parent_id: rbac.id, doc: { name: nestedSub.id, type: "atom.rbac" } }, rootId);
    await kernelAddUser(app.kernel, subRbac.id, alice.id, role.id, rootId);
    const deepNote = await app.kernel.create(
      {
        parent_id: nestedSub.id,
        doc: { name: "DeepNote", type: "atom.file.markdown", text: "Unicorn nebula observation log." },
      },
      rootId,
    );
    const userdirsName = (await app.kernel.place(userdirs.id))!.name;

    // 1. Words-only: place-scoped caller at `nestedSub` sees clipped path & names (no parentFolder or userdirs name).
    const wordsScoped = await callAsk(
      { query: "unicorn nebula" },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [nestedSub.id] } },
    );
    expect(wordsScoped.status).toBe(200);
    const wp = wordsScoped.body.passages[0];
    expect(wp.path).toEqual([nestedSub.id, deepNote.id]);
    expect(wp.names).toEqual(["NestedSub\u202eBidi\u0007", "DeepNote"]);
    expect(wp.names).not.toContain("SecretParentName");
    expect(wp.names).not.toContain(userdirsName);

    // 2. `exact: true` on `deepNote` returns `[deepNote.id]` and `["DeepNote"]`.
    const exactScoped = await callAsk(
      { query: "unicorn nebula" },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [deepNote.id], exact: true } },
    );
    expect(exactScoped.status).toBe(200);
    expect(exactScoped.body.passages[0].path).toEqual([deepNote.id]);
    expect(exactScoped.body.passages[0].names).toEqual(["DeepNote"]);

    // 3. Meaning-on: place-scoped caller at `nestedSub` still gets clipped names with zero parent leaks.
    const model = makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60 });
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await finishBackfill(app.kernel);
    const { gen } = await app.kernel.vecMeta();
    await seedExactAtomVec(app.kernel, deepNote.id, gen, "Unicorn nebula observation log.", {
      vecOfPassage: () => [0.99, 0.141, 0, 0, 0, 0, 0, 0],
    });
    const meaningScoped = await callAsk(
      { query: "target_q completely unrelated query" },
      { as: alice.id, token: { permissions: ["atom.get"], atoms: [nestedSub.id] } },
    );
    expect(meaningScoped.status).toBe(200);
    const mp = meaningScoped.body.passages[0];
    expect(mp.found_by).toBe("meaning");
    expect(mp.path).toEqual([nestedSub.id, deepNote.id]);
    expect(mp.names).toEqual(["NestedSub\u202eBidi\u0007", "DeepNote"]);
    expect(mp.names).not.toContain("SecretParentName");
    expect(mp.names).not.toContain(userdirsName);

    // 4. MCP `ask` frames `names` with `mcpShown` (strips BiDi override and control chars).
    const tok = await issueRealToken(app, alice.id, { permissions: ["atom.get"], atoms: [nestedSub.id] });
    const init = await mcpCall(app, tok, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "names-test", version: "1.0" },
    });
    const sid = init.headers.get("mcp-session-id")!;
    const mcpRes = await mcpCall(app, tok, "tools/call", { name: "query", arguments: { query: "unicorn nebula" } }, sid);
    const mcpPassage = mcpRes.body.result.structuredContent.untrusted_data.passages[0];
    expect(mcpPassage.path).toEqual([nestedSub.id, deepNote.id]);
    expect(mcpPassage.names.length).toBe(2);
    expect(mcpPassage.names[0]).not.toContain("\u202e");
    expect(mcpPassage.names[0]).not.toContain("\u0007");
    expect(mcpPassage.names[1]).toBe("DeepNote");
  });

  test("SM10 pre-restart vectors and mid-reload re-save (SQLite full restart)", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const dir = mkdtempSync(join(tmpdir(), "atom-ask-restart-"));
    const dbFile = join(dir, "atom.db");
    const dataDir = join(dir, "data");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Process 1: seed store, enable calibrated model, write & embed notes (nA seq < nB seq == meta.seq).
    const k1 = await Kernel.open(dbFile, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(k1, SEED, silentLog);
    const rootId = (await k1.byUrn("user/root"))!.id;
    const userdirs = (await k1.byUrn("userdirs"))!;
    await createNoteType(k1, rootId);
    const folder = await k1.create({ parent_id: userdirs.id, doc: { name: "Restart", type: "atom.folder" } }, rootId);
    const model = makeModel({ calibrated: true });
    const { gen } = await k1.vecSetModel(model);
    await finishBackfill(k1);

    const nA = await k1.create({ parent_id: folder.id, doc: { name: "PreAlpha", type: "atom.file.markdown", text: "Pre-restart alpha glaciers." } }, rootId);
    const nB = await k1.create({ parent_id: folder.id, doc: { name: "PreBeta", type: "atom.file.markdown", text: "Pre-restart beta deserts." } }, rootId);
    await seedExactAtomVec(k1, nA.id, gen, "Pre-restart alpha glaciers.", { vecOfPassage: () => [1, 0, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(k1, nB.id, gen, "Pre-restart beta deserts.", { vecOfPassage: () => [0, 0, 0, 0, 1, 0, 0, 0] });
    const stateA = (await k1.vecStateByAtomIds([nA.id])).get(nA.id)!;
    const stateB = (await k1.vecStateByAtomIds([nB.id])).get(nB.id)!;
    expect(stateA.seq).toBeLessThan(stateB.seq);
    await k1.close();

    // Process 2: reopen Kernel + brand-new VecRuntime so VecSync.#reload assigns startSeq >= stateB.seq.
    const k2 = await Kernel.open(dbFile, { unindexed: SECRET_FOLDERS });
    cleanups.push(() => k2.close());
    const vec2 = openVecRuntime({
      kernel: k2,
      log: silentLog,
      dataDirPath: dataDir,
      endpoint: () => endpoint,
      outageAskCooldownMs: 0,
      filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
    });
    cleanups.push(() => vec2.stop());
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };
    const out = await runQuery(k2, vec2, rootAsker, {
      query: "target_q zephyr xylophone",
      limit: 5,
      under: folder.id,
      excludeSignIn: true,
    });
    expect(out.meaning).toBe("on");
    expect(out.passages[0]?.id).toBe(nA.id);
    expect(out.passages[0]?.found_by).toBe("meaning");
    expect(out.passages[0]?.sure).toBe("high");
    expect(typeof out.passages[0]?.score).toBe("number");

    // Process 3: atom re-saved (both re-embedded and awaiting re-embed) while VecSync.#reload runs.
    const midFolder = await k2.create({ parent_id: userdirs.id, doc: { name: "MidReload", type: "atom.folder" } }, rootId);
    const midA = await k2.create({ parent_id: midFolder.id, doc: { name: "MidA", type: "atom.file.markdown", text: "Old stale passage alpha." } }, rootId);
    const midB = await k2.create({ parent_id: midFolder.id, doc: { name: "MidB", type: "atom.file.markdown", text: "Old stale passage beta." } }, rootId);
    await seedExactAtomVec(k2, midA.id, gen, "Old stale passage alpha.", { vecOfPassage: () => [1, 0, 0, 0, 0, 0, 0, 0] });
    await seedExactAtomVec(k2, midB.id, gen, "Old stale passage beta.", { vecOfPassage: () => [0.95, 0.31, 0, 0, 0, 0, 0, 0] });

    const origSlice = k2.vecReadSlice.bind(k2);
    let mutated = false;
    (k2 as any).vecReadSlice = async (...args: Parameters<Kernel["vecReadSlice"]>) => {
      const page = await origSlice(...args);
      if (!mutated) {
        mutated = true;
        await k2.update(midA.id, { doc: { name: "MidA", type: "atom.file.markdown", text: "Replaced brand new body alpha." } }, rootId);
        await seedExactAtomVec(k2, midA.id, gen, "Replaced brand new body alpha.", { vecOfPassage: () => [0, 0, 0, 0, 1, 0, 0, 0] });
        await k2.update(midB.id, { doc: { name: "MidB", type: "atom.file.markdown", text: "Edited body awaiting re-embed beta." } }, rootId);
      }
      return page;
    };
    const vec3 = openVecRuntime({
      kernel: k2,
      log: silentLog,
      dataDirPath: join(dir, "data3"),
      endpoint: () => endpoint,
      outageAskCooldownMs: 0,
      filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
    });
    cleanups.push(() => vec3.stop());
    try {
      const midOut = await runQuery(k2, vec3, rootAsker, {
        query: "target_q zephyr xylophone",
        limit: 5,
        under: midFolder.id,
        excludeSignIn: true,
      });
      expect(midOut.passages.some(p => p.text.includes("Old stale passage"))).toBe(false);
      expect(midOut.passages.some(p => p.id === midB.id)).toBe(false);
      for (const p of midOut.passages.filter(p => p.id === midA.id)) {
        expect(p.text).toBe("Replaced brand new body alpha.");
        expect(p.score ?? 0).toBeLessThan(0.1);
      }
    } finally {
      (k2 as any).vecReadSlice = origSlice;
    }
  });

  pgTest("PostgreSQL parity: words-only, catching_up, SM4 queries:, SM6 stale drop, visibility and GR6 related", async () => {
    const dbName = `atom_ask_srv_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
    const admin = new Bun.SQL(PG_URL!);
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(PG_URL!);
    u.pathname = `/${dbName}`;
    const kernel = await PostgresKernel.open(u.toString(), { unindexed: SECRET_FOLDERS });
    const dir = mkdtempSync(join(tmpdir(), "atom-ask-pg-"));
    cleanups.push(async () => {
      await kernel.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await loadSeedFresh(kernel, SEED, silentLog);
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const userdirs = (await kernel.byUrn("userdirs"))!;
    await createNoteType(kernel, rootId);
    await runCoreAskParitySuite(kernel, rootId, userdirs.id, dir);
  });

  test("SM3 margin lift: multiple good notes rise, same-atom passages use 1 slot, <5 uses last, 1 atom no lift, hidden/filtered never leak, upgrade inherits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-ask-margin-"));
    const dbFile = join(dir, "store.sqlite");
    const ollama = await createFakeOllama();
    const kernel = await Kernel.open(dbFile, { unindexed: SECRET_FOLDERS });
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "qwen3-embedding:0.6b", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const vec = openVecRuntime({
      kernel,
      log: silentLog,
      dataDirPath: dir,
      endpoint: () => endpoint,
      outageAskCooldownMs: 0,
      filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
    });
    cleanups.push(async () => {
      await vec.stop();
      await kernel.close();
      await ollama.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await loadSeedFresh(kernel, SEED, silentLog);
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    const rolesId = (await kernel.byUrn("roles"))!.id;
    const usersId = (await kernel.byUrn("users"))!.id;
    const userdirs = (await kernel.byUrn("userdirs"))!;
    const readerRole = await kernel.create({ parent_id: rolesId, doc: { name: "margin-reader-role", type: "atom.role" } }, rootId);
    for (const perm of ["atom.get", "atom.list"]) {
      await kernel.create(
        { parent_id: readerRole.id, doc: { name: (await kernel.byUrn(`permission/${perm}`))!.id, type: "atom.role.permission" } },
        rootId,
      );
    }
    const readerUser = await kernel.create({ parent_id: usersId, doc: { name: "margin-reader", type: "atom.user" } }, rootId);
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };

    // Upgrade case: store['vec_model'] lacks sure_margin_floor/sure_margin_gap (undefined) for qwen3-embedding:0.6b -> inherits 0.35 / 0.15.
    const model = makeModel({ modelId: "qwen3-embedding:0.6b", calibrated: true, sureHigh: 0.60, sureMid: 0.55 });
    const { gen } = await kernel.vecSetModel(model);
    vec.notifyModelChanged(model);

    const openFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "OpenMargin", type: "atom.folder" } }, rootId);
    const closedFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "ClosedMargin", type: "atom.folder" } }, rootId);
    const soloFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "SoloMargin", type: "atom.folder" } }, rootId);
    const soloRbac = await kernel.create({ parent_id: rbacId, doc: { name: soloFolder.id, type: "atom.rbac" } }, rootId);
    await kernelAddUser(kernel, soloRbac.id, readerUser.id, readerRole.id, rootId);
    const readerAsker: Asker = {
      user: readerUser.id,
      how: "token",
      scope: { token: "margin-tok", permissions: ["atom.get", "atom.list"], atoms: [soloFolder.id] },
    };

    const cosVec = (c: number) => [c, Math.sqrt(Math.max(0, 1 - c * c)), 0, 0, 0, 0, 0, 0];

    // 1. Multiple good notes (0.48, 0.44, 0.40) + 4th (0.30) + 5th (0.20); two passages on note1 occupy ONE slot in fifth.
    const p1a = "Alpha first paragraph about garden compost.";
    const p1b = "Alpha second paragraph about mulch layers.";
    const n1 = await kernel.create({ parent_id: openFolder.id, doc: { name: "GardenA.md", type: "atom.file.markdown", text: `${p1a}\n\n${p1b}` } }, rootId);
    const n2 = await kernel.create({ parent_id: openFolder.id, doc: { name: "GardenB.md", type: "atom.file.markdown", text: "Beta paragraph about soil moisture." } }, rootId);
    const n3 = await kernel.create({ parent_id: openFolder.id, doc: { name: "GardenC.md", type: "atom.file.markdown", text: "Gamma paragraph about raised beds." } }, rootId);
    const n4 = await kernel.create({ parent_id: openFolder.id, doc: { name: "GardenD.md", type: "atom.file.markdown", text: "Delta paragraph about patio chairs." } }, rootId);
    const n5 = await kernel.create({ parent_id: openFolder.id, doc: { name: "GardenE.md", type: "atom.file.markdown", text: "Epsilon paragraph about window blinds." } }, rootId);
    await seedExactAtomVec(kernel, n1.id, gen, `${p1a}\n\n${p1b}`, { vecOfPassage: (_h, _b, i) => (i === 0 ? cosVec(0.48) : cosVec(0.44)) });
    await seedExactAtomVec(kernel, n2.id, gen, "Beta paragraph about soil moisture.", { vecOfPassage: () => cosVec(0.44) });
    await seedExactAtomVec(kernel, n3.id, gen, "Gamma paragraph about raised beds.", { vecOfPassage: () => cosVec(0.40) });
    await seedExactAtomVec(kernel, n4.id, gen, "Delta paragraph about patio chairs.", { vecOfPassage: () => cosVec(0.30) });
    await seedExactAtomVec(kernel, n5.id, gen, "Epsilon paragraph about window blinds.", { vecOfPassage: () => cosVec(0.20) });

    const res1 = await runQuery(kernel, vec, rootAsker, { query: "target_q zephyr", limit: 10, under: openFolder.id, excludeSignIn: true });
    const byName = new Map(res1.passages.map(p => [p.name, p]));
    expect(byName.get("GardenA.md")?.sure).toBe("middling"); // 0.48 - 0.20 = 0.28 >= 0.15
    expect(byName.get("GardenB.md")?.sure).toBe("middling"); // 0.44 - 0.20 = 0.24 >= 0.15
    expect(byName.get("GardenC.md")?.sure).toBe("middling"); // 0.40 - 0.20 = 0.20 >= 0.15
    expect(byName.get("GardenD.md")?.sure).toBe("low"); // 0.30 < 0.35 floor
    expect(byName.get("GardenE.md")?.sure).toBe("low");
    expect(res1.passages.every(p => p.sure !== "high")).toBe(true); // never lifts to high
    expect(res1.nothing_sure).toBe(false);

    // 2. Hidden-atom non-leakage (no `under`!): reader sees ONLY Solo.md (0.46) while 4 hidden notes sit at 0.20 in closedFolder.
    //    If hidden notes leaked into `fifth`, Solo.md would falsely lift to middling.
    const solo = await kernel.create({ parent_id: soloFolder.id, doc: { name: "Solo.md", type: "atom.file.markdown", text: "Single visible note." } }, rootId);
    await seedExactAtomVec(kernel, solo.id, gen, "Single visible note.", { vecOfPassage: () => cosVec(0.46) });
    for (let i = 0; i < 4; i++) {
      const h = await kernel.create({ parent_id: closedFolder.id, doc: { name: `Hidden${i}.md`, type: "atom.file.markdown", text: `Hidden decoy ${i}.` } }, rootId);
      await seedExactAtomVec(kernel, h.id, gen, `Hidden decoy ${i}.`, { vecOfPassage: () => cosVec(0.20) });
    }
    const readerSoloRes = await runQuery(kernel, vec, readerAsker, { query: "target_q zephyr", limit: 5, excludeSignIn: true });
    expect(readerSoloRes.passages.length).toBe(1);
    expect(readerSoloRes.passages[0]?.name).toBe("Solo.md");
    expect(readerSoloRes.passages[0]?.sure).toBe("low");
    expect(readerSoloRes.nothing_sure).toBe(true);

    // 3. 2 visible atoms (0.46 and 0.25) -> last seen (0.25) used as fifth -> 0.46 lifts to middling.
    //    Post-filter check: filtering out PairB.txt via `type: "atom.file.markdown"` drops PairA back to `low` (1 visible atom left).
    const pairFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "PairMargin", type: "atom.folder" } }, rootId);
    const pairA = await kernel.create({ parent_id: pairFolder.id, doc: { name: "PairA.md", type: "atom.file.markdown", text: "Strong short note." } }, rootId);
    const pairB = await kernel.create({ parent_id: pairFolder.id, doc: { name: "PairB.txt", type: "atom.file.text", text: "Unrelated short note." } }, rootId);
    await seedExactAtomVec(kernel, pairA.id, gen, "Strong short note.", { vecOfPassage: () => cosVec(0.46) });
    await seedExactAtomVec(kernel, pairB.id, gen, "Unrelated short note.", { vecOfPassage: () => cosVec(0.25) });
    const pairRes = await runQuery(kernel, vec, rootAsker, { query: "target_q zephyr", limit: 5, under: pairFolder.id, excludeSignIn: true });
    expect(pairRes.passages.find(p => p.name === "PairA.md")?.sure).toBe("middling");
    expect(pairRes.passages.find(p => p.name === "PairB.txt")?.sure).toBe("low");

    const filteredRes = await runQuery(kernel, vec, rootAsker, { query: "target_q zephyr", limit: 5, under: pairFolder.id, type: "atom.file.markdown", excludeSignIn: true });
    expect(filteredRes.passages.length).toBe(1);
    expect(filteredRes.passages[0]?.sure).toBe("low");

    // 4. Explicit null margin pair disables lift even for qwen3-embedding:0.6b.
    const noMarginModel = makeModel({
      modelId: "qwen3-embedding:0.6b",
      calibrated: true,
      sureHigh: 0.60,
      sureMid: 0.55,
      sureMarginFloor: null,
      sureMarginGap: null,
    });
    const { gen: gen2 } = await kernel.vecSetModel(noMarginModel);
    vec.notifyModelChanged(noMarginModel);
    const pair2TextA = "Strong short note second.";
    const pair2TextB = "Unrelated short note second.";
    await kernel.update(pairA.id, { doc: { name: "PairA.md", type: "atom.file.markdown", text: pair2TextA } }, rootId);
    await kernel.update(pairB.id, { doc: { name: "PairB.txt", type: "atom.file.text", text: pair2TextB } }, rootId);
    await seedExactAtomVec(kernel, pairA.id, gen2, pair2TextA, { vecOfPassage: () => cosVec(0.46) });
    await seedExactAtomVec(kernel, pairB.id, gen2, pair2TextB, { vecOfPassage: () => cosVec(0.25) });
    const noLiftRes = await runQuery(kernel, vec, rootAsker, { query: "target_q zephyr", limit: 5, under: pairFolder.id, excludeSignIn: true });
    expect(noLiftRes.passages.length).toBe(2);
    expect(noLiftRes.passages.find(p => p.name === "PairA.md")?.sure).toBe("low");

    // 5. Uncalibrated model never lifts.
    const uncal = makeModel({ modelId: "qwen3-embedding:0.6b", calibrated: false });
    const { gen: gen3 } = await kernel.vecSetModel(uncal);
    vec.notifyModelChanged(uncal);
    const pair3TextA = "Strong short note third.";
    const pair3TextB = "Unrelated short note third.";
    await kernel.update(pairA.id, { doc: { name: "PairA.md", type: "atom.file.markdown", text: pair3TextA } }, rootId);
    await kernel.update(pairB.id, { doc: { name: "PairB.txt", type: "atom.file.text", text: pair3TextB } }, rootId);
    await seedExactAtomVec(kernel, pairA.id, gen3, pair3TextA, { vecOfPassage: () => cosVec(0.46) });
    await seedExactAtomVec(kernel, pairB.id, gen3, pair3TextB, { vecOfPassage: () => cosVec(0.25) });
    const uncalRes = await runQuery(kernel, vec, rootAsker, { query: "target_q zephyr", limit: 5, under: pairFolder.id, excludeSignIn: true });
    expect(uncalRes.passages.length).toBe(2);
    expect(uncalRes.passages.find(p => p.name === "PairA.md")?.sure).toBe("low");
  });

  test("SM13: legacy fields rows dropped on read, rankScore aligns door scores, door-only never high, and K-door scaling", async () => {
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const endpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: { protocol: "ollama", url: ollama.url, model: "fake-embed", allowPrivateHttp: false, allowRemoteHttps: false },
    };
    const { app, rootId, userdirs } = await setupServerWithTestAskers({ endpoint: () => endpoint });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "SM13", type: "atom.folder" } }, rootId);
    const model = makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.60, doorMid: 0.70, doorSpread: 0.05 });
    const { gen } = await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await finishBackfill(app.kernel);

    const cosVec = (c: number) => [c, Math.sqrt(Math.max(0, 1 - c * c)), 0, 0, 0, 0, 0, 0];
    const docBody = "Body paragraph explaining quarterly planning.";
    const doorLines = Array.from({ length: 24 }, (_, i) => `  - door question number ${i + 1}`);
    const noteText = `---\ntags:\n  - legacy-only-tag\nqueries:\n${doorLines.join("\n")}\n---\n\n# Plan\n${docBody}`;
    const noteDoc = prepareFileDoc("markdown", { name: "DoorNote.md", type: "atom.file.markdown", text: noteText }, null);
    const note = await app.kernel.create({ parent_id: folder.id, doc: noteDoc }, rootId);

    const plainBody = "Plain rival paragraph with solid body match.";
    const rival = await app.kernel.create({ parent_id: folder.id, doc: { name: "Rival.md", type: "atom.file.markdown", text: `# Rival\n${plainBody}` } }, rootId);

    const bodyCut = cutPassages(noteText, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX, maxQueries: 24 });
    const rivalCut = cutPassages(`# Rival\n${plainBody}`, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX });
    const fieldsText = projectFieldsText(noteDoc.fields);
    const fieldsCut = cutPassages(fieldsText, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
    const makeRow = (chunkNo: number, kind: "passage" | "question", pathKey: string, startU16: number, endU16: number, headingU16: number, contentHash: Uint8Array, tag: string, v: number[]) => ({
      chunkNo,
      kind,
      pathKey,
      startU16,
      endU16,
      headingU16,
      vec: packQuantizedVec(quantizeInt8(Float32Array.from(v))),
      contentHash,
      inputHash: sha256Bytes(tag),
    });

    // Seed DoorNote with: legacy `fields` row (score 0.99!), body passage (0.50), and 24 doors (first at 0.75).
    const noteRows = [
      makeRow(0, "passage", "fields", fieldsCut.passages[0]!.startU16, fieldsCut.passages[0]!.endU16, -1, fieldsCut.passages[0]!.contentHash, "legacy-fields", cosVec(0.99)),
      makeRow(1, "passage", "text", bodyCut.passages[0]!.startU16, bodyCut.passages[0]!.endU16, bodyCut.passages[0]!.headingU16, bodyCut.passages[0]!.contentHash, "door-body", cosVec(0.50)),
      ...bodyCut.questions.map((q, i) =>
        makeRow(2 + i, "question", "text", q.startU16, q.endU16, -1, q.contentHash, `door-q-${i}`, cosVec(i === 0 ? 0.75 : 0.20)),
      ),
    ];
    await finishBackfill(app.kernel);
    const allClaims = await app.kernel.vecClaimQueue({ nowMs: Date.now() + 120_000, quietMs: 0, leaseMs: 60_000, limit: 10 });
    const noteClaimMap = new Map(allClaims.map(c => [c.atomId, c.token]));
    expect((await app.kernel.vecWriteAtom({ atomId: note.id, gen, token: noteClaimMap.get(note.id)!, rows: noteRows })).ok).toBe(true);
    expect((await app.kernel.vecWriteAtom({ atomId: rival.id, gen, token: noteClaimMap.get(rival.id)!, rows: [
      makeRow(0, "passage", "text", rivalCut.passages[0]!.startU16, rivalCut.passages[0]!.endU16, rivalCut.passages[0]!.headingU16, rivalCut.passages[0]!.contentHash, "rival-body", cosVec(0.68)),
    ] })).ok).toBe(true);

    const noteState = (await app.kernel.vecStateByAtomIds([note.id])).get(note.id)!;
    const rivalState = (await app.kernel.vecStateByAtomIds([rival.id])).get(rival.id)!;
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };

    // Case 1: Door score 0.75 clears K=1 (0.70) but stays BELOW K=24 (0.70 + 0.05 * (3.3417 - 2.3268) = ~0.7507).
    // Legacy `fields` row (0.99) MUST be dropped on read.
    // Adjusted door rankScore = 0.75 - (0.7507 - 0.60) = 0.5993 < Rival body 0.68 -> Rival ranks ahead!
    const runtime1: VecRuntime = {
      ...app.vec,
      async embedQuestion() {
        return {
          ok: true,
          gen,
          modelId: "fake-embed",
          calibrated: true,
          sureHigh: 0.85,
          sureMid: 0.60,
          sureMarginFloor: null,
          sureMarginGap: null,
          doorMid: 0.70,
          doorSpread: 0.05,
          qVec: quantizeInt8(Float32Array.from(cosVec(1.0))),
          vectorScan: "TypeScript",
        };
      },
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: Math.max(noteState.seq, rivalState.seq),
          hits: [
            { atomId: note.id, chunkIdx: 0, kind: "passage", seq: noteState.seq, score: 0.99, gen, segmentIndex: 0, slotIndex: 0 },
            { atomId: note.id, chunkIdx: 2, kind: "question", seq: noteState.seq, score: 0.75, gen, segmentIndex: 0, slotIndex: 1 },
            { atomId: rival.id, chunkIdx: 0, kind: "passage", seq: rivalState.seq, score: 0.68, gen, segmentIndex: 0, slotIndex: 2 },
            { atomId: note.id, chunkIdx: 1, kind: "passage", seq: noteState.seq, score: 0.50, gen, segmentIndex: 0, slotIndex: 3 },
          ],
        };
      },
    };
    const res1 = await runQuery(app.kernel, runtime1, rootAsker, { query: "target_q zephyr", limit: 5, under: folder.id, excludeSignIn: true });
    expect(res1.passages.every(p => !p.text.includes("legacy-only-tag"))).toBe(true);
    expect(res1.passages.every(p => p.heading !== "")).toBe(true);
    expect(res1.passages[0]?.name).toBe("Rival.md");
    const doorHit1 = res1.passages.find(p => p.name === "DoorNote.md")!;
    expect(doorHit1.sure).toBe("low"); // K=24 threshold > 0.75

    // Case 2: Stronger door score (0.98) clears K=24 -> DoorNote rises to `middling` (NEVER `high`) and beats Rival (0.68).
    const runtime2: VecRuntime = {
      ...runtime1,
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: Math.max(noteState.seq, rivalState.seq),
          hits: [
            { atomId: note.id, chunkIdx: 2, kind: "question", seq: noteState.seq, score: 0.98, gen, segmentIndex: 0, slotIndex: 0 },
            { atomId: rival.id, chunkIdx: 0, kind: "passage", seq: rivalState.seq, score: 0.68, gen, segmentIndex: 0, slotIndex: 1 },
            { atomId: note.id, chunkIdx: 1, kind: "passage", seq: noteState.seq, score: 0.50, gen, segmentIndex: 0, slotIndex: 2 },
          ],
        };
      },
    };
    const res2 = await runQuery(app.kernel, runtime2, rootAsker, { query: "target_q zephyr", limit: 5, under: folder.id, excludeSignIn: true });
    expect(res2.passages[0]?.name).toBe("DoorNote.md");
    expect(res2.passages[0]?.sure).toBe("middling"); // door-only NEVER reaches high
    expect(res2.passages[0]?.text).toContain(docBody);
    expect(res2.passages[0]?.text).not.toContain("door question number");

    // Case 3: Calibrated body model with failed-closed door calibration (`doorMid: null`).
    // Unshifted raw door score (0.98) stays honest in `score`, but does NOT enter `rankScore`
    // (falls back to live body 0.50 < Rival body 0.68) and `sure` fails closed to `low`.
    const runtime3: VecRuntime = {
      ...runtime2,
      async embedQuestion(req) {
        const base = await runtime1.embedQuestion(req);
        return base.ok ? { ...base, doorMid: null, doorSpread: null } : base;
      },
    };
    const res3 = await runQuery(app.kernel, runtime3, rootAsker, { query: "target_q zephyr", limit: 5, under: folder.id, excludeSignIn: true });
    expect(res3.passages[0]?.name).toBe("Rival.md");
    const doorHit3 = res3.passages.find(p => p.name === "DoorNote.md")!;
    expect(doorHit3.sure).toBe("low");
    expect(doorHit3.score).toBeCloseTo(0.98, 2);
  });

  test("SM13: a note with only properties falls back to them in both words and meaning arms while excluding tags and queries", async () => {
    const { app, rootId, userdirs } = await setupServerWithTestAskers();
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Cards", type: "atom.folder" } }, rootId);
    const md = [
      "---",
      "tags:",
      "  - zzcardtagonly",
      "queries:",
      "  - excluded card door prompt",
      "summary: Primary logistics vendor contact in Rotterdam",
      "email: vendor@example.test",
      "---",
      "",
    ].join("\n");
    const doc = prepareFileDoc("markdown", { name: "VendorCard.md", type: "atom.file.markdown", text: md }, null);
    const card = await app.kernel.create({ parent_id: folder.id, doc }, rootId);
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };

    // Words arm: matches `summary` / `email`, never `tags` / `queries`.
    const wordsHit = await runQuery(app.kernel, null, rootAsker, { query: "logistics vendor Rotterdam", limit: 5, under: folder.id, excludeSignIn: true });
    expect(wordsHit.passages.length).toBe(1);
    expect(wordsHit.passages[0]!.name).toBe("VendorCard.md");
    expect(wordsHit.passages[0]!.text).toContain("Primary logistics vendor contact in Rotterdam");
    expect(wordsHit.passages[0]!.text).not.toContain("zzcardtagonly");
    expect(wordsHit.passages[0]!.text).not.toContain("excluded card door prompt");

    expect((await runQuery(app.kernel, null, rootAsker, { query: "zzcardtagonly", limit: 5, under: folder.id, excludeSignIn: true })).passages).toEqual([]);
    // SM15: words arm matches frontmatter `queries:` at `low` certainty, returning fallback body properties and never the query text.
    const doorWordHit = await runQuery(app.kernel, null, rootAsker, { query: "excluded card door prompt", limit: 5, under: folder.id, excludeSignIn: true });
    expect(doorWordHit.passages.length).toBe(1);
    expect(doorWordHit.passages[0]!.sure).toBe("low");
    expect(doorWordHit.passages[0]!.text).toContain("Primary logistics vendor contact in Rotterdam");
    expect(doorWordHit.passages[0]!.text).not.toContain("excluded card door prompt");

    // Meaning arm: live-verifies the fallback `pathKey: "fields"` row hashed without tags/queries,
    // and drops a stale legacy row hashed with tags/queries.
    const model = makeModel({ calibrated: true, sureHigh: 0.85, sureMid: 0.6 });
    const { gen } = await app.kernel.vecSetModel(model);
    while (!(await app.kernel.vecAdvanceBackfill()).done) {}
    const [claim] = await app.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 1 });
    const fallbackCut = cutPassages(projectFallbackFieldsText(doc), { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX }).passages[0]!;
    const vBytes = packQuantizedVec(quantizeInt8(Float32Array.from(vecForEmbed("card"))));
    await app.kernel.vecWriteAtom({
      atomId: card.id,
      gen,
      token: claim!.token,
      rows: [
        {
          chunkNo: 0,
          kind: "passage",
          pathKey: "fields",
          startU16: fallbackCut.startU16,
          endU16: fallbackCut.endU16,
          headingU16: fallbackCut.headingU16,
          vec: vBytes,
          contentHash: fallbackCut.contentHash,
          inputHash: sha256Bytes("fallback-card"),
        },
      ],
    });
    const st = (await app.kernel.vecStateByAtomIds([card.id])).get(card.id)!;
    const fakeRuntime: VecRuntime = {
      ...app.vec,
      async embedQuestion() {
        return {
          ok: true,
          gen,
          modelId: model.model_id,
          calibrated: true,
          sureHigh: 0.85,
          sureMid: 0.6,
          sureMarginFloor: null,
          sureMarginGap: null,
          doorMid: null,
          doorSpread: null,
          qVec: quantizeInt8(Float32Array.from(vecForEmbed("card"))),
          vectorScan: "TypeScript",
        };
      },
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: st.seq,
          hits: [{ atomId: card.id, chunkIdx: 0, kind: "passage", seq: st.seq, score: 0.72, gen, segmentIndex: 0, slotIndex: 0 }],
        };
      },
    };
    const mHit = await runQuery(app.kernel, fakeRuntime, rootAsker, { query: "logistics", limit: 5, under: folder.id, excludeSignIn: true });
    expect(mHit.passages.length).toBe(1);
    expect(mHit.passages[0]!.name).toBe("VendorCard.md");
    expect(mHit.passages[0]!.found_by).toBe("both");
    expect(mHit.passages[0]!.text).toContain("Primary logistics vendor contact in Rotterdam");
    expect(mHit.passages[0]!.text).not.toContain("excluded-card-tag");

    // Stale legacy fields row (hashed with full projectFieldsText including tags/queries) is dropped on read.
    await app.kernel.update(card.id, { doc: { ...doc, text: md + "\n" } });
    const [claim2] = await app.kernel.vecClaimQueue({ nowMs: Date.now() + 120_000, quietMs: 0, limit: 1 });
    const legacyCut = cutPassages(projectFieldsText(doc.fields), { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX }).passages[0]!;
    await app.kernel.vecWriteAtom({
      atomId: card.id,
      gen,
      token: claim2!.token,
      rows: [
        {
          chunkNo: 0,
          kind: "passage",
          pathKey: "fields",
          startU16: legacyCut.startU16,
          endU16: legacyCut.endU16,
          headingU16: legacyCut.headingU16,
          vec: vBytes,
          contentHash: legacyCut.contentHash,
          inputHash: sha256Bytes("legacy-card"),
        },
      ],
    });
    const st2 = (await app.kernel.vecStateByAtomIds([card.id])).get(card.id)!;
    const staleRuntime: VecRuntime = {
      ...fakeRuntime,
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: st2.seq,
          hits: [{ atomId: card.id, chunkIdx: 0, kind: "passage", seq: st2.seq, score: 0.99, gen, segmentIndex: 0, slotIndex: 0 }],
        };
      },
    };
    const mStale = await runQuery(app.kernel, staleRuntime, rootAsker, { query: "unrelated zzz", limit: 5, under: folder.id, excludeSignIn: true });
    expect(mStale.passages).toEqual([]);
  });

  test("SM13: a running store upgrades its door calibration once, drops legacy fields rows, and ranks with door count", async () => {
    const calDim = 24;
    const basis = (idx: number): number[] => {
      const v = new Array<number>(calDim).fill(0);
      v[idx % calDim] = 1;
      return v;
    };
    const vecFor = (text: string): number[] => {
      if (text === PROBE_SENTENCE) return basis(0);
      const qi = CALIBRATION_PAIRS.findIndex(([q]) => q === text);
      if (qi >= 0) return basis(qi);
      const pi = CALIBRATION_PAIRS.findIndex(([, p]) => p === text);
      if (pi >= 0) return basis(pi);
      const di = CALIBRATION_DOORS.indexOf(text);
      if (di >= 0) return basis(di);
      if (text.includes("TargetDoor")) return basis(2);
      if (text.includes("RivalBody")) return basis(3);
      return basis(1);
    };
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { input?: string[] };
        const inputs = Array.isArray(body.input) ? body.input : [];
        return new Response(
          JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: vecFor(t) })), model: "beta14-e2e-model" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    cleanups.push(async () => srv.stop(true));

    const { app, rootId, userdirs } = await setupServerWithTestAskers();
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "Upgrade", type: "atom.folder" } }, rootId);
    const doorBody = "Body passage explaining backup restoration.";
    const doorMd = ["---", "tags:", "  - legacy-only-upgrade-tag", "queries:", "  - TargetDoor restore question", "---", "# Backup", doorBody].join("\n");
    const doorNote = await app.kernel.create(
      { parent_id: folder.id, doc: prepareFileDoc("markdown", { name: "TargetDoor.md", type: "atom.file.markdown", text: doorMd }, null) },
      rootId,
    );
    const rivalMd = "# Rival\nRivalBody discussion.";
    const rivalNote = await app.kernel.create(
      { parent_id: folder.id, doc: prepareFileDoc("markdown", { name: "RivalBody.md", type: "atom.file.markdown", text: rivalMd }, null) },
      rootId,
    );

    // Seed beta.14 vec_model WITHOUT `door_mid` / `door_spread`.
    const beta14: VecModelState = {
      model_id: "beta14-e2e-model",
      dim: calDim,
      quant: "int8",
      prefix_id: "none",
      digest: null,
      probe_vec: basis(0),
      sure_high: 0.85,
      sure_mid: 0.6,
      calibrated: true,
    };
    const { gen } = await app.kernel.vecSetModel(beta14);
    while (!(await app.kernel.vecAdvanceBackfill()).done) {}
    const claims = await app.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 10 });
    const dClaim = claims.find(c => c.atomId === doorNote.id)!;
    const rClaim = claims.find(c => c.atomId === rivalNote.id)!;
    const dCut = cutPassages(doorMd, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX });
    const rCut = cutPassages(rivalMd, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX });
    const dVec = packQuantizedVec(quantizeInt8(Float32Array.from(basis(2))));
    const legacyFieldVec = packQuantizedVec(quantizeInt8(Float32Array.from(basis(1))));
    const rVec = packQuantizedVec(quantizeInt8(Float32Array.from(basis(3))));
    await app.kernel.vecWriteAtom({
      atomId: doorNote.id,
      gen,
      token: dClaim.token,
      rows: [
        { chunkNo: 0, kind: "passage", pathKey: "fields", startU16: 0, endU16: 10, headingU16: -1, vec: legacyFieldVec, contentHash: sha256Bytes("legacy-only-upgrade-tag"), inputHash: sha256Bytes("lf") },
        { chunkNo: 1, kind: "passage", pathKey: "text", startU16: dCut.passages[0]!.startU16, endU16: dCut.passages[0]!.endU16, headingU16: dCut.passages[0]!.headingU16, vec: dVec, contentHash: dCut.passages[0]!.contentHash, inputHash: sha256Bytes("lb") },
        { chunkNo: 2, kind: "question", pathKey: "text", startU16: dCut.questions[0]!.startU16, endU16: dCut.questions[0]!.endU16, headingU16: -1, vec: dVec, contentHash: dCut.questions[0]!.contentHash, inputHash: sha256Bytes("lq") },
      ],
    });
    await app.kernel.vecWriteAtom({
      atomId: rivalNote.id,
      gen,
      token: rClaim.token,
      rows: [
        { chunkNo: 0, kind: "passage", pathKey: "text", startU16: rCut.passages[0]!.startU16, endU16: rCut.passages[0]!.endU16, headingU16: rCut.passages[0]!.headingU16, vec: rVec, contentHash: rCut.passages[0]!.contentHash, inputHash: sha256Bytes("rb") },
      ],
    });

    const filler = new VecFiller({
      kernel: app.kernel,
      endpoint: { url: `http://127.0.0.1:${srv.port}/v1/embeddings`, model: "beta14-e2e-model", kind: "local_http", protocol: "openai" } as any,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    filler.start();
    await filler.idle();
    await filler.close();

    // 1. Keys appeared without bumping vec_gen, and legacy fields row is gone.
    const metaAfter = await app.kernel.vecMeta();
    expect(metaAfter.gen).toBe(gen);
    expect(typeof metaAfter.model?.door_mid).toBe("number");
    expect(typeof metaAfter.model?.door_spread).toBe("number");
    const doorRowsAfter = (await app.kernel.vecReadAtomRows([doorNote.id], gen)).get(doorNote.id) ?? [];
    expect(doorRowsAfter.some(r => r.pathKey === "fields")).toBe(false);
    const doorQuestionRow = doorRowsAfter.find(r => r.kind === "question")!;
    const doorBodyRow = doorRowsAfter.find(r => r.kind === "passage")!;
    expect(doorQuestionRow).toBeDefined();
    expect(doorBodyRow).toBeDefined();

    // 2. Upgraded door calibration now governs ranking order (door 0.90 clears doorMid(K=1) -> middling, beats Rival body 0.65).
    const doorSt = (await app.kernel.vecStateByAtomIds([doorNote.id])).get(doorNote.id)!;
    const rivalSt = (await app.kernel.vecStateByAtomIds([rivalNote.id])).get(rivalNote.id)!;
    const upgradedRuntime: VecRuntime = {
      ...app.vec,
      async embedQuestion() {
        return {
          ok: true,
          gen,
          modelId: "beta14-e2e-model",
          calibrated: true,
          sureHigh: metaAfter.model!.sure_high,
          sureMid: metaAfter.model!.sure_mid,
          sureMarginFloor: null,
          sureMarginGap: null,
          doorMid: metaAfter.model!.door_mid!,
          doorSpread: metaAfter.model!.door_spread!,
          qVec: quantizeInt8(Float32Array.from(basis(2))),
          vectorScan: "TypeScript",
        };
      },
      async syncAndScan() {
        return {
          ok: true,
          gen,
          lastSeq: Math.max(doorSt.seq, rivalSt.seq),
          hits: [
            { atomId: doorNote.id, chunkIdx: doorQuestionRow.chunkNo, kind: "question", seq: doorSt.seq, score: 0.9, gen, segmentIndex: 0, slotIndex: 0 },
            { atomId: rivalNote.id, chunkIdx: 0, kind: "passage", seq: rivalSt.seq, score: 0.65, gen, segmentIndex: 0, slotIndex: 1 },
            { atomId: doorNote.id, chunkIdx: doorBodyRow.chunkNo, kind: "passage", seq: doorSt.seq, score: 0.45, gen, segmentIndex: 0, slotIndex: 2 },
          ],
        };
      },
    };
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };
    const out = await runQuery(app.kernel, upgradedRuntime, rootAsker, { query: "xyzzy restore", limit: 5, under: folder.id, excludeSignIn: true });
    expect(out.passages[0]?.name).toBe("TargetDoor.md");
    expect(out.passages[0]?.sure).toBe("middling");
    expect(out.passages[0]?.text).toContain(doorBody);
    expect(out.passages[0]?.text).not.toContain("legacy-only-upgrade-tag");
  });

  test("SM15: with meaning off, 200th frontmatter query finds note at low certainty with body text and 257th finds nothing", async () => {
    const { app, rootId, userdirs } = await setupServerWithTestAskers({ endpoint: () => null });
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "SM15Folder", type: "atom.folder" } }, rootId);
    const doorLines = Array.from({ length: 257 }, (_, i) => {
      const n = i + 1;
      if (n === 200) return `  - "e2equerytwohundred"`;
      if (n === 257) return `  - "e2equerytwofiveseven"`;
      return `  - "padentry_${n}"`;
    });
    const note = await app.kernel.create(
      {
        parent_id: folder.id,
        doc: {
          name: "ManyDoors.md",
          type: "atom.file.markdown",
          text: `---\nqueries:\n${doorLines.join("\n")}\n---\n\n# Body\n\nReal readable body passage.\n`,
        },
      },
      rootId,
    );
    const rootAsker: Asker = { user: rootId, how: "session", session: "s-root" };
    const hit = await runQuery(app.kernel, null, rootAsker, { query: "e2equerytwohundred", limit: 5, under: folder.id, excludeSignIn: true });
    expect(hit.meaning).toBe("off");
    expect(hit.passages.length).toBe(1);
    expect(hit.passages[0]!.id).toBe(note.id);
    expect(hit.passages[0]!.sure).toBe("low");
    expect(hit.passages[0]!.found_by).toBe("words");
    expect(hit.passages[0]!.text).toContain("Real readable body passage.");
    expect(hit.passages[0]!.text).not.toContain("e2equerytwohundred");

    const miss = await runQuery(app.kernel, null, rootAsker, { query: "e2equerytwofiveseven", limit: 5, under: folder.id, excludeSignIn: true });
    expect(miss.passages).toEqual([]);
  });
});

async function kernelAddUser(kernel: Kernel, rbacId: Id, userId: Id, roleId: Id, by: Id): Promise<void> {
  await kernel.create({ parent_id: rbacId, doc: { name: userId, type: "atom.rbac.user", role_id: roleId } }, by);
}

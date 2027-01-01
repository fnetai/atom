// SM1, SM3, SM6, SM8b, SM8c, SM9, SM10, SM11, SM12, DI14: end-to-end tests for the running
// server's vector runtime (`src/server/vec/runtime.ts`, wired in `src/server/start.ts`).

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBE_SENTENCE } from "../../kernel/vec/models";
import { vecScanTs } from "../../kernel/vec-scan";
import type { VecModelState } from "../../kernel/vec-store";
import { isLinkSweepCatchingUp } from "../links/sweep";
import type { Log } from "../serve";
import { readSettings } from "../settings";
import { start, type Started } from "../start";
import { acceptMeaningHitsForSnapshot, type VecEndpointConfig } from "./runtime";

const DIM = 8;

function vecFor(text: string): number[] {
  // Simple deterministic semantic-ish embedding:
  // "garden"/"tulip"/"flower"/"soil" -> axis 0
  // "bicycle"/"chain"/"pedal"/"wheel" -> axis 1
  // "rocket"/"orbit"/"launch"/"fuel" -> axis 2
  // probe sentence -> axis 3
  const lower = text.toLowerCase();
  const v: number[] = new Array<number>(DIM).fill(0);
  if (lower.includes("private search")) v[3] = 1;
  if (/garden|tulip|flower|soil|plant|rose/.test(lower)) v[0] = (v[0] ?? 0) + 1;
  if (/bicycle|bike|chain|pedal|wheel|brake/.test(lower)) v[1] = (v[1] ?? 0) + 1;
  if (/rocket|orbit|launch|fuel|space/.test(lower)) v[2] = (v[2] ?? 0) + 1;
  if (v.every(x => x === 0)) {
    const h = new Bun.CryptoHasher("sha256").update(lower).digest();
    const out: number[] = v.slice();
    for (let i = 4; i < DIM; i++) out[i] = (h[i]! - 128) / 128;
    let n2 = 0;
    for (const x of out) n2 += x * x;
    n2 = Math.sqrt(n2) || 1;
    return out.map(x => x / n2);
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return v.map(x => x / norm);
}

interface FakeOllama {
  port: number;
  url: string;
  remoteHost: string | null;
  remoteModel: string | null;
  embedCalls: string[];
  showCalls: number;
  onBeforeShow?: () => void;
  responseErrorBody: string | null;
  responseStatus: number;
  close(): Promise<void>;
  restart(): Promise<void>;
}

async function createFakeOllama(fixedPort = 0): Promise<FakeOllama> {
  let server: http.Server | null = null;
  let port = fixedPort;
  const state: FakeOllama = {
    port: 0,
    url: "",
    remoteHost: null,
    remoteModel: null,
    embedCalls: [],
    showCalls: 0,
    responseErrorBody: null,
    responseStatus: 200,
    async close() {
      if (server === null) return;
      const s = server;
      server = null;
      s.closeAllConnections?.();
      await new Promise<void>(resolve => s.close(() => resolve()));
    },
    async restart() {
      if (server !== null) return;
      const s = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", c => chunks.push(c as Buffer));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (state.responseStatus !== 200) {
            res.writeHead(state.responseStatus, { "content-type": "application/json" });
            res.end(state.responseErrorBody ?? JSON.stringify({ error: "secret-upstream-error-body" }));
            return;
          }
          if (req.url === "/api/show") {
            state.showCalls++;
            state.onBeforeShow?.();
            const payload: Record<string, unknown> = { details: { family: "qwen3" } };
            if (state.remoteHost !== null) payload.remote_host = state.remoteHost;
            if (state.remoteModel !== null) payload.remote_model = state.remoteModel;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
            return;
          }
          if (req.url === "/api/embed") {
            let parsed: { input?: string[]; model?: string } = {};
            try {
              parsed = JSON.parse(body) as { input?: string[]; model?: string };
            } catch {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "bad json" }));
              return;
            }
            const inputs = Array.isArray(parsed.input) ? parsed.input : [];
            state.embedCalls.push(...inputs);
            const embeddings = inputs.map(t => vecFor(t));
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ model: parsed.model ?? "fake-embed", embeddings }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise<void>(resolve => s.listen(port, "127.0.0.1", () => resolve()));
      const addr = s.address();
      if (addr && typeof addr === "object") port = addr.port;
      server = s;
      state.port = port;
      state.url = `http://127.0.0.1:${port}`;
    },
  };
  await state.restart();
  return state;
}

function makeModel(modelId = "fake-embed"): VecModelState {
  return {
    model_id: modelId,
    dim: DIM,
    quant: "int8",
    prefix_id: "none",
    digest: "sha256:fake",
    probe_vec: vecFor(PROBE_SENTENCE),
    sure_high: 0.6,
    sure_mid: 0.45,
    door_mid: null,
    door_spread: null,
    calibrated: true,
  };
}

function capturingLog(): { log: Log; lines: string[] } {
  const lines: string[] = [];
  const push = (...args: unknown[]) => {
    lines.push(args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  return {
    lines,
    log: {
      info: push,
      error: push,
    },
  };
}

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (pred(val)) return val;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs} ms; last=${JSON.stringify(val)}`);
    }
    await Bun.sleep(15);
  }
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("server vec runtime (e6: lifecycle, outage backoff, abort, status, logs)", () => {
  test("full lifecycle on running server: off -> on -> fill -> find -> Ollama gone -> words answer -> back -> new note -> off (0 B, 0 timers, 0 rows)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-life-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const storeFile = join(dir, "atom.db");
    const dataDir = join(dir, "data");
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const { log, lines } = capturingLog();

    let activeEndpoint: VecEndpointConfig | null = null;
    const settings = readSettings({
      AVIOOS_STORE: storeFile,
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });

    const app: Started = await start(settings, log, {
      vec: {
        dataDirPath: dataDir,
        endpoint: () => activeEndpoint,
        outageAskCooldownMs: 0,
        filler: {
          quietMs: 0,
          noteRestMs: 0,
          backfillRestMs: 0,
          syncDuringFillIntervalMs: 0,
          baseBackoffMs: 50,
          maxBackoffMs: 200,
          statsCacheMs: 0,
        },
      },
    });
    cleanups.push(() => app.stop());

    // 1. Starts OFF: 0 bytes RAM, 0 timers, 0 dlopen, 0 native files, 0 HTTP calls, 0 vector scan log.
    expect(app.vec.filler.hasTimer).toBe(false);
    expect(app.vec.scannerBackend()).toBeNull();
    expect(existsSync(join(dataDir, "native"))).toBe(false);
    expect(ollama.embedCalls.length).toBe(0);
    expect(ollama.showCalls).toBe(0);
    expect(lines.some(l => l.includes("vector scan:"))).toBe(false);
    expect(await app.vec.publicStatus()).toEqual({ enabled: false, disclosure: "off" });
    expect(app.vec.scannerBackend()).toBeNull();
    const offBefore = await app.vec.adminStatus();
    expect(offBefore.vectorScan).toBeNull();
    expect(offBefore.vectorScanDetail).toBeNull();
    const offAdmin = await app.vec.adminStatus();
    expect(offAdmin.state).toBe("off");
    expect(offAdmin.memoryBytes).toBe(0);
    expect(offAdmin.diskBytes).toBe(0);
    expect(offAdmin.vectorScan).toBeNull();

    // Seed types and two initial notes.
    const types = (await app.kernel.byUrn("types"))!;
    const noteType = await app.kernel.create({
      parent_id: types.id,
      doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
    });
    expect(noteType.id.length).toBeGreaterThan(0);
    const userdirs = (await app.kernel.byUrn("userdirs"))!;
    const folder = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "notes", type: "atom.folder" } });
    const gardenNote = await app.kernel.create({
      parent_id: folder.id,
      doc: { name: "SpringBeds", type: "note", text: "Plant tulip bulbs in rich garden soil." },
    });
    const bikeNote = await app.kernel.create({
      parent_id: folder.id,
      doc: { name: "Commuter", type: "note", text: "Oil the bicycle chain and check the brake pads." },
    });

    // 2. Turn ON against local fake Ollama.
    activeEndpoint = {
      kind: "ollama_local",
      endpoint: {
        protocol: "ollama",
        url: ollama.url,
        model: "fake-embed",
        allowPrivateHttp: false,
        allowRemoteHttps: false,
      },
    };
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);

    // 3. Notes fill and RAM index syncs.
    await waitFor(
      () => app.vec.adminStatus(),
      s => s.state === "on" && (s.ready ?? 0) >= 2 && s.memoryBytes > 0 && s.diskBytes > 0,
    );
    expect(app.vec.filler.hasTimer).toBe(false);
    expect(await app.vec.publicStatus()).toEqual({ enabled: true, disclosure: "local_ollama" });
    const onAdmin = await app.vec.adminStatus();
    expect(onAdmin.vectorScan).not.toBeNull();
    expect(onAdmin.displayUrl).toBeNull();

    // 4. Question finds the semantically matching note.
    const q1 = await app.vec.searchMeaning({
      question: "How should I plant flowers?",
      ownerId: "alice",
      lane: "person",
      limit: 5,
    });
    expect(q1.ok).toBe(true);
    if (!q1.ok) throw new Error("expected meaning hit");
    expect(q1.hits[0]?.atomId).toBe(gardenNote.id);
    expect(q1.hits.some(h => h.atomId === bikeNote.id)).toBe(true);
    const snapMeta = await app.kernel.vecMeta();
    expect(acceptMeaningHitsForSnapshot(q1, snapMeta).hits[0]?.atomId).toBe(gardenNote.id);

    // 5. Ollama goes away: words search (real kernel permission check) still answers; meaning returns unavailable.
    await ollama.close();
    const users = (await app.kernel.byUrn("users"))!;
    const alice = await app.kernel.create({
      parent_id: users.id,
      doc: { name: "alice@test", type: "atom.user" },
    });
    const rbac = (await app.kernel.byUrn("rbac"))!;
    const adminRole = (await app.kernel.byUrn("role/owner"))!;
    const listAtom = await app.kernel.create({
      parent_id: rbac.id,
      doc: { name: folder.id, type: "atom.rbac" },
    });
    await app.kernel.create({
      parent_id: listAtom.id,
      doc: { name: alice.id, type: "atom.rbac.user", role_id: adminRole.id },
    });
    await app.sweeper.drain();
    const mayGet = await app.kernel.can(alice.id, "atom.get", gardenNote.id);
    expect(mayGet).toBe(true);
    const wordHits = await app.kernel.findAs(alice.id, "atom.get", "tulip", 10, undefined, folder.id);
    expect(wordHits.atoms.some(a => a.id === gardenNote.id)).toBe(true);

    const qDown = await app.vec.searchMeaning({
      question: "How should I plant flowers?",
      ownerId: "alice",
      lane: "person",
      limit: 5,
    });
    expect(qDown.ok).toBe(false);
    if (qDown.ok) throw new Error("expected unavailable");
    expect(qDown.meaning).toBe("unavailable");
    expect(app.vec.filler.state).toBe("unavailable");

    // 6. Ollama comes back on the same port; save a new note -> fills -> found by meaning!
    await ollama.restart();
    const rocketNote = await app.kernel.create({
      parent_id: folder.id,
      doc: { name: "Orbital", type: "note", text: "Rocket fuel pumps must stay pressurized during launch." },
    });
    await waitFor(
      async () => {
        const res = await app.vec.searchMeaning({
          question: "How does a rocket reach orbit?",
          ownerId: "alice",
          lane: "person",
          limit: 5,
        });
        return res.ok ? res.hits[0]?.atomId ?? null : null;
      },
      top => top === rocketNote.id,
      5_000,
    );

    // 7. Turn OFF -> 0 bytes RAM, 0 timers, 0 rows left in atom_vec after drain.
    await app.kernel.vecSetModel(null);
    app.vec.notifyModelChanged(null);
    await waitFor(
      async () => {
        await app.vec.filler.idle();
        const db = new Database(storeFile, { readonly: true });
        try {
          const vecRows = (db.query("select count(*) as n from atom_vec").get() as { n: number }).n;
          const queueRows = (db.query("select count(*) as n from vec_queue").get() as { n: number }).n;
          return { vecRows, queueRows, mem: (await app.vec.adminStatus()).memoryBytes, timer: app.vec.filler.hasTimer };
        } finally {
          db.close();
        }
      },
      r => r.vecRows === 0 && r.mem === 0 && !r.timer,
    );
    expect(await app.vec.publicStatus()).toEqual({ enabled: false, disclosure: "off" });
    expect(app.vec.scannerBackend()).toBeNull();
    const offAfter = await app.vec.adminStatus();
    expect(offAfter.vectorScan).toBeNull();
    expect(offAfter.vectorScanDetail).toBeNull();

    // Security: zero question text or passage text leaked to logs.
    const allLogs = lines.join("\n");
    expect(allLogs).not.toContain("plant flowers");
    expect(allLogs).not.toContain("rocket reach orbit");
    expect(allLogs).not.toContain("tulip bulbs");
    expect(allLogs).not.toContain("brake pads");
    expect(allLogs).not.toContain("fuel pumps");
  });

  test("long Ollama outage backoff: 0 timers with empty queue; 60 s first 10 min then 5 min when notes wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-backoff-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    let fakeNow = 1_000_000;
    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log } = capturingLog();
    const deadEndpoint: VecEndpointConfig = {
      kind: "ollama_local",
      endpoint: {
        protocol: "ollama",
        url: "http://127.0.0.1:1",
        model: "fake-embed",
        allowPrivateHttp: false,
        allowRemoteHttps: false,
      },
    };
    const app = await start(settings, log, {
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: deadEndpoint,
        now: () => fakeNow,
        outageAskCooldownMs: 0,
        filler: {
          quietMs: 0,
          noteRestMs: 0,
          backfillRestMs: 0,
          baseBackoffMs: 2_000,
          maxBackoffMs: 60_000,
          longBackoffAfterMs: 10 * 60_000,
          longBackoffMs: 5 * 60_000,
          probeOnStart: true,
        },
      },
    });
    cleanups.push(() => app.stop());

    // 1. Enable model with NO notes waiting (empty store, backfill completes? Wait: turn on starts fillAfter, so finish backfill first by clearing fill_after).
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    const raw = new Database(join(dir, "atom.db"));
    raw.query("delete from store where name = 'vec_fill_after'").run();
    raw.query("delete from vec_queue").run();
    raw.close();

    app.vec.notifyModelChanged(model);
    // Re-clear fillAfter set by notifyModelChanged so queue is genuinely empty.
    const raw2 = new Database(join(dir, "atom.db"));
    raw2.query("delete from store where name = 'vec_fill_after'").run();
    raw2.query("delete from vec_queue").run();
    raw2.close();
    await app.vec.filler.idle();
    // Wait once more after clearing fillAfter.
    app.vec.retryNow();
    await app.vec.filler.idle();

    expect(app.vec.filler.state).toBe("unavailable");
    expect(app.vec.filler.hasTimer).toBe(false);

    // 2. Add a searchable note -> waiting work exists -> timer arms with backoff <= 60 s in first 10 min.
    const types = (await app.kernel.byUrn("types"))!;
    await app.kernel.create({ parent_id: types.id, doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
    const root = (await app.kernel.byUrn("userdirs"))!;
    await app.kernel.create({ parent_id: root.id, doc: { name: "Waiting", type: "note", text: "needs embedding" } });
    await app.vec.filler.idle();
    expect(app.vec.filler.hasTimer).toBe(true);
    const firstWait = app.vec.filler.breakerUntilMs - fakeNow;
    expect(firstWait).toBeGreaterThan(0);
    expect(firstWait).toBeLessThanOrEqual(60_000);

    // 3. Past 10 minutes of outage -> backoff expands up to 5 min (300,000 ms).
    fakeNow += 11 * 60_000;
    for (let i = 0; i < 8; i++) {
      app.vec.filler.noteExternalProbeUnavailable({ kind: "http_status", status: 503 }, fakeNow);
    }
    const longWait = app.vec.filler.breakerUntilMs - fakeNow;
    expect(longWait).toBe(5 * 60_000);
  });

  test("turn-off drops hits after scan (amendment #3) and aborts in-flight outside HTTP socket (amendment #4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-abort-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let serverSawRequest = false;
    let serverSawClose = false;
    let releaseServer: (() => void) | null = null;
    const slowServer = http.createServer((req, res) => {
      if (req.url === "/api/embed") {
        serverSawRequest = true;
        req.on("close", () => {
          serverSawClose = true;
        });
        res.socket?.on("close", () => {
          serverSawClose = true;
        });
        // Hold response open until test releases or client destroys socket.
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ embeddings: [vecFor("slow")] }));
          }
        }, 10_000);
        releaseServer = () => {
          clearTimeout(timer);
          res.destroy();
        };
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => slowServer.listen(0, "127.0.0.1", () => resolve()));
    const slowPort = (slowServer.address() as { port: number }).port;
    cleanups.push(async () => {
      releaseServer?.();
      slowServer.closeAllConnections?.();
      await new Promise<void>(resolve => slowServer.close(() => resolve()));
    });

    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log, lines } = capturingLog();
    const secretKey = "sk-super-secret-bearer-token-value";
    const app = await start(settings, log, {
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: {
          kind: "typed",
          leavesMachine: true,
          endpoint: {
            protocol: "ollama",
            url: `http://127.0.0.1:${slowPort}`,
            model: "outside-model",
            apiKey: secretKey,
            apiKeyOrigin: `http://127.0.0.1:${slowPort}`,
            allowPrivateHttp: false,
            allowRemoteHttps: false,
          },
        },
        filler: {
          probeOnStart: false,
          quietMs: 60_000,
        },
      },
    });
    cleanups.push(() => app.stop());

    const model = makeModel("outside-model");
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);

    // Check admin vs public status disclosure and URL sanitization.
    expect(await app.vec.publicStatus()).toEqual({ enabled: true, disclosure: "outside" });
    const admin = await app.vec.adminStatus();
    expect(admin.displayUrl).toBe(`http://127.0.0.1:${slowPort}`);
    expect(admin.displayUrl).not.toContain("pass");
    expect(admin.displayUrl).not.toContain("leak");

    // Start in-flight question against slow server.
    const secretQuestion = "confidential merger timeline question";
    const qPromise = app.vec.searchMeaning({
      question: secretQuestion,
      ownerId: "alice",
      lane: "person",
      timeoutMs: 10_000,
    });
    await waitFor(() => serverSawRequest, v => v === true, 3_000);

    // Turn OFF while request is in flight: must abort immediately AND close TCP connection.
    await app.kernel.vecSetModel(null);
    app.vec.notifyModelChanged(null);
    const qRes = await qPromise;
    expect(qRes.ok).toBe(false);
    if (!qRes.ok) expect(qRes.meaning).toBe("off");
    await waitFor(() => serverSawClose, v => v === true, 2_000);

    // Amendment #3: snapshot check drops hits when gen changed or turned off between scan and answer.
    const fakeHitResult = {
      ok: true as const,
      meaning: "on" as const,
      gen: 2,
      modelId: "outside-model",
      calibrated: true,
      sureHigh: 0.6,
      sureMid: 0.45,
      sureMarginFloor: null,
      sureMarginGap: null,
      hits: [
        {
          atomId: "a1",
          chunkIdx: 0,
          kind: "passage" as const,
          gen: 2,
          seq: 1,
          score: 0.9,
          segmentIndex: 0,
          slotIndex: 0,
        },
      ],
      vectorScan: "TypeScript" as const,
    };
    expect(acceptMeaningHitsForSnapshot(fakeHitResult, { gen: 2, model: model }).hits.length).toBe(1);
    expect(acceptMeaningHitsForSnapshot(fakeHitResult, { gen: 3, model: model })).toEqual({ meaning: "off", hits: [] });
    expect(acceptMeaningHitsForSnapshot(fakeHitResult, { gen: 2, model: null })).toEqual({ meaning: "off", hits: [] });

    // Security: neither secret key nor question text appears in logs.
    const joined = lines.join("\n");
    expect(joined).not.toContain(secretKey);
    expect(joined).not.toContain(secretQuestion);
  });

  test("local Ollama /api/show remote_host stops in needs_consent (0 texts, 0 probes, 0 timers), resumes when local, stays stopped across restart, and omits upstream error bodies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-disc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    let fakeNow = Date.now();
    const storeFile = join(dir, "atom.db");
    const keyFile = join(dir, "atom.key");

    const settings = readSettings({
      AVIOOS_STORE: storeFile,
      AVIOOS_KEY_FILE: keyFile,
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log, lines } = capturingLog();
    const makeOpts = () => ({
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: {
          kind: "ollama_local" as const,
          endpoint: {
            protocol: "ollama" as const,
            url: ollama.url,
            model: "fake-embed",
            allowPrivateHttp: false,
            allowRemoteHttps: false,
          },
        },
        scannerOptions: { testLibraryPath: join(dir, "does-not-exist.so") },
        now: () => fakeNow,
        showMaxAgeMs: 60_000,
        outageAskCooldownMs: 0,
        filler: { quietMs: 0, noteRestMs: 0, backfillRestMs: 0, statsCacheMs: 0 },
      },
    });
    const app = await start(settings, log, makeOpts());
    cleanups.push(() => app.stop());

    // 1. Start local Ollama -> resolves TS scanner directly (vecScanTs) and embeds.
    const types = (await app.kernel.byUrn("types"))!;
    await app.kernel.create({ parent_id: types.id, doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
    const root = (await app.kernel.byUrn("userdirs"))!;
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await waitFor(
      async () => ({ backend: app.vec.scannerBackend(), state: app.vec.filler.state }),
      s => s.backend !== null && s.state === "on",
      3_000,
    );
    expect(app.vec.scannerBackend()).toEqual({ backend: "TypeScript", detail: "TypeScript" });
    expect(app.vec.sync.scan).toBe(vecScanTs);
    expect(await app.vec.publicStatus()).toEqual({ enabled: true, disclosure: "local_ollama" });

    // 2. Flip /api/show to remote_host & advance past 60 s TTL -> save note AND ask question -> ZERO texts sent!
    const embedCountBeforeFlip = ollama.embedCalls.length;
    ollama.remoteHost = "https://ollama.com";
    fakeNow += 61_000;
    const secretNote = await app.kernel.create({
      parent_id: root.id,
      doc: { name: "PrivateFlipped", type: "note", text: "TOP_SECRET_MUST_NOT_LEAVE_AFTER_FLIP" },
    });
    await app.vec.filler.idle();
    const qFlipped = await app.vec.searchMeaning({
      question: "TOP_SECRET_QUESTION_AFTER_FLIP",
      ownerId: "alice",
      lane: "person",
    });
    expect(qFlipped.ok).toBe(false);
    if (!qFlipped.ok) expect(qFlipped.meaning).toBe("unavailable");
    expect(app.vec.filler.state).toBe("needs_consent");
    expect(app.vec.filler.hasTimer).toBe(false);
    expect(await app.vec.publicStatus()).toEqual({ enabled: false, disclosure: "stopped_needs_consent" });
    expect(ollama.embedCalls.length).toBe(embedCountBeforeFlip);
    expect(ollama.embedCalls.some(t => t.includes("TOP_SECRET_"))).toBe(false);

    // 3. Flip back to local & retryNow() ("Check again") -> resumes and embeds waiting note automatically!
    ollama.remoteHost = null;
    app.vec.retryNow();
    await waitFor(
      async () => ({ state: app.vec.filler.state, rows: (await app.kernel.vecReadAtomRows([secretNote.id], (await app.kernel.vecMeta()).gen)).get(secretNote.id)?.length ?? 0 }),
      s => s.state === "on" && s.rows > 0,
      3_000,
    );
    expect(await app.vec.publicStatus()).toEqual({ enabled: true, disclosure: "local_ollama" });

    // 4. Upstream 503 with secret body -> lastError carries status + kind ONLY; publicStatus exposes only 2 keys.
    ollama.responseStatus = 503;
    ollama.responseErrorBody = JSON.stringify({ error: "SECRET_UPSTREAM_BODY_MARKER" });
    fakeNow += 61_000;
    await app.vec.searchMeaning({ question: "trigger error", ownerId: "alice", lane: "person" });
    const admin = await app.vec.adminStatus();
    expect(admin.lastError).toEqual({ kind: "http_status", status: 503 });
    expect(JSON.stringify(admin)).not.toContain("SECRET_UPSTREAM_BODY_MARKER");
    expect(lines.join("\n")).not.toContain("SECRET_UPSTREAM_BODY_MARKER");
    expect(Object.keys(await app.vec.publicStatus()).sort()).toEqual(["disclosure", "enabled"]);

    // 5. Stop and RESTART fresh server while /api/show still reports remote_model -> enters needs_consent with 0 embed calls!
    await app.stop();
    ollama.responseStatus = 200;
    ollama.responseErrorBody = null;
    ollama.remoteModel = "qwen3-cloud";
    const embedCountBeforeRestart = ollama.embedCalls.length;
    const app2 = await start(settings, log, makeOpts());
    cleanups.push(() => app2.stop());
    await app2.vec.filler.idle();
    expect(app2.vec.filler.state).toBe("needs_consent");
    expect(app2.vec.filler.hasTimer).toBe(false);
    expect(await app2.vec.publicStatus()).toEqual({ enabled: false, disclosure: "stopped_needs_consent" });
    expect(ollama.embedCalls.length).toBe(embedCountBeforeRestart);
  });

  test("adminStatus triggers recovery after 30 s outage with empty queue, and total stays exact mid-fill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-admin-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    let fakeNow = Date.now();

    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log } = capturingLog();
    const app = await start(settings, log, {
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: {
          kind: "ollama_local",
          endpoint: {
            protocol: "ollama",
            url: ollama.url,
            model: "fake-embed",
            allowPrivateHttp: false,
            allowRemoteHttps: false,
          },
        },
        now: () => fakeNow,
        outageAskCooldownMs: 0,
        adminRecoveryCheckAfterMs: 30_000,
        filler: {
          quietMs: 0,
          noteRestMs: 0,
          backfillRestMs: 0,
          syncDuringFillIntervalMs: 60_000,
          statsCacheMs: 0,
          baseBackoffMs: 2_000,
        },
      },
    });
    cleanups.push(() => app.stop());

    // 1. Outage with empty queue (0 timers): stop Ollama -> enable -> clear fillAfter -> unavailable with no timer.
    await ollama.close();
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    const db = new Database(join(dir, "atom.db"));
    db.query("delete from store where name = 'vec_fill_after'").run();
    db.query("delete from vec_queue").run();
    db.close();
    app.vec.notifyModelChanged(model);
    const db2 = new Database(join(dir, "atom.db"));
    db2.query("delete from store where name = 'vec_fill_after'").run();
    db2.query("delete from vec_queue").run();
    db2.close();
    await app.vec.filler.idle();
    app.vec.retryNow();
    await app.vec.filler.idle();
    expect(app.vec.filler.state).toBe("unavailable");
    expect(app.vec.filler.hasTimer).toBe(false);

    // Restart Ollama and advance clock >= 30 s -> opening Settings (adminStatus) recovers automatically!
    await ollama.restart();
    fakeNow += 31_000;
    const recovered = await app.vec.adminStatus(fakeNow);
    expect(recovered.state).toBe("on");

    // 2. Total stays exact (never N-1) while filling 20 notes without intermediate syncs.
    const types = (await app.kernel.byUrn("types"))!;
    await app.kernel.create({ parent_id: types.id, doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
    const root = (await app.kernel.byUrn("userdirs"))!;
    const model2 = makeModel();
    await app.kernel.vecSetModel(model2);
    for (let i = 0; i < 20; i++) {
      await app.kernel.create({
        parent_id: root.id,
        doc: { name: `Note${i}`, type: "note", text: `garden tulip flower number ${i}` },
      });
    }
    const observedTotals: number[] = [];
    const origRequest = ollama.embedCalls;
    void origRequest;
    app.vec.notifyModelChanged(model2);
    const deadline = Date.now() + 5_000;
    while (app.vec.filler.state === "preparing" && Date.now() < deadline) {
      const s = await app.vec.adminStatus(fakeNow);
      if (s.total !== null) observedTotals.push(s.total);
      await Bun.sleep(1);
    }
    await app.vec.filler.idle();
    const finalStatus = await app.vec.adminStatus(fakeNow);
    expect(finalStatus.total).toBe(20);
    expect(finalStatus.ready).toBe(20);
    for (const t of observedTotals) {
      expect(t).toBe(20);
    }
  });

  test("security & kernel fixes: /api/show failure fails closed in filler, caller abort never cancels shared probe, and gen bump drops old query vector", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-sec-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    ollama.responseStatus = 500;
    ollama.responseErrorBody = JSON.stringify({ error: "SHOW_FAIL_SECRET_BODY" });

    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log } = capturingLog();
    const app = await start(settings, log, {
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: {
          kind: "ollama_local",
          endpoint: {
            protocol: "ollama",
            url: ollama.url,
            model: "fake-embed",
            allowPrivateHttp: false,
            allowRemoteHttps: false,
          },
        },
        outageAskCooldownMs: 0,
        filler: { quietMs: 0, noteRestMs: 0, backfillRestMs: 0, baseBackoffMs: 5_000, statsCacheMs: 0 },
      },
    });
    cleanups.push(() => app.stop());

    // 1. /api/show 500 fails closed in filler: breaker trips, ZERO /api/embed calls sent!
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await app.vec.filler.idle();
    expect(app.vec.filler.state).toBe("unavailable");
    expect(ollama.embedCalls.length).toBe(0);
    expect((await app.vec.adminStatus()).lastError).toEqual({ kind: "http_status", status: 500 });

    // 2. Restore Ollama; concurrent callers share one probe — Caller A aborting does NOT kill Caller B.
    ollama.responseStatus = 200;
    ollama.responseErrorBody = null;
    app.vec.retryNow();
    const acA = new AbortController();
    const qA = app.vec.searchMeaning({ question: "abort me", ownerId: "a", lane: "person", signal: acA.signal });
    const qB = app.vec.searchMeaning({ question: "keep me alive", ownerId: "b", lane: "person" });
    acA.abort();
    const [resA, resB] = await Promise.all([qA, qB]);
    expect(resA.ok).toBe(false);
    expect(resB.ok).toBe(true);

    // 3. Stale `noteExternalProbeOk` for an old gen is ignored.
    const curGen = (await app.kernel.vecMeta()).gen;
    const prevProbeAt = app.vec.filler.lastProbeAtMs;
    app.vec.filler.noteExternalProbeOk(curGen + 99, 123);
    expect(app.vec.filler.lastProbeAtMs).toBe(prevProbeAt);
  });

  test("adminStatus checks /api/show on needs_consent at most once per 30 s and resumes when local again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-e6-consent-status-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    ollama.remoteHost = "https://ollama.com";
    let fakeNow = Date.now();

    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log } = capturingLog();
    const app = await start(settings, log, {
      vec: {
        dataDirPath: join(dir, "data"),
        endpoint: {
          kind: "ollama_local",
          endpoint: {
            protocol: "ollama",
            url: ollama.url,
            model: "fake-embed",
            allowPrivateHttp: false,
            allowRemoteHttps: false,
          },
        },
        now: () => fakeNow,
        showMaxAgeMs: 60_000,
        outageAskCooldownMs: 0,
        adminRecoveryCheckAfterMs: 30_000,
        filler: { quietMs: 0, noteRestMs: 0, backfillRestMs: 0, statsCacheMs: 0 },
      },
    });
    cleanups.push(() => app.stop());

    const types = (await app.kernel.byUrn("types"))!;
    await app.kernel.create({
      parent_id: types.id,
      doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
    });
    const root = (await app.kernel.byUrn("userdirs"))!;
    const waiting = await app.kernel.create({
      parent_id: root.id,
      doc: { name: "WaitingLocal", type: "note", text: "garden tulip waiting for local" },
    });
    const model = makeModel();
    await app.kernel.vecSetModel(model);
    app.vec.notifyModelChanged(model);
    await app.vec.filler.idle();
    expect(app.vec.filler.state).toBe("needs_consent");
    expect(app.vec.filler.hasTimer).toBe(false);
    expect(ollama.embedCalls.length).toBe(0);

    // Still remote: calling adminStatus twice within 30 s sends exactly ONE /api/show and ZERO embeds.
    const showsBeforeRemote = ollama.showCalls;
    const s1 = await app.vec.adminStatus(fakeNow);
    const s2 = await app.vec.adminStatus(fakeNow + 10_000);
    expect(s1.state).toBe("needs_consent");
    expect(s2.state).toBe("needs_consent");
    expect(ollama.showCalls - showsBeforeRemote).toBe(1);
    expect(ollama.embedCalls.length).toBe(0);

    // Flip back to local and advance >= 30 s: /api/show observes 0 embeds before the local reply, then resumes to "on".
    let embedsAtShow = -1;
    ollama.onBeforeShow = () => {
      embedsAtShow = ollama.embedCalls.length;
    };
    ollama.remoteHost = null;
    fakeNow += 31_000;
    const resumed = await app.vec.adminStatus(fakeNow);
    expect(embedsAtShow).toBe(0);
    expect(resumed.state).toBe("on");
    expect(await app.vec.publicStatus()).toEqual({ enabled: true, disclosure: "local_ollama" });
    const rows = (await app.kernel.vecReadAtomRows([waiting.id], (await app.kernel.vecMeta()).gen)).get(waiting.id) ?? [];
    expect(rows.length).toBeGreaterThan(0);
  });

  test("link sweep and vec filler both run on startup, both finish without starving each other, and idle leaves zero timers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-vec-dual-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ollama = await createFakeOllama();
    cleanups.push(() => ollama.close());
    const settings = readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_PORT: "0",
      AVIOOS_UPDATES: "no",
    });
    const { log, lines } = capturingLog();
    const vecOpts = {
      dataDirPath: join(dir, "data"),
      endpoint: {
        kind: "ollama_local" as const,
        endpoint: {
          protocol: "ollama" as const,
          url: ollama.url,
          model: "fake-embed",
          allowPrivateHttp: false,
          allowRemoteHttps: false,
        },
      },
      filler: { quietMs: 0, noteRestMs: 0, backfillRestMs: 0, statsCacheMs: 0 },
    };

    // 1. Populate store with linked notes, then stop and force BOTH link sweep and vec fill pending.
    const app1 = await start(settings, log, { vec: vecOpts });
    const types = (await app1.kernel.byUrn("types"))!;
    await app1.kernel.create({
      parent_id: types.id,
      doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
    });
    const root = (await app1.kernel.byUrn("userdirs"))!;
    const rootUser = (await app1.kernel.byUrn("user/root"))!.id;
    const target = await app1.kernel.create(
      {
        parent_id: root.id,
        doc: { name: "TargetNote", type: "note", text: "garden tulip destination note" },
      },
      rootUser,
    );
    const noteIds: string[] = [target.id];
    for (let i = 0; i < 15; i++) {
      const n = await app1.kernel.create(
        {
          parent_id: root.id,
          doc: { name: `Linked${i}`, type: "note", text: `See [[TargetNote]] about flowers number ${i}` },
        },
        rootUser,
      );
      noteIds.push(n.id);
    }
    await app1.kernel.vecSetModel(makeModel());
    await app1.kernel.setLinkSweepState({ parser: "stale-parser", cursor: "" });
    await app1.stop();

    const db = new Database(join(dir, "atom.db"));
    db.query("delete from atom_edge where kind = 'link'").run();
    db.query("delete from atom_vec").run();
    db.query("delete from vec_queue").run();
    db.query("insert or replace into store (name, value) values ('vec_fill_after', '')").run();
    db.close();

    // 2. Restart with BOTH background workers having work; wait for both to finish.
    const app2 = await start(settings, log, { vec: vecOpts });
    cleanups.push(() => app2.stop());
    await Promise.all([app2.linkSweeper.drain(), app2.vec.filler.idle()]);

    // 3. Both finished cleanly, neither starved the other, and zero timers remain at idle.
    expect(await isLinkSweepCatchingUp(app2.kernel)).toBe(false);
    const dbCheck = new Database(join(dir, "atom.db"), { readonly: true });
    const linkEdges = dbCheck
      .query<{ n: number }, [string]>(`select count(*) as n from atom_edge where kind = 'link' and to_id = ?1`)
      .get(target.id)?.n ?? 0;
    const pendingLinks = dbCheck
      .query<{ n: number }, []>(`select count(*) as n from atom_link_pending`)
      .get()?.n ?? -1;
    dbCheck.close();
    expect(linkEdges).toBe(15);
    expect(pendingLinks).toBe(0);

    expect(app2.vec.filler.state).toBe("on");
    expect(app2.vec.filler.hasTimer).toBe(false);
    const meta = await app2.kernel.vecMeta();
    const vecRows = await app2.kernel.vecReadAtomRows(noteIds, meta.gen);
    for (const id of noteIds) {
      expect((vecRows.get(id)?.length ?? 0)).toBeGreaterThan(0);
    }
    expect(lines.some(l => l.includes("link sweep slice failed"))).toBe(false);
  });
});

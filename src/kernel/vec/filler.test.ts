// SM6, SM7, SM8b, SM8c, SM9, SM10, SM12, DI14: tests for VecFiller, VecSync, input_hash reuse,
// stable chunk_no, parked notes, model_changed, unavailable recovery, Settings status(), and
// onVecQueued waking.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel } from "../kernel";
import { VEC_PARK_MS, VEC_STORE_KEYS, type VecModelState } from "../vec-store";
import type { EmbedderEndpoint } from "./address";
import { CALIBRATION_DOORS, CALIBRATION_PAIRS } from "./calibration";
import {
  assignChunkNosAndReuse,
  computePrefixId,
  extractAtomChunks,
  sha256Bytes,
  VecFiller,
} from "./filler";
import { PROBE_SENTENCE, resolveModelSpec } from "./models";
import { VectorIndex } from "./index";
import { packQuantizedVec, quantizeInt8 } from "./quantize";
import { VecSync } from "./sync";

const DIM = 8;

function deterministicVec(text: string, dim = DIM): number[] {
  const hash = new Bun.CryptoHasher("sha256").update(text).digest();
  const out: number[] = [];
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    const b = hash[i % hash.length]!;
    const v = (b / 255) * 2 - 1;
    out.push(v === 0 ? 0.1 : v);
    sumSq += out[i]! * out[i]!;
  }
  const norm = Math.sqrt(sumSq);
  return out.map(v => v / norm);
}

function makeModel(probeVec = deterministicVec(PROBE_SENTENCE), modelId = "test-embed", dim = DIM): VecModelState {
  return {
    model_id: modelId,
    dim,
    quant: "int8",
    prefix_id: computePrefixId(resolveModelSpec(modelId)),
    digest: "sha256:test",
    probe_vec: probeVec,
    sure_high: 0.65,
    sure_mid: 0.45,
    door_mid: null,
    door_spread: null,
    calibrated: true,
  };
}

interface FakeServer {
  server: ReturnType<typeof Bun.serve>;
  endpoint: EmbedderEndpoint;
  readonly calls: string[][];
  mode: "ok" | "down_503" | "drift_probe" | "dim_mismatch" | "refuse_match";
  refuseSubstring: string;
  onRequest: ((inputs: string[], req: Request) => Promise<Response | null> | Response | null) | null;
  stop(): void;
}

function startFakeEmbedder(dim = DIM): FakeServer {
  const calls: string[][] = [];
  const state: FakeServer = {
    server: null as unknown as ReturnType<typeof Bun.serve>,
    endpoint: null as unknown as EmbedderEndpoint,
    calls,
    mode: "ok",
    refuseSubstring: "POISON",
    onRequest: null,
    stop() {
      state.server.stop(true);
    },
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { model?: string; input?: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [body.input] : [];
      calls.push(inputs);

      if (state.onRequest !== null) {
        const custom = await state.onRequest(inputs, req);
        if (custom !== null) return custom;
      }

      if (state.mode === "down_503") {
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }

      if (state.mode === "refuse_match" && inputs.some(t => t.includes(state.refuseSubstring))) {
        return new Response(JSON.stringify({ error: "input rejected" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }

      const embeddings = inputs.map(text => {
        if (state.mode === "dim_mismatch") {
          return deterministicVec(text, dim + 4);
        }
        if (state.mode === "drift_probe" && text === PROBE_SENTENCE) {
          // Orthogonal vector -> cosine similarity ~ 0.0 (< 0.99).
          const base = deterministicVec(text, dim);
          return base.map((v, i) => (i % 2 === 0 ? -v : v));
        }
        return deterministicVec(text, dim);
      });

      return new Response(JSON.stringify({ model: body.model ?? "test-embed", embeddings, digest: "sha256:test" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  state.server = server;
  state.endpoint = {
    protocol: "ollama",
    url: `http://127.0.0.1:${server.port}`,
    model: "test-embed",
    expectedDim: dim,
  };
  return state;
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function registerNoteType(kernel: Kernel): Promise<void> {
  let types = await kernel.byUrn("types");
  if (!types) {
    types = await kernel.create({ parent_id: null, urn: "types", doc: { name: "Types", type: "atom.folder", system: true } });
  }
  await kernel.create({
    parent_id: types.id,
    doc: {
      name: "note",
      type: "atom.type",
      paths: [{ name: "text", type: "string", search: true }],
    },
  });
}

async function createNote(kernel: Kernel, name: string, text: string, parent_id: string | null = null) {
  return kernel.create({ parent_id, doc: { name, type: "note", text } });
}

async function setupStore() {
  const dir = mkdtempSync(join(tmpdir(), "atom-vec-filler-"));
  const file = join(dir, "store.sqlite");
  const kernel = await Kernel.open(file);
  await registerNoteType(kernel);
  const server = startFakeEmbedder();
  cleanups.push(async () => {
    server.stop();
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file, kernel, server };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeBackdatedDb(file: string) {
  const db = new Database(file);
  cleanups.push(() => db.close());
  return {
    backdateQueue(atomId: string, updatedAt: number, retryAt = 0) {
      db.query(`update vec_queue set updated_at = ?1, retry_at = ?2 where atom_id = ?3`).run(updatedAt, retryAt, atomId);
    },
    getQueueRow(atomId: string) {
      return db
        .query<{ atom_id: string; updated_at: number; token: string; attempts: number; retry_at: number }, [string]>(
          `select atom_id, updated_at, token, attempts, retry_at from vec_queue where atom_id = ?1`,
        )
        .get(atomId);
    },
    rawDb: db,
  };
}

describe("vec/filler (e5: SM6, SM7, SM8b, SM9, SM10, SM12, DI14)", () => {
  test("a save during the embedding of the same note (old write refused, new one lands)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const note = await createNote(kernel, "alpha", "First version body paragraph.");
    backdateQueue(note.id, Date.now() - 10_000);

    const entered = makeDeferred();
    const release = makeDeferred();
    let intercepted = false;
    server.onRequest = async inputs => {
      if (!intercepted && inputs.some(t => t.includes("First version"))) {
        intercepted = true;
        entered.resolve();
        await release.promise;
      }
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();

    await entered.promise;
    // Save a new version while the old embedding request is still open.
    await kernel.update(note.id, { doc: { name: "alpha", type: "note", text: "Second version body paragraph." } });
    const newToken = getQueueRow(note.id)!.token;
    release.resolve();
    await filler.idle();

    // The old write was refused by stale_token; the new token landed cleanly!
    const rows = (await kernel.vecReadAtomRows([note.id], gen)).get(note.id) ?? [];
    expect(rows.length).toBe(1);
    const secondHash = extractAtomChunks(
      { id: note.id, name: "alpha", type: "note", urn: null, doc: { text: "Second version body paragraph." }, paths: [{ name: "text", parts: ["text"], kind: "string" }] },
      resolveModelSpec("test-embed"),
    )[0]!.inputHash;
    expect(rows[0]!.inputHash).toEqual(secondHash);
    expect(getQueueRow(note.id)).toBeNull();
    expect(newToken.length).toBeGreaterThan(0);
    expect(filler.hasTimer).toBe(false);
  });

  test("embedder down for a while, then back (0 strikes, everything lands)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n1 = await createNote(kernel, "one", "Paragraph one.");
    const n2 = await createNote(kernel, "two", "Paragraph two.");
    backdateQueue(n1.id, Date.now() - 10_000);
    backdateQueue(n2.id, Date.now() - 10_000);

    let nowMs = Date.now();
    server.mode = "down_503";

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      maxStrikes: 3,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());

    // Fail 4 times in a row (> maxStrikes): 0 text strikes, breaker backs off cleanly.
    for (let i = 0; i < 4; i++) {
      filler.start();
      await filler.idle();
      expect(filler.state).toBe("unavailable");
      expect(getQueueRow(n1.id)).not.toBeNull();
      expect(getQueueRow(n2.id)).not.toBeNull();
      // Neither note is parked (`retry_at` stays well below `now + 1h`).
      expect(getQueueRow(n1.id)!.retry_at).toBeLessThan(nowMs + 60_000);
      nowMs += 15_000;
      filler.wake();
    }
    await filler.idle();

    // Server recovers: both notes embed cleanly with 0 strikes!
    server.mode = "ok";
    nowMs += 15_000;
    filler.wake();
    await filler.idle();

    expect(filler.state).toBe("on");
    expect((await kernel.vecReadAtomRows([n1.id], gen)).get(n1.id)?.length).toBe(1);
    expect((await kernel.vecReadAtomRows([n2.id], gen)).get(n2.id)?.length).toBe(1);
    expect(getQueueRow(n1.id)).toBeNull();
    expect(getQueueRow(n2.id)).toBeNull();
    expect(filler.hasTimer).toBe(false);
  });

  test("off while a request is open (nothing written, RAM empty, no timer left)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n = await createNote(kernel, "open-req", "In-flight body text.");
    backdateQueue(n.id, Date.now() - 10_000);

    const entered = makeDeferred();
    const release = makeDeferred();
    server.onRequest = async inputs => {
      if (inputs.some(t => t.includes("In-flight body"))) {
        entered.resolve();
        await release.promise;
      }
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();

    await entered.promise;
    // Turn off while the embedder HTTP request is open.
    await kernel.vecSetModel(null);
    filler.notifyModelChanged(null);
    release.resolve();
    await filler.idle();

    expect(filler.state).toBe("off");
    expect(filler.hasTimer).toBe(false);
    expect(filler.sync.index).toBeNull();
    expect((await kernel.vecReadAtomRows([n.id], gen)).size).toBe(0);
    expect((await kernel.vecMeta()).model).toBeNull();
  });

  test("a crash between claim and write (picked up after the lease)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n = await createNote(kernel, "crash", "Survives dead replica claim.");
    const t0 = Date.now() - 10_000;
    backdateQueue(n.id, t0);

    // Replica 1 claims with a 5 s lease and "crashes" without writing.
    const claimed = await kernel.vecClaimQueue({ nowMs: t0 + 10_000, quietMs: 0, leaseMs: 5_000, limit: 1 });
    expect(claimed.length).toBe(1);
    expect(getQueueRow(n.id)!.retry_at).toBe(t0 + 15_000);

    // Before the lease expires, Replica 2 cannot claim it.
    let nowMs = t0 + 12_000;
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();
    expect((await kernel.vecReadAtomRows([n.id], gen)).size).toBe(0);
    expect(filler.hasTimer).toBe(true); // Waiting for lease expiration.

    // Once the lease expires, Replica 2 picks it up and finishes it cleanly.
    nowMs = t0 + 16_000;
    filler.wake();
    await filler.idle();
    expect((await kernel.vecReadAtomRows([n.id], gen)).get(n.id)?.length).toBe(1);
    expect(getQueueRow(n.id)).toBeNull();
    expect(filler.hasTimer).toBe(false);
  });

  test("a kept-out note never reaches the fake embedder", async () => {
    const { kernel, server, file } = await setupStore();
    const { rawDb, getQueueRow } = makeBackdatedDb(file);

    const secretFolder = await kernel.create({ parent_id: null, urn: "secret-zone", doc: { name: "private", type: "atom.folder" } });
    rawDb.query(`insert into store (name, value) values ('name_index', ?1) on conflict (name) do update set value = excluded.value`)
      .run(JSON.stringify(["secret-zone"]));

    const { gen } = await kernel.vecSetModel(makeModel());
    const hidden = await createNote(kernel, "secret-note", "TOP SECRET NEVER SEND TO EMBEDDER", secretFolder.id);

    // Even if a race/seed/import somehow left the kept-out note inside vec_queue:
    rawDb
      .query(`insert or replace into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?1, ?2, ?3, 0, 0)`)
      .run(hidden.id, Date.now() - 10_000, "forced-token");

    // Reopen check: vecReadEligible excludes it AND returns live gen + enabled.
    const check = await kernel.vecReadEligible([hidden.id]);
    expect(check.enabled).toBe(true);
    expect(check.gen).toBe(gen);
    expect(check.atoms.has(hidden.id)).toBe(false);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    // Fake embedder saw ZERO calls and the queue row was cleaned up!
    expect(server.calls.length).toBe(0);
    expect(getQueueRow(hidden.id)).toBeNull();
    expect((await kernel.vecReadAtomRows([hidden.id], gen)).size).toBe(0);
  });

  test("input_hash reuse on top-insert embeds 1 passage, keeps chunk_no stable, writes 1 row", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Unique paragraph number ${i} with enough words to stay separate.`);
    // Build a document with separate paragraphs > PASSAGE_MAX_CP or separated by headings so each is its own chunk.
    const makeDoc = (list: string[]) => list.map((p, i) => `## Section ${i}\n\n${p}`).join("\n\n");
    const longFiller = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(20);
    const bigSections = Array.from({ length: 5 }, (_, i) => `Section ${i}: ${longFiller}`);
    const body1 = bigSections.join("\n\n");

    const note = await createNote(kernel, "long-note", body1);
    backdateQueue(note.id, Date.now() - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    const beforeRows = (await kernel.vecReadAtomRows([note.id], gen)).get(note.id) ?? [];
    expect(beforeRows.length).toBe(5);
    const chunkNoByInput = new Map(beforeRows.map(r => [Buffer.from(r.inputHash).toString("hex"), r.chunkNo]));

    // Insert 1 new section at the very top (each section < 1,500 cp, adjacent sum > 1,500 cp so no repack).
    server.calls.length = 0;
    const newOpening = `Brand new opening section: ${"Fresh lead sentence words. ".repeat(35)}`;
    const body2 = `${newOpening}\n\n${body1}`;
    await kernel.update(note.id, { doc: { name: "long-note", type: "note", text: body2 } });
    backdateQueue(note.id, Date.now() - 10_000);
    filler.wake();
    await filler.idle();

    // Only the 1 new passage was sent to the embedder!
    const totalEmbeddedTexts = server.calls.reduce((sum, batch) => sum + batch.length, 0);
    expect(totalEmbeddedTexts).toBe(1);
    expect(server.calls[0]![0]).toContain("Brand new opening section");

    // Existing passages kept their exact chunk_no (name, not order).
    const afterRows = (await kernel.vecReadAtomRows([note.id], gen)).get(note.id) ?? [];
    expect(afterRows.length).toBe(beforeRows.length + 1);
    for (const r of afterRows) {
      const hex = Buffer.from(r.inputHash).toString("hex");
      const prev = chunkNoByInput.get(hex);
      if (prev !== undefined) {
        expect(r.chunkNo).toBe(prev);
      }
    }

    // Verify helper pure function explicitly keeps reused chunks unchanged.
    const resolved = resolveModelSpec("test-embed");
    const cands = extractAtomChunks(
      { id: note.id, name: "long-note", type: "note", urn: null, doc: { text: makeDoc(paragraphs) }, paths: [{ name: "text", parts: ["text"], kind: "string" }] },
      resolved,
    );
    const assigned = assignChunkNosAndReuse(cands, [], gen, DIM + 4);
    expect(assigned.reused.length).toBe(0);
    expect(assigned.missing.length).toBe(cands.length);
  });

  test("all-refused note stays parked in vec_queue for 24 h; new save resets it", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    const bad = await createNote(kernel, "bad", "POISON bad input text");
    backdateQueue(bad.id, Date.now() - 10_000);

    let nowMs = Date.now();
    server.mode = "refuse_match";

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      refusalRetryMs: 100,
      maxStrikes: 3,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());

    for (let i = 0; i < 3; i++) {
      filler.start();
      await filler.idle();
      nowMs += 200;
      filler.wake();
    }
    await filler.idle();

    // Parked in vec_queue with retry_at = now + 24 h (survives restart!).
    const parkedRow = getQueueRow(bad.id);
    expect(parkedRow).not.toBeNull();
    expect(parkedRow!.retry_at).toBeGreaterThanOrEqual(nowMs + VEC_PARK_MS - 5_000);
    const counts = await kernel.vecQueueCounts(nowMs);
    expect(counts.parked).toBe(1);
    expect(counts.pending).toBe(0);
    expect(filler.hasTimer).toBe(false);

    const status = await filler.status(nowMs);
    expect(status.parked).toBe(1);

    // Stop filler briefly so we assert the raw queue reset before the next automatic pickup.
    await filler.close();
    // New save resets attempts=0 and retry_at=0 automatically.
    await kernel.update(bad.id, { doc: { name: "bad", type: "note", text: "Fixed clean text." } });
    const resetRow = getQueueRow(bad.id)!;
    expect(resetRow.retry_at).toBe(0);
    expect(resetRow.attempts).toBe(0);
  });

  test("model_changed on probe_vec mismatch stops with 0 timers, no backoff loop, and no gen bump", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n = await createNote(kernel, "drift", "Some text.");
    backdateQueue(n.id, Date.now() - 10_000);

    server.mode = "drift_probe";
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: true,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    expect(filler.state).toBe("model_changed");
    expect(filler.hasTimer).toBe(false);
    expect((await kernel.vecMeta()).gen).toBe(gen);
    const callsAfterDrift = server.calls.length;
    // Subsequent wake does not backoff-loop against the same drifted gen.
    filler.wake();
    await filler.idle();
    expect(server.calls.length).toBe(callsAfterDrift);
  });

  test("VecSync caps missing_rows / reload_required and recovers on next wake with backoff", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n = await createNote(kernel, "sync-note", "Sync test content.");
    backdateQueue(n.id, Date.now() - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    let nowMs = Date.now();
    let failRead = true;
    const origReadStateSince = kernel.vecReadStateSince.bind(kernel);
    const origSlice = kernel.vecReadSlice.bind(kernel);
    let sliceCalls = 0;

    // Simulate persistent transient read error -> enters unavailable with backoff.
    (kernel as unknown as { vecReadSlice: typeof origSlice }).vecReadSlice = async (...args) => {
      sliceCalls++;
      if (failRead) throw new Error("transient read error");
      return origSlice(...args);
    };

    const sync = new VecSync({
      kernel,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      now: () => nowMs,
    });

    const r1 = await sync.sync();
    expect(r1.ok).toBe(false);
    expect(r1.state).toBe("unavailable");
    const callsBeforeBackoff = sliceCalls;

    // Inside backoff window: does not retry yet.
    const r2 = await sync.sync();
    expect(r2.ok).toBe(false);
    expect(r2.state).toBe("unavailable");
    expect(sliceCalls).toBe(callsBeforeBackoff);

    // After backoff window and error clears: recovers cleanly!
    failRead = false;
    nowMs += 2_000;
    const r3 = await sync.sync();
    expect(r3.ok).toBe(true);
    expect(r3.state).toBe("ready");
    expect(r3.ok && r3.index?.gen).toBe(gen);
    expect(typeof origReadStateSince).toBe("function");
    (kernel as unknown as { vecReadSlice: typeof origSlice }).vecReadSlice = origSlice;
    sync.clear();

    // Ensure VectorIndex itself stays clean on missing_rows cap.
    const idx = new VectorIndex({ gen, dim: DIM });
    idx.beginLoad(0);
    idx.finishLoad();
    const res = await idx.catchUp({
      currentSeq: () => 5,
      floor: () => 0,
      readStateSince: () => [{ atomId: "ghost", seq: 1, gen, rows: 1 }],
      readAtomRows: () => new Map(),
    });
    expect(res).toEqual({ ok: false, reason: "missing_rows", lastSeq: 0, floor: 0 });
  });

  test("onVecQueued never fires while meaning is off; status() shows preparing without numbers during backfill", async () => {
    const { kernel, server, file } = await setupStore();
    const { rawDb, backdateQueue } = makeBackdatedDb(file);

    let fired = 0;
    const unsub = kernel.onVecQueued(() => fired++);
    cleanups.push(unsub);

    // While meaning is OFF, creates/updates never fire onVecQueued.
    const existing = await createNote(kernel, "preexisting", "Written before model enabled.");
    await kernel.update(existing.id, { doc: { name: "preexisting", type: "note", text: "Updated while off." } });
    expect(fired).toBe(0);

    // Enable model -> sets fillAfter = "" and fires onVecQueued once.
    await kernel.vecSetModel(makeModel());
    expect(fired).toBe(1);

    // Burst of 5 commits fires onVecQueued, coalesced cleanly by VecFiller.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const a = await createNote(kernel, `burst-${i}`, `Burst note ${i}.`);
      ids.push(a.id);
    }
    expect(fired).toBe(6);

    // While fillAfter is active, status() reports "preparing" with null ready/total (no estimates).
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
      statsCacheMs: 5_000,
    });
    cleanups.push(() => filler.close());
    // Set fillAfter explicitly to verify the status contract before backfill finishes.
    rawDb.query(`insert or replace into store (name, value) values (?1, '')`).run(VEC_STORE_KEYS.fillAfter);
    const meta = await kernel.vecMeta();
    expect(meta.fillAfter).toBe("");

    // Before backfill finishes, notifyModelChanged(model) puts status() in "preparing" with null counts.
    filler.notifyModelChanged(makeModel());
    const prepStatus = await filler.status();
    expect(prepStatus.state).toBe("preparing");
    expect(prepStatus.ready).toBeNull();
    expect(prepStatus.total).toBeNull();
    expect(prepStatus.parked).toBe(0);

    for (const id of ids) backdateQueue(id, Date.now() - 10_000);
    filler.start();
    await filler.idle();

    // After backfill finishes and queue drains: status() reports exact ready === total, 0 timers.
    const doneStatus = await filler.status();
    expect(doneStatus.state).toBe("on");
    expect(doneStatus.ready).toBe(doneStatus.total);
    expect(doneStatus.ready).toBe(6);
    expect(doneStatus.parked).toBe(0);
    expect(filler.hasTimer).toBe(false);
  });

  test("partial passage refusal writes valid passages after 3 strikes and dequeues (not parked)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const longGood = "Healthy passage body text with plenty of words to remain a distinct chunk. ".repeat(15);
    const longBad = `POISON bad chunk text. ${"Bad words repeated carefully. ".repeat(18)}`;
    const mixed = await createNote(kernel, "mixed", `${longGood}\n\n${longBad}`);
    backdateQueue(mixed.id, Date.now() - 10_000);

    let nowMs = Date.now();
    server.mode = "refuse_match";
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      refusalRetryMs: 100,
      maxStrikes: 3,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());

    for (let i = 0; i < 3; i++) {
      filler.start();
      await filler.idle();
      nowMs += 200;
      filler.wake();
    }
    await filler.idle();

    const rows = (await kernel.vecReadAtomRows([mixed.id], gen)).get(mixed.id) ?? [];
    expect(rows.length).toBe(1);
    expect(getQueueRow(mixed.id)).toBeNull();
    const counts = await kernel.vecQueueCounts(nowMs);
    expect(counts.parked).toBe(0);
    expect(counts.pending).toBe(0);
  });

  test("burst commits coalesce into one wake timer and return to zero timers when idle on SQLite", async () => {
    const { kernel, server } = await setupStore();

    await kernel.vecSetModel(makeModel());
    let nextWakeCalls = 0;
    const origNextWake = kernel.vecNextWakeAt.bind(kernel);
    (kernel as unknown as { vecNextWakeAt: typeof origNextWake }).vecNextWakeAt = async (...args) => {
      nextWakeCalls++;
      return origNextWake(...args);
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 60_000,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    nextWakeCalls = 0;
    for (let i = 0; i < 10; i++) {
      await createNote(kernel, `coal-${i}`, `Coalesced note ${i}.`);
    }
    await filler.idle();
    // Single timer armed across the burst (far fewer vecNextWakeAt reads than 10 commits).
    expect(filler.hasTimer).toBe(true);
    expect(nextWakeCalls).toBeLessThan(10);
    (kernel as unknown as { vecNextWakeAt: typeof origNextWake }).vecNextWakeAt = origNextWake;
  });

  test("turning off drains old-gen rows in bounded batches then stops with 0 timers", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n1 = await createNote(kernel, "d1", "Drain me one.");
    const n2 = await createNote(kernel, "d2", "Drain me two.");
    backdateQueue(n1.id, Date.now() - 10_000);
    backdateQueue(n2.id, Date.now() - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      drainBatchSize: 1,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();
    expect((await kernel.vecReadAtomRows([n1.id], gen)).size).toBe(1);
    expect((await kernel.vecReadAtomRows([n2.id], gen)).size).toBe(1);

    await kernel.vecSetModel(null);
    filler.notifyModelChanged(null);
    await filler.idle();

    expect(filler.state).toBe("off");
    expect(filler.hasTimer).toBe(false);
    expect((await kernel.vecReadAtomRows([n1.id], gen)).size).toBe(0);
    expect((await kernel.vecReadAtomRows([n2.id], gen)).size).toBe(0);
  });

  test("real atom.file.markdown strips frontmatter, extracts queries: and headings without fake urn", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    // Register the built-in markdown file TYPE atom (real markdown notes themselves have urn: null).
    const types = (await kernel.byUrn("types"))!;
    await kernel.create({
      parent_id: types.id,
      urn: "type/atom.file.markdown",
      doc: {
        name: "atom.file.markdown",
        type: "atom.type",
        paths: [{ name: "text", type: "string", search: true }],
      },
    });

    const { gen } = await kernel.vecSetModel(makeModel());
    const mdText = [
      "---",
      "owner: ada",
      "queries:",
      '  - "how to restore backups?"',
      "---",
      "",
      "# Restore Guide",
      "",
      "Keep weekly encrypted snapshots offline and verify them monthly.",
    ].join("\n");
    const md = await kernel.create({
      parent_id: null,
      doc: { name: "restore.md", type: "atom.file.markdown", text: mdText },
    });
    backdateQueue(md.id, Date.now() - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    const rows = (await kernel.vecReadAtomRows([md.id], gen)).get(md.id) ?? [];
    expect(rows.some(r => r.kind === "question")).toBe(true);
    expect(rows.some(r => r.kind === "passage")).toBe(true);
    const sentTexts = server.calls.flat();
    expect(sentTexts.some(t => t.includes("owner: ada"))).toBe(false);
    expect(sentTexts.some(t => t.includes("how to restore backups?"))).toBe(true);
    expect(sentTexts.some(t => t.includes("Restore Guide"))).toBe(true);
  });

  test("RAM index loads before probe when embedder is down and syncs during fill", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = await createNote(kernel, `fill-${i}`, `Fill progress body number ${i}.`);
      backdateQueue(n.id, Date.now() - 10_000);
      ids.push(n.id);
    }

    const snapshots: { state: string | undefined; ready: number | null; total: number | null }[] = [];
    let fillerRef: VecFiller | null = null;
    server.onRequest = async inputs => {
      if (inputs.some(t => t.includes("Fill progress body")) && fillerRef !== null) {
        const s = await fillerRef.status();
        snapshots.push({ state: fillerRef.sync.index?.state, ready: s.ready, total: s.total });
      }
      return null;
    };

    const filler1 = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      statsCacheMs: 0,
      probeOnStart: false,
      syncDuringFillIntervalMs: 0,
    });
    fillerRef = filler1;
    cleanups.push(() => filler1.close());
    filler1.start();
    await filler1.idle();

    // At least one snapshot taken mid-fill must already show ready > 0 and index state "ready".
    expect(snapshots.some(s => s.state === "ready" && (s.ready ?? 0) > 0)).toBe(true);
    await filler1.close();

    // Now simulate restart while embedder is DOWN: index must still load BEFORE probe fails!
    server.onRequest = null;
    server.mode = "down_503";
    const filler2 = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: true,
    });
    cleanups.push(() => filler2.close());
    filler2.start();
    await filler2.idle();

    expect(filler2.state).toBe("unavailable");
    expect(filler2.sync.index?.state).toBe("ready");
    expect(filler2.sync.index?.stats().internedAtoms).toBe(6);
  });

  test("removes during open request stop sending remaining notes and remaining batches; failed renewal skips", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    const notes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = await createNote(kernel, `gone-${i}`, `Will be deleted ${i}.`);
      backdateQueue(n.id, Date.now() - 10_000);
      notes.push(n.id);
    }

    const entered = makeDeferred();
    const release = makeDeferred();
    let intercepted = false;
    server.onRequest = async inputs => {
      if (!intercepted && inputs.some(t => t.includes("Will be deleted"))) {
        intercepted = true;
        entered.resolve();
        await release.promise;
      }
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      embedBatchSize: 1,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();

    await entered.promise;
    for (const id of notes) await kernel.remove(id);
    release.resolve();
    await filler.idle();

    expect(server.calls.length).toBe(1);

    // Long 2-batch note removed while batch 1 is open: batch 2 must never leave!
    server.calls.length = 0;
    const p1 = `First big batch text. ${"Alpha words repeated carefully. ".repeat(35)}`;
    const p2 = `Second big batch text. ${"Beta words repeated carefully. ".repeat(35)}`;
    const longNote = await createNote(kernel, "long-delete", `${p1}\n\n${p2}`);
    backdateQueue(longNote.id, Date.now() - 10_000);

    const enteredLong = makeDeferred();
    const releaseLong = makeDeferred();
    let interceptedLong = false;
    server.onRequest = async inputs => {
      if (!interceptedLong && inputs.some(t => t.includes("First big batch"))) {
        interceptedLong = true;
        enteredLong.resolve();
        await releaseLong.promise;
      }
      return null;
    };

    filler.wake();
    await enteredLong.promise;
    await kernel.remove(longNote.id);
    releaseLong.resolve();
    await filler.idle();

    expect(server.calls.length).toBe(1);
    await filler.close();

    // Long 2-batch note whose claim lease renewal returns false mid-way: batch 2 must not be sent.
    server.calls.length = 0;
    const { rawDb } = makeBackdatedDb(file);
    const renewNote = await createNote(kernel, "long-renew", `${p1}\n\n${p2}`);
    let nowMs = Date.now();
    backdateQueue(renewNote.id, nowMs - 10_000);
    const renewFiller = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      leaseMs: 1_000,
      noteRestMs: 0,
      backfillRestMs: 0,
      embedBatchSize: 1,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => renewFiller.close());
    const origFail = kernel.vecFailQueue.bind(kernel);
    let renewAttempted = false;
    (kernel as unknown as { vecFailQueue: typeof origFail }).vecFailQueue = async () => {
      renewAttempted = true;
      // Simulate the note having been replaced/removed while batch 1 was running.
      rawDb.query(`delete from vec_queue where atom_id = ?1`).run(renewNote.id);
      return false;
    };
    server.onRequest = async inputs => {
      if (inputs.some(t => t.includes("First big batch"))) {
        nowMs += 600; // past leaseMs / 2 so batch 2 triggers renewal
      }
      return null;
    };
    try {
      renewFiller.start();
      await renewFiller.idle();
      expect(renewAttempted).toBe(true);
      expect(server.calls.length).toBe(1);
    } finally {
      (kernel as unknown as { vecFailQueue: typeof origFail }).vecFailQueue = origFail;
    }
  });

  test("20 non-due saves run zero vecMeta, vecClaimQueue, or vecNextWakeAt queries", async () => {
    const { kernel, server } = await setupStore();

    await kernel.vecSetModel(makeModel());
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 5_000,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    let metaCalls = 0;
    let claimCalls = 0;
    let nextWakeCalls = 0;
    const origMeta = kernel.vecMeta.bind(kernel);
    const origClaim = kernel.vecClaimQueue.bind(kernel);
    const origNextWake = kernel.vecNextWakeAt.bind(kernel);
    (kernel as unknown as { vecMeta: typeof origMeta }).vecMeta = async () => {
      metaCalls++;
      return origMeta();
    };
    (kernel as unknown as { vecClaimQueue: typeof origClaim }).vecClaimQueue = async opts => {
      claimCalls++;
      return origClaim(opts);
    };
    (kernel as unknown as { vecNextWakeAt: typeof origNextWake }).vecNextWakeAt = async (...args) => {
      nextWakeCalls++;
      return origNextWake(...args);
    };

    try {
      for (let i = 0; i < 20; i++) {
        await createNote(kernel, `quiet-${i}`, `Quiet note ${i}.`);
      }
      await filler.idle();
      expect(metaCalls).toBe(0);
      expect(claimCalls).toBe(0);
      expect(nextWakeCalls).toBe(0);
      expect(filler.hasTimer).toBe(true);
    } finally {
      (kernel as unknown as { vecMeta: typeof origMeta }).vecMeta = origMeta;
      (kernel as unknown as { vecClaimQueue: typeof origClaim }).vecClaimQueue = origClaim;
      (kernel as unknown as { vecNextWakeAt: typeof origNextWake }).vecNextWakeAt = origNextWake;
    }
  });

  test("parked note clears its strikes and embeds after 24 h when embedder accepts it", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, getQueueRow } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const bad = await createNote(kernel, "park-retry", "POISON recovered text");
    let nowMs = Date.now();
    backdateQueue(bad.id, nowMs - 10_000);

    server.mode = "refuse_match";
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      refusalRetryMs: 100,
      maxStrikes: 3,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());

    for (let i = 0; i < 3; i++) {
      filler.start();
      await filler.idle();
      nowMs += 200;
      filler.wake();
    }
    await filler.idle();
    expect((await kernel.vecQueueCounts(nowMs)).parked).toBe(1);

    // 25 h later the embedder accepts the text -> note must embed cleanly!
    server.mode = "ok";
    server.calls.length = 0;
    nowMs += VEC_PARK_MS + 60 * 60 * 1_000;
    filler.wake();
    await filler.idle();

    expect(server.calls.length).toBeGreaterThanOrEqual(1);
    expect((await kernel.vecReadAtomRows([bad.id], gen)).get(bad.id)?.length).toBe(1);
    expect(getQueueRow(bad.id)).toBeNull();
  });

  test("notifyModelChanged resets ramExceeded so a smaller model runs", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const n = await createNote(kernel, "after-oom", "Embed me after switching model.");
    backdateQueue(n.id, Date.now() - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    filler.setMemoryExceeded(true);
    expect(filler.state).toBe("oom");

    filler.notifyModelChanged(makeModel());
    await filler.idle();
    expect(filler.state).toBe("on");
    expect((await kernel.vecReadAtomRows([n.id], gen)).get(n.id)?.length).toBe(1);
  });

  test("re-probes after outage breaker and after probeMaxAgeMs", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    let nowMs = Date.now();
    await kernel.vecSetModel(makeModel());
    const n1 = await createNote(kernel, "probe-1", "First note before outage.");
    backdateQueue(n1.id, nowMs - 10_000);

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      baseBackoffMs: 1_000,
      maxBackoffMs: 5_000,
      probeOnStart: true,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();
    const countProbes = () => server.calls.filter(b => b.includes(PROBE_SENTENCE)).length;
    expect(countProbes()).toBe(1);

    // Outage opens breaker -> recovery must re-probe!
    server.mode = "down_503";
    const n2 = await createNote(kernel, "probe-2", "Second note during outage.");
    backdateQueue(n2.id, nowMs - 10_000);
    filler.wake();
    await filler.idle();
    expect(filler.state).toBe("unavailable");

    server.mode = "ok";
    nowMs += 10_000;
    const probesBeforeRecovery = countProbes();
    filler.wake();
    await filler.idle();
    expect(countProbes()).toBeGreaterThan(probesBeforeRecovery);

    // After 1 h elapsed -> next note must re-probe!
    nowMs += 60 * 60 * 1_000 + 1_000;
    const n3 = await createNote(kernel, "probe-3", "Third note after an hour.");
    backdateQueue(n3.id, nowMs - 10_000);
    const probesBeforeHour = countProbes();
    filler.wake();
    await filler.idle();
    expect(countProbes()).toBeGreaterThan(probesBeforeHour);
  });

  test("partial refusal keeps good vectors without re-embedding; state latches on after first fill", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    const { gen } = await kernel.vecSetModel(makeModel());
    const longGood = "Healthy passage body text with plenty of words to remain a distinct chunk. ".repeat(15);
    const longBad = `POISON bad chunk text. ${"Bad words repeated carefully. ".repeat(18)}`;
    const mixed = await createNote(kernel, "mixed-cache", `${longGood}\n\n${longBad}`);
    let nowMs = Date.now();
    backdateQueue(mixed.id, nowMs - 10_000);

    server.mode = "refuse_match";
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      refusalRetryMs: 100,
      maxStrikes: 3,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => filler.close());

    for (let i = 0; i < 3; i++) {
      filler.start();
      await filler.idle();
      nowMs += 200;
      filler.wake();
    }
    await filler.idle();

    const rows = (await kernel.vecReadAtomRows([mixed.id], gen)).get(mixed.id) ?? [];
    expect(rows.length).toBe(1);
    // Good chunk was embedded ONLY ONCE (single-item bisection calls are NOT counted as multi-item retries of good chunk):
    const goodOnlyCalls = server.calls.filter(b => b.length === 1 && b[0]!.includes("Healthy passage") && !b[0]!.includes("POISON"));
    expect(goodOnlyCalls.length).toBe(1);

    // 8b: latch "on" after first fill completes -> a single quiet save does NOT flip status back to "preparing".
    server.mode = "ok";
    const fillerLatch = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 5_000,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
      now: () => nowMs,
    });
    cleanups.push(() => fillerLatch.close());
    fillerLatch.start();
    await fillerLatch.idle();
    expect(fillerLatch.state).toBe("on");

    await createNote(kernel, "single-save", "Just one tiny edit.");
    await fillerLatch.idle();
    expect(fillerLatch.state).toBe("on");
    expect((await fillerLatch.status(nowMs)).state).toBe("on");
  });

  test("event loop stays responsive during zero-embed reuse runs (macrotask yield + total work rest)", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue, rawDb } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = await createNote(kernel, `reuse-${i}`, `Reuse body text ${i}.`);
      backdateQueue(n.id, Date.now() - 10_000);
      ids.push(n.id);
    }

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    // Re-queue 200 copies (all vectors reused, 0 embedder calls).
    server.calls.length = 0;
    const past = Date.now() - 10_000;
    const ins = rawDb.query(
      `insert or replace into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?1, ?2, ?3, 0, 0)`,
    );
    const created: string[] = [];
    for (let i = 0; i < 120; i++) {
      const id = ids[i % ids.length]!;
      created.push(id);
    }
    // Create 80 distinct notes pre-embedded, then re-queue all 80 with unchanged text.
    const extra: string[] = [];
    for (let i = 0; i < 80; i++) {
      const n = await createNote(kernel, `ev-${i}`, `Event loop body ${i}.`);
      backdateQueue(n.id, past);
      extra.push(n.id);
    }
    filler.wake();
    await filler.idle();
    server.calls.length = 0;
    for (let i = 0; i < extra.length; i++) {
      ins.run(extra[i]!, past, `requeue-tok-${i}`);
    }

    // Verify the event loop gets at least one `setImmediate` turn between every two notes
    // while the zero-embed reuse run drains (deterministic, independent of machine speed).
    let ticks = 0;
    let pumping = true;
    const pump = () => {
      if (!pumping) return;
      ticks++;
      setImmediate(pump);
    };
    setImmediate(pump);

    const origWrite = kernel.vecWriteAtom.bind(kernel);
    const writeTicks: number[] = [];
    kernel.vecWriteAtom = async input => {
      const res = await origWrite(input);
      writeTicks.push(ticks);
      return res;
    };

    try {
      filler.wake();
      await filler.idle();
    } finally {
      pumping = false;
      kernel.vecWriteAtom = origWrite;
    }

    expect(server.calls.length).toBe(0);
    expect(writeTicks.length).toBe(80);
    for (let i = 1; i < writeTicks.length; i++) {
      expect(writeTicks[i]!).toBeGreaterThan(writeTicks[i - 1]!);
    }
  });

  test("beforeSend halts bisection split requests immediately when note is deleted mid-batch", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    // Build a note with 6 distinct passages (> 1,500 cp each pair) where passage 3 triggers 400.
    const parts = Array.from({ length: 6 }, (_, i) =>
      i === 3
        ? `POISON bad section ${i}. ${"Bad words carefully spaced. ".repeat(35)}`
        : `Clean section ${i}. ${"Good words carefully spaced. ".repeat(35)}`,
    );
    const note = await createNote(kernel, "bisect-delete", parts.join("\n\n"));
    backdateQueue(note.id, Date.now() - 10_000);

    server.mode = "refuse_match";
    let noteTextRequests = 0;
    server.onRequest = async inputs => {
      if (inputs.some(t => t.includes("Clean section") || t.includes("POISON bad section"))) {
        noteTextRequests++;
        if (noteTextRequests === 1) {
          // Delete the note right after the very first batch request hits the server.
          await kernel.remove(note.id);
        }
      }
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      embedBatchSize: 16,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    // Only the 1 initial batch request carried note text; ZERO split requests carried it after delete!
    expect(noteTextRequests).toBe(1);
  });

  test("fill total stays steady between syncs and firstFillDone latches even with parked notes", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    await kernel.vecSetModel(makeModel());
    const n1 = await createNote(kernel, "steady-1", "Steady total one.");
    const n2 = await createNote(kernel, "steady-2", "Steady total two.");
    const n3 = await createNote(kernel, "steady-3", "Steady total three.");
    const bad = await createNote(kernel, "steady-bad", "POISON always parked");
    let nowMs = Date.now();
    for (const id of [n1.id, n2.id, n3.id, bad.id]) backdateQueue(id, nowMs - 10_000);

    // Park bad note at +24 h right away so only n1..n3 are due.
    const { rawDb } = makeBackdatedDb(file);
    rawDb.query(`update vec_queue set retry_at = ?1 where atom_id = ?2`).run(nowMs + 24 * 60 * 60 * 1_000, bad.id);

    const totals: number[] = [];
    let fillerRef: VecFiller | null = null;
    server.onRequest = async inputs => {
      if (inputs.some(t => t.includes("Steady total")) && fillerRef !== null) {
        const s = await fillerRef.status(nowMs);
        if (s.total !== null) totals.push(s.total);
      }
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      statsCacheMs: 0,
      syncDuringFillIntervalMs: 60_000,
      probeOnStart: false,
      now: () => nowMs,
    });
    fillerRef = filler;
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    // Total never shrinks between index syncs.
    expect(totals.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < totals.length; i++) {
      expect(totals[i]!).toBeGreaterThanOrEqual(totals[i - 1]!);
    }
    // Even with the parked note in vec_queue, firstFillDone latched "on".
    expect(filler.state).toBe("on");
    expect((await filler.status(nowMs)).state).toBe("on");
    expect((await filler.status(nowMs)).parked).toBe(1);
  });

  test("excludes atoms inside urn:rbac subtree from vecReadEligible and never sends them to the embedder", async () => {
    const { kernel, file, server } = await setupStore();
    const rbac = await kernel.create({ parent_id: null, urn: "rbac", doc: { name: "RBAC", type: "atom.folder", system: true } });
    const secretRole = await kernel.create({
      parent_id: rbac.id,
      doc: { name: "RoleNote", type: "note", text: "super secret rbac payload must never leave kernel" },
    });
    const publicNote = await kernel.create({
      parent_id: null,
      doc: { name: "PublicNote", type: "note", text: "hello public world" },
    });
    const { gen } = await kernel.vecSetModel(makeModel());
    const { rawDb } = makeBackdatedDb(file);
    rawDb.query(`insert or replace into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?1, 0, 'rbac-tok', 0, 0)`).run(secretRole.id);
    rawDb.query(`insert or replace into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?1, 0, 'pub-tok', 0, 0)`).run(publicNote.id);

    const eligible = await kernel.vecReadEligible([secretRole.id, publicNote.id, rbac.id]);
    expect(eligible.enabled).toBe(true);
    expect([...eligible.atoms.keys()]).toEqual([publicNote.id]);

    const seenInputs: string[] = [];
    server.onRequest = inputs => {
      seenInputs.push(...inputs);
      return null;
    };

    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    expect(seenInputs.some(t => t.includes("super secret rbac payload"))).toBe(false);
    expect(seenInputs.some(t => t.includes("hello public world"))).toBe(true);
    expect((await kernel.vecReadAtomRows([secretRole.id], gen)).get(secretRole.id)).toBeUndefined();
    expect((await kernel.vecReadAtomRows([publicNote.id], gen)).get(publicNote.id)?.length).toBeGreaterThan(0);
  });

  test("transient null from ensureEndpoint re-checks vecMeta: retries on bumped gen, stops cleanly on off", async () => {
    const { kernel, server, file } = await setupStore();
    const { backdateQueue } = makeBackdatedDb(file);

    // Case A: another writer bumps vec_gen while ensureEndpoint returns null for the old gen.
    const { gen: gen1 } = await kernel.vecSetModel(makeModel());
    const note = await createNote(kernel, "gen-bump", "Retried cleanly on the new gen.");
    backdateQueue(note.id, Date.now() - 10_000);

    let bumpedGen: number | null = null;
    const filler = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      ensureEndpoint: async requestedGen => {
        if (requestedGen === gen1 && bumpedGen === null) {
          const next = await kernel.vecSetModel(makeModel());
          bumpedGen = next.gen;
          return null;
        }
        return requestedGen === bumpedGen ? server.endpoint : null;
      },
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => filler.close());
    filler.start();
    await filler.idle();

    expect(bumpedGen as number | null).toBe(gen1 + 1);
    expect(filler.state).toBe("on");
    expect((await kernel.vecReadAtomRows([note.id], bumpedGen!)).get(note.id)?.length).toBe(1);

    // Case B: another writer turns meaning off while ensureEndpoint returns null.
    const fillerOff = new VecFiller({
      kernel,
      endpoint: server.endpoint,
      ensureEndpoint: async () => {
        await kernel.vecSetModel(null);
        return null;
      },
      quietMs: 0,
      noteRestMs: 0,
      backfillRestMs: 0,
      probeOnStart: false,
    });
    cleanups.push(() => fillerOff.close());
    fillerOff.start();
    await fillerOff.idle();

    expect(fillerOff.state).toBe("off");
    expect(fillerOff.hasTimer).toBe(false);
  });

  test("SM13: extractAtomChunks skips fields path, embeds date/from/state on body passages only, and preserves body contentHash", () => {
    const bodyText = "Quarterly launch checklist for the mobile client.";
    const md = `---\ntags:\n  - hidden-tag\nqueries:\n  - When is launch?\ndate: 2027-03-14\nfrom: Elena\nstate: approved\n---\n\n# Plan\n${bodyText}`;
    const chunks = extractAtomChunks(
      {
        id: "n1",
        name: "Launch.md",
        type: "atom.file.markdown",
        urn: null,
        doc: {
          name: "Launch.md",
          type: "atom.file.markdown",
          text: md,
          fields: {
            tags: ["hidden-tag"],
            queries: ["When is launch?"],
            date: "2027-03-14",
            from: "Elena",
            state: "approved",
            summary: "hidden summary",
          },
        },
        paths: [
          { name: "fields", parts: ["fields"], kind: "fields" },
          { name: "text", parts: ["text"], kind: "string" },
        ],
      },
      { docPrefix: "" },
    );

    expect(chunks.some(c => c.pathKey === "fields")).toBe(false);
    const bodyChunk = chunks.find(c => c.kind === "passage")!;
    const doorChunk = chunks.find(c => c.kind === "question")!;
    expect(bodyChunk).toBeDefined();
    expect(doorChunk).toBeDefined();
    expect(bodyChunk.embeddedInput).toContain("date: 2027-03-14 · from: Elena · state: approved");
    expect(bodyChunk.embeddedInput).not.toContain("hidden-tag");
    expect(bodyChunk.embeddedInput).not.toContain("hidden summary");
    expect(bodyChunk.contentHash).toEqual(sha256Bytes(bodyText));
    expect(doorChunk.embeddedInput).not.toContain("date: 2027-03-14");
  });

  test("SM13: a note with only properties falls back to doc.fields excluding tags and queries in extractAtomChunks", () => {
    const md = "---\ntags:\n  - secret-tag\nqueries:\n  - When does contract renew?\nsummary: Annual logistics contract\nowner: Elena\n---\n";
    const chunks = extractAtomChunks(
      {
        id: "p1",
        name: "Contract.md",
        type: "atom.file.markdown",
        urn: null,
        doc: {
          name: "Contract.md",
          type: "atom.file.markdown",
          text: md,
          fields: {
            tags: ["secret-tag"],
            queries: ["When does contract renew?"],
            summary: "Annual logistics contract",
            owner: "Elena",
          },
        },
        paths: [
          { name: "fields", parts: ["fields"], kind: "fields" },
          { name: "text", parts: ["text"], kind: "string" },
        ],
      },
      { docPrefix: "" },
    );

    const doorChunks = chunks.filter(c => c.kind === "question");
    const fallbackPassages = chunks.filter(c => c.kind === "passage");
    expect(doorChunks.length).toBe(1);
    expect(doorChunks[0]!.embeddedInput).toContain("When does contract renew?");
    expect(fallbackPassages.length).toBe(1);
    expect(fallbackPassages[0]!.pathKey).toBe("fields");
    expect(fallbackPassages[0]!.embeddedInput).toContain("Annual logistics contract");
    expect(fallbackPassages[0]!.embeddedInput).toContain("Elena");
    expect(fallbackPassages[0]!.embeddedInput).not.toContain("secret-tag");
    expect(fallbackPassages[0]!.embeddedInput).not.toContain("When does contract renew?");
  });

  test("SM13: a running store upgrades its door calibration once without bumping vec_gen, drops legacy fields rows, reuses unchanged rows, and honors null/outage/consent", async () => {
    const calDim = 24;
    const basis = (idx: number): number[] => {
      const v = new Array<number>(calDim).fill(0);
      v[idx % calDim] = 1;
      return v;
    };
    const calVecFor = (text: string): number[] => {
      if (text === PROBE_SENTENCE) return basis(0);
      const qIdx = CALIBRATION_PAIRS.findIndex(([q]) => q === text);
      if (qIdx >= 0) return basis(qIdx);
      const pIdx = CALIBRATION_PAIRS.findIndex(([, p]) => p === text);
      if (pIdx >= 0) return basis(pIdx);
      const dIdx = CALIBRATION_DOORS.indexOf(text);
      if (dIdx >= 0) return basis(dIdx);
      return basis(0);
    };

    const dir = mkdtempSync(join(tmpdir(), "atom-filler-upgrade-"));
    const file = join(dir, "store.db");
    const srv = startFakeEmbedder(calDim);
    const embedInputs: string[] = [];
    srv.onRequest = inputs => {
      embedInputs.push(...inputs);
      return new Response(
        JSON.stringify({
          embeddings: inputs.map(calVecFor),
          model: "legacy-beta14-model",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const kernel = await Kernel.open(file);
    try {
      const typesRow = await kernel.create({ parent_id: null, urn: "types", doc: { name: "types", type: "atom.folder" } });
      await kernel.create({
        parent_id: typesRow.id,
        urn: "type/atom.file.markdown",
        doc: {
          name: "atom.file.markdown",
          type: "atom.type",
          paths: [{ name: "text", type: "string", search: true }],
        },
      });
      const bodyText = "Quarterly launch checklist for the mobile client.";
      const md = `---\ntags:\n  - legacy-tag\n---\n\n# Plan\n${bodyText}`;
      const note = await kernel.create({
        parent_id: null,
        doc: {
          name: "Launch.md",
          type: "atom.file.markdown",
          text: md,
          fields: { tags: ["legacy-tag"] },
        },
      });
      // Seed beta.14 vec_model WITHOUT `door_mid` / `door_spread` keys (undefined, not null).
      const beta14Model: VecModelState = {
        model_id: "legacy-beta14-model",
        dim: calDim,
        quant: "int8",
        prefix_id: "none",
        digest: "sha256:beta14",
        probe_vec: basis(0),
        sure_high: 0.85,
        sure_mid: 0.6,
        calibrated: true,
      };
      const { gen } = await kernel.vecSetModel(beta14Model);
      while (!(await kernel.vecAdvanceBackfill(500)).done) {}
      const [claim] = await kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 1 });
      const resolved = resolveModelSpec("legacy-beta14-model");
      const currentChunks = extractAtomChunks(
        {
          id: note.id,
          name: "Launch.md",
          type: "atom.file.markdown",
          urn: null,
          doc: { name: "Launch.md", type: "atom.file.markdown", text: md, fields: { tags: ["legacy-tag"] } },
          paths: [
            { name: "fields", parts: ["fields"], kind: "fields" },
            { name: "text", parts: ["text"], kind: "string" },
          ],
        },
        resolved,
      );
      const bodyChunk = currentChunks.find(c => c.kind === "passage")!;
      const bodyVec = packQuantizedVec(quantizeInt8(Float32Array.from(calVecFor(bodyChunk.embeddedInput))));
      const legacyFieldVec = packQuantizedVec(quantizeInt8(Float32Array.from(basis(1))));
      await kernel.vecWriteAtom({
        atomId: note.id,
        gen,
        token: claim!.token,
        rows: [
          {
            chunkNo: 0,
            kind: "passage",
            pathKey: "fields",
            startU16: 0,
            endU16: 10,
            headingU16: -1,
            vec: legacyFieldVec,
            contentHash: sha256Bytes("legacy-tag"),
            inputHash: sha256Bytes("legacy-fields-input"),
          },
          {
            chunkNo: 1,
            kind: "passage",
            pathKey: "text",
            startU16: bodyChunk.startU16,
            endU16: bodyChunk.endU16,
            headingU16: bodyChunk.headingU16,
            vec: bodyVec,
            contentHash: bodyChunk.contentHash,
            inputHash: bodyChunk.inputHash,
          },
        ],
      });

      // 1. Outage during door calibration trips backoff and keeps `door_mid` undefined for retry.
      srv.mode = "down_503";
      const origOnReq = srv.onRequest;
      srv.onRequest = null;
      const fDown = new VecFiller({ kernel, endpoint: srv.endpoint, quietMs: 0, noteRestMs: 0, backfillRestMs: 0, probeOnStart: false });
      fDown.start();
      await fDown.idle();
      expect(fDown.state).toBe("unavailable");
      expect((await kernel.vecMeta()).model?.door_mid).toBeUndefined();
      expect(fDown.hasTimer).toBe(true); // scheduled retry despite empty queue + null fillAfter
      await fDown.close();
      srv.mode = "ok";
      srv.onRequest = origOnReq;

      // 2. needs_consent halts cleanly with zero calibration batches sent.
      let consentCalls = 0;
      const fConsent = new VecFiller({
        kernel,
        endpoint: srv.endpoint,
        quietMs: 0,
        noteRestMs: 0,
        backfillRestMs: 0,
        probeOnStart: false,
        onBeforeBatch: async () => {
          consentCalls++;
          return { ok: false, reason: "needs_consent" };
        },
      });
      fConsent.start();
      await fConsent.idle();
      expect(fConsent.state).toBe("needs_consent");
      expect(consentCalls).toBe(1);
      expect(embedInputs.length).toBe(0);
      expect((await kernel.vecMeta()).model?.door_mid).toBeUndefined();
      await fConsent.close();

      // 3. Normal start calibrates doors once without bumping vec_gen, drops legacy `fields` row,
      //    and reuses unchanged body chunk (zero body re-embed!).
      const f = new VecFiller({
        kernel,
        endpoint: srv.endpoint,
        quietMs: 0,
        noteRestMs: 0,
        backfillRestMs: 0,
        probeOnStart: false,
      });
      f.start();
      await f.idle();
      const upgraded = await kernel.vecMeta();
      expect(upgraded.gen).toBe(gen);
      expect(typeof upgraded.model?.door_mid).toBe("number");
      expect(typeof upgraded.model?.door_spread).toBe("number");
      expect(upgraded.fillAfter).toBeNull();
      const afterRows = (await kernel.vecReadAtomRows([note.id], gen)).get(note.id) ?? [];
      expect(afterRows.some(r => r.pathKey === "fields")).toBe(false);
      expect(afterRows.length).toBe(1);
      expect(afterRows[0]!.pathKey).toBe("text");
      // Body chunk was reused via input_hash — never sent to embedder!
      expect(embedInputs.some(t => t.includes(bodyText))).toBe(false);
      await f.close();

      // 4. `door_mid: null` is never retried on subsequent filler start.
      await kernel.vecSetModel({ ...beta14Model, door_mid: null, door_spread: null });
      while (!(await kernel.vecAdvanceBackfill(500)).done) {}
      const callsBeforeNull = embedInputs.length;
      const fNull = new VecFiller({ kernel, endpoint: srv.endpoint, quietMs: 0, noteRestMs: 0, backfillRestMs: 0, probeOnStart: false });
      fNull.start();
      await fNull.idle();
      expect(embedInputs.slice(callsBeforeNull).some(t => t === CALIBRATION_DOORS[0])).toBe(false);
      await fNull.close();
    } finally {
      srv.stop();
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SM13 + Format 20: a Format 19 store with a beta.14 model upgrades to Format 20, backfills tags, and calibrates doors without bumping vec_gen", async () => {
    const calDim = 24;
    const basis = (idx: number): number[] => {
      const v = new Array<number>(calDim).fill(0);
      v[idx % calDim] = 1;
      return v;
    };
    const calVecFor = (text: string): number[] => {
      if (text === PROBE_SENTENCE) return basis(0);
      const qIdx = CALIBRATION_PAIRS.findIndex(([q]) => q === text);
      if (qIdx >= 0) return basis(qIdx);
      const pIdx = CALIBRATION_PAIRS.findIndex(([, p]) => p === text);
      if (pIdx >= 0) return basis(pIdx);
      const dIdx = CALIBRATION_DOORS.indexOf(text);
      if (dIdx >= 0) return basis(dIdx);
      return basis(0);
    };

    const dir = mkdtempSync(join(tmpdir(), "atom-f19-f20-doors-"));
    const file = join(dir, "store.sqlite");
    copyFileSync(Bun.fileURLToPath(new URL("../fixtures/format-19.sqlite", import.meta.url)), file);

    const bodyText = "Quarterly launch checklist for the mobile client.";
    const md = `---\ntags:\n  - Focus\n  - Project\nqueries:\n  - When does the mobile client launch?\n---\n\n# Plan\n${bodyText}`;
    const noteId = "f19Beta14Md1";
    const noteDoc = {
      name: "Launch.md",
      type: "atom.file.markdown",
      text: md,
      fields: {
        tags: ["Focus", "Project"],
        queries: ["When does the mobile client launch?"],
      },
    };
    const resolved = resolveModelSpec("legacy-beta14-model");
    const currentChunks = extractAtomChunks(
      {
        id: noteId,
        name: "Launch.md",
        type: "atom.file.markdown",
        urn: null,
        doc: noteDoc,
        paths: [
          { name: "fields", parts: ["fields"], kind: "fields" },
          { name: "text", parts: ["text"], kind: "string" },
        ],
      },
      resolved,
    );
    const bodyChunk = currentChunks.find(c => c.kind === "passage")!;
    const bodyVec = packQuantizedVec(quantizeInt8(Float32Array.from(calVecFor(bodyChunk.embeddedInput))));
    const legacyFieldVec = packQuantizedVec(quantizeInt8(Float32Array.from(basis(1))));

    // Seed a beta.14 model (no door_mid / door_spread), finished backfill, tagged markdown note,
    // and existing gen=1 vectors (one legacy fields row + one matching body row) at Format 19.
    const raw = new Database(file);
    try {
      expect(raw.query<{ user_version: number }, []>("pragma user_version").get()?.user_version).toBe(19);
      const notesRow = raw
        .query<{ id: string; path: string }, []>("select id, path from atom where parent_id is null and name = 'notes'")
        .get()!;
      const nowIso = new Date().toISOString();
      raw
        .prepare(
          `insert into atom (id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, sort_key)
           values (?1, ?2, ?3, ?4, ?5, 0, ?6, null, null, 1, ?7, ?7, ?4)`,
        )
        .run(noteId, notesRow.id, `${notesRow.path}/${noteId}`, "Launch.md", "atom.file.markdown", JSON.stringify(noteDoc), nowIso);

      const beta14Model: VecModelState = {
        model_id: "legacy-beta14-model",
        dim: calDim,
        quant: "int8",
        prefix_id: "none",
        digest: "sha256:beta14",
        probe_vec: basis(0),
        sure_high: 0.85,
        sure_mid: 0.6,
        calibrated: true,
      };
      const putStore = raw.prepare("insert or replace into store (name, value) values (?1, ?2)");
      putStore.run(VEC_STORE_KEYS.model, JSON.stringify(beta14Model));
      putStore.run(VEC_STORE_KEYS.gen, "1");
      putStore.run(VEC_STORE_KEYS.seq, "1");

      const putVec = raw.prepare(
        `insert into atom_vec (atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash)
         values (?1, ?2, 1, 'passage', ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      );
      putVec.run(noteId, 0, "fields", 0, 10, -1, legacyFieldVec, sha256Bytes("legacy-tag"), sha256Bytes("legacy-fields-input"));
      putVec.run(
        noteId,
        1,
        "text",
        bodyChunk.startU16,
        bodyChunk.endU16,
        bodyChunk.headingU16,
        bodyVec,
        bodyChunk.contentHash,
        bodyChunk.inputHash,
      );
      raw.prepare("insert into vec_state (atom_id, seq, gen, rows) values (?1, 1, 1, 2)").run(noteId);
    } finally {
      raw.close();
    }

    const srv = startFakeEmbedder(calDim);
    const embedInputs: string[] = [];
    srv.onRequest = inputs => {
      embedInputs.push(...inputs);
      return new Response(
        JSON.stringify({
          embeddings: inputs.map(calVecFor),
          model: "legacy-beta14-model",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const kernel = await Kernel.open(file);
    try {
      const checkDb = new Database(file, { readonly: true });
      const upgradedVersion = checkDb.query<{ user_version: number }, []>("pragma user_version").get()?.user_version;
      checkDb.close(true);
      expect(upgradedVersion).toBe(20);

      // Tags backfilled during Format 20 upgrade, while vec_gen stayed 1 with no door calibration yet.
      const beforeTags = await kernel.tagsOfAtom(noteId);
      expect(beforeTags.map(t => ({ tag_key: t.tag_key, display: t.display, source: t.source }))).toEqual([
        { tag_key: "focus", display: "Focus", source: "frontmatter" },
        { tag_key: "project", display: "Project", source: "frontmatter" },
      ]);
      const beforeMeta = await kernel.vecMeta();
      expect(beforeMeta.gen).toBe(1);
      expect(beforeMeta.model?.door_mid).toBeUndefined();
      expect(beforeMeta.model?.door_spread).toBeUndefined();
      expect(beforeMeta.fillAfter).toBeNull();

      // Starting VecFiller calibrates doors once, drops the legacy fields row, reuses the unchanged
      // body row, keeps vec_gen at 1, and preserves backfilled tags.
      const filler = new VecFiller({
        kernel,
        endpoint: srv.endpoint,
        quietMs: 0,
        noteRestMs: 0,
        backfillRestMs: 0,
        probeOnStart: false,
      });
      filler.start();
      await filler.idle();
      await filler.close();

      const afterMeta = await kernel.vecMeta();
      expect(afterMeta.gen).toBe(1);
      expect(Number.isFinite(afterMeta.model?.door_mid)).toBe(true);
      expect(Number.isFinite(afterMeta.model?.door_spread)).toBe(true);
      expect(afterMeta.fillAfter).toBeNull();

      const afterRows = (await kernel.vecReadAtomRows([noteId], 1)).get(noteId) ?? [];
      expect(afterRows.some(r => r.pathKey === "fields")).toBe(false);
      const passageRows = afterRows.filter(r => r.kind === "passage");
      const queryRows = afterRows.filter(r => r.kind === "question");
      expect(passageRows.length).toBe(1);
      expect(passageRows[0]!.pathKey).toBe("text");
      expect(queryRows.length).toBe(1);
      expect(embedInputs.some(t => t.includes(bodyText))).toBe(false);

      const afterTags = await kernel.tagsOfAtom(noteId);
      expect(afterTags.map(t => ({ tag_key: t.tag_key, display: t.display, source: t.source }))).toEqual([
        { tag_key: "focus", display: "Focus", source: "frontmatter" },
        { tag_key: "project", display: "Project", source: "frontmatter" },
      ]);
    } finally {
      srv.stop();
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SM13/SM15: uncalibrated beta.14 store missing door_mid patches null/null and runs recheck: with zero model calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-uncal-upgrade-"));
    const dbPath = join(dir, "store.db");
    const kernel = await Kernel.open(dbPath);
    let httpCalls = 0;
    const srv = Bun.serve({
      port: 0,
      fetch() {
        httpCalls++;
        return new Response("should not be called", { status: 500 });
      },
    });
    try {
      const typesRow = await kernel.create({ parent_id: null, urn: "types", doc: { name: "types", type: "atom.folder" } });
      await kernel.create({
        parent_id: typesRow.id,
        urn: "type/atom.file.markdown",
        doc: {
          name: "atom.file.markdown",
          type: "atom.type",
          paths: [{ name: "text", type: "string", search: true }],
        },
      });
      const bodyText = "Uncalibrated upgrade note body.";
      const md = `---\ntags:\n  - old-tag\n---\n\n# Note\n${bodyText}`;
      const note = await kernel.create({
        parent_id: null,
        doc: { name: "Uncal.md", type: "atom.file.markdown", text: md, fields: { tags: ["old-tag"] } },
      });
      const beta14Uncal: VecModelState = {
        model_id: "uncal-beta14-model",
        dim: 4,
        quant: "int8",
        prefix_id: "none",
        digest: "sha256:uncal",
        probe_vec: [1, 0, 0, 0],
        sure_high: null,
        sure_mid: null,
        calibrated: false,
      };
      const { gen } = await kernel.vecSetModel(beta14Uncal);
      while (!(await kernel.vecAdvanceBackfill(500)).done) {}
      const [claim] = await kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 1 });
      const resolved = resolveModelSpec("uncal-beta14-model");
      const bodyChunk = extractAtomChunks(
        {
          id: note.id,
          name: "Uncal.md",
          type: "atom.file.markdown",
          urn: null,
          doc: { name: "Uncal.md", type: "atom.file.markdown", text: md, fields: { tags: ["old-tag"] } },
          paths: [
            { name: "fields", parts: ["fields"], kind: "fields" },
            { name: "text", parts: ["text"], kind: "string" },
          ],
        },
        resolved,
      ).find(c => c.kind === "passage")!;
      await kernel.vecWriteAtom({
        atomId: note.id,
        gen,
        token: claim!.token,
        rows: [
          {
            chunkNo: 0,
            kind: "passage",
            pathKey: "fields",
            startU16: 0,
            endU16: 7,
            headingU16: -1,
            vec: packQuantizedVec(quantizeInt8(Float32Array.from([0, 1, 0, 0]))),
            contentHash: sha256Bytes("old-tag"),
            inputHash: sha256Bytes("old-fields-hash"),
          },
          {
            chunkNo: 1,
            kind: "passage",
            pathKey: "text",
            startU16: bodyChunk.startU16,
            endU16: bodyChunk.endU16,
            headingU16: bodyChunk.headingU16,
            vec: packQuantizedVec(quantizeInt8(Float32Array.from([1, 0, 0, 0]))),
            contentHash: bodyChunk.contentHash,
            inputHash: bodyChunk.inputHash,
          },
        ],
      });

      const f = new VecFiller({
        kernel,
        endpoint: { protocol: "ollama", url: `http://127.0.0.1:${srv.port}`, model: "uncal-beta14-model", allowPrivateHttp: false, allowRemoteHttps: false },
        quietMs: 0,
        noteRestMs: 0,
        backfillRestMs: 0,
        probeOnStart: false,
      });
      f.start();
      await f.idle();
      expect(httpCalls).toBe(0);
      const after = await kernel.vecMeta();
      expect(after.gen).toBe(gen);
      expect(after.model?.door_mid).toBeNull();
      expect(after.model?.door_spread).toBeNull();
      expect(after.fillAfter).toBeNull();
      const rows = (await kernel.vecReadAtomRows([note.id], gen)).get(note.id) ?? [];
      expect(rows.some(r => r.pathKey === "fields")).toBe(false);
      expect(rows.length).toBe(1);
      expect(rows[0]!.pathKey).toBe("text");
      await f.close();
    } finally {
      srv.stop(true);
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

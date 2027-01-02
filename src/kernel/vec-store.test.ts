// SM6, SM7, SM8b, SM9, SM10, SM12, ST8 (Format 19): schema, index, and CHECK constraint tests,
// 1-line edit diffing ignoring shifted offsets (Item #4), same-tx delete-before-insert on gen bump
// and cutter chunk_no shift, required token + queue-filling backfill (Items #1-#3), dim_mismatch
// check (Item #9), ineligible cleanup (Item #10), EXPLAIN index check for gen < current (Item #7),
// lean vecReadSlice (Item #8), move zero-write invariant, delete/Bin/kept-out single-statement
// vec_seq bump via row_number(), rows=0 floor pruning, ST8 export exclusion, RAM cap clamping,
// and VectorIndex catchUp wiring.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel } from "./kernel";
import { FORMAT, STEPS } from "./store";
import { packQuantizedVec, unpackQuantizedVec } from "./vec/quantize";
import { VectorIndex } from "./vec/index";
import {
  computeRamCapBytes,
  parseVecModelState,
  serializeVecModelState,
  VEC_RAM_CAP_MAX_BYTES,
  VEC_RAM_CAP_MIN_BYTES,
  VEC_SQLITE_SLICE_LIMIT,
  VEC_STORE_KEYS,
  type VecModelState,
  type VecRowInput,
} from "./vec-store";

function hash32(seed: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher("sha256").update(seed).digest());
}

function makeVecBytes(dim: number, seed: number): Uint8Array {
  const values = new Int8Array(dim);
  let s = seed >>> 0;
  for (let i = 0; i < dim; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    values[i] = ((s >>> 24) % 255) - 127;
  }
  return packQuantizedVec({ values, scale: 0.01 });
}

function makeModel(dim = 8, modelId = "test-embed"): VecModelState {
  return {
    model_id: modelId,
    dim,
    quant: "int8",
    prefix_id: "none",
    digest: "sha256:abc",
    probe_vec: Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0)),
    sure_high: 0.65,
    sure_mid: 0.45,
    calibrated: true,
  };
}

function makeRow(chunkNo: number, seed: string, kind: "passage" | "question" = "passage", dim = 8): VecRowInput {
  return {
    chunkNo,
    kind,
    pathKey: "text",
    startU16: chunkNo * 10,
    endU16: chunkNo * 10 + 9,
    headingU16: -1,
    vec: makeVecBytes(dim, chunkNo + seed.length * 100),
    contentHash: hash32(`body:${seed}`),
    inputHash: hash32(`input:${seed}`),
  };
}

async function openTempSqlite() {
  const dir = mkdtempSync(join(tmpdir(), "atom-vec-f19-"));
  const file = join(dir, "store.sqlite");
  const kernel = await Kernel.open(file);
  return {
    dir,
    file,
    kernel,
    async cleanup() {
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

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

async function enqueueAndClaim(file: string, kernel: Kernel, atomId: string, token = "tok-test"): Promise<string> {
  const db = new Database(file);
  try {
    db.query(
      `insert into vec_queue (atom_id, updated_at, token, attempts, retry_at)
       values (?1, ?2, ?3, 1, ?4)
       on conflict (atom_id) do update set token = excluded.token, retry_at = excluded.retry_at`,
    ).run(atomId, Date.now(), token, Date.now() + 60_000);
  } finally {
    db.close(true);
  }
  void kernel;
  return token;
}

describe("Format 19 vec store helpers and RAM budget", () => {
  test("computeRamCapBytes clamps between 64 MiB and 2 GiB and honors cgroup limit", () => {
    const GiB = 1024 * 1024 * 1024;
    const MiB = 1024 * 1024;
    expect(computeRamCapBytes(128 * MiB, null)).toBe(VEC_RAM_CAP_MIN_BYTES);
    expect(computeRamCapBytes(1 * GiB, null)).toBe(256 * MiB);
    expect(computeRamCapBytes(4 * GiB, null)).toBe(1 * GiB);
    expect(computeRamCapBytes(64 * GiB, null)).toBe(VEC_RAM_CAP_MAX_BYTES);
    expect(computeRamCapBytes(64 * GiB, 512 * MiB)).toBe(128 * MiB);
    expect(computeRamCapBytes(64 * GiB, 100 * MiB)).toBe(VEC_RAM_CAP_MIN_BYTES);
    expect(computeRamCapBytes(512 * MiB, 8 * GiB)).toBe(128 * MiB);
  });
});

describe("Format 19 SQLite schema, write-tx gate, diffing, backfill, delete, prune, and ST8", () => {
  test("FORMAT is >= 19, STEPS[18] is empty Format 18 step, and atom_vec is normal ROWID STRICT with unique (atom_id, kind, input_hash)", async () => {
    expect(FORMAT).toBeGreaterThanOrEqual(19);
    expect(STEPS[18]).toEqual([]);
    const t = await openTempSqlite();
    try {
      const db = new Database(t.file, { readonly: true });
      try {
        const tbl = db
          .query<{ name: string; sql: string }, []>(`select name, sql from sqlite_master where type = 'table' and name in ('atom_vec', 'vec_state', 'vec_queue') order by name`)
          .all();
        const byName = new Map(tbl.map(r => [r.name, r.sql.toLowerCase()]));
        expect(byName.get("atom_vec")).toContain("strict");
        expect(byName.get("atom_vec")).not.toContain("without rowid");
        expect(byName.get("vec_state")).toContain("without rowid");
        expect(byName.get("vec_queue")).toContain("without rowid");

        const idx = db
          .query<{ name: string; sql: string }, []>(`select name, sql from sqlite_master where type = 'index' and tbl_name in ('atom_vec', 'vec_state', 'vec_queue')`)
          .all();
        const idxMap = new Map(idx.map(r => [r.name, (r.sql ?? "").toLowerCase()]));
        expect(idxMap.get("atom_vec_ix_gen")).toContain("(gen, atom_id, chunk_no)");
        expect(idxMap.get("atom_vec_ix_input")).toContain("unique");
        expect(idxMap.get("atom_vec_ix_input")).toContain("(atom_id, kind, input_hash)");
        expect(idxMap.get("vec_state_ix_seq")).toContain("unique");
        expect(idxMap.get("vec_queue_ix_order")).toContain("(updated_at desc, atom_id)");

        // Item #7: EXPLAIN QUERY PLAN for vecDrainOldGen uses atom_vec_ix_gen via `gen < ?`.
        const plan = db
          .query<{ detail: string }, [number, number]>(
            `explain query plan select atom_id, chunk_no from atom_vec where gen < ?1 order by gen asc, atom_id asc, chunk_no asc limit ?2`,
          )
          .all(2, 100);
        expect(plan.map(p => p.detail).join(" ")).toContain("atom_vec_ix_gen");
      } finally {
        db.close(true);
      }

      await registerNoteType(t.kernel);
      const folder = await t.kernel.create({ parent_id: null, doc: { name: "Notes", type: "atom.folder" } });
      const note = await t.kernel.create({ parent_id: folder.id, doc: { name: "A", type: "note", text: "Hello" } });
      const { gen } = await t.kernel.vecSetModel(makeModel());
      const sharedInput = hash32("same-input");

      const tok1 = await enqueueAndClaim(t.file, t.kernel, note.id, "tok-1");
      const okRes = await t.kernel.vecWriteAtom({
        atomId: note.id,
        gen,
        token: tok1,
        rows: [
          { ...makeRow(0, "p0", "passage"), inputHash: sharedInput },
          { ...makeRow(1, "q1", "question"), inputHash: sharedInput },
        ],
      });
      expect(okRes).toEqual({ ok: true, seq: 1, written: 2, deleted: 0, rows: 2 });

      // Item #9: wrong vec byte length rejected with dim_mismatch.
      const tokDim = await enqueueAndClaim(t.file, t.kernel, note.id, "tok-dim");
      expect(
        await t.kernel.vecWriteAtom({
          atomId: note.id,
          gen,
          token: tokDim,
          rows: [{ ...makeRow(0, "bad-dim", "passage", 4) }],
        }),
      ).toEqual({ ok: false, reason: "dim_mismatch" });

      const tokDup = await enqueueAndClaim(t.file, t.kernel, note.id, "tok-dup");
      await expect(
        t.kernel.vecWriteAtom({
          atomId: note.id,
          gen,
          token: tokDup,
          rows: [
            { ...makeRow(0, "p0", "passage"), inputHash: sharedInput },
            { ...makeRow(1, "p1", "passage"), inputHash: sharedInput },
          ],
        }),
      ).rejects.toThrow(/Duplicate atom_vec/);

      // Direct SQL constraint check on atom_vec_ix_input (no gen column).
      const rw = new Database(t.file);
      try {
        expect(() =>
          rw
            .query(
              `insert into atom_vec (atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash)
               values (?, 2, ?, 'passage', 'text', 0, 5, -1, ?, ?, ?)`,
            )
            .run(note.id, gen + 1, makeVecBytes(8, 9), hash32("other-body"), sharedInput),
        ).toThrow(/UNIQUE constraint failed/);
      } finally {
        rw.close(true);
      }
    } finally {
      await t.cleanup();
    }
  });

  test("Item #4: shifted offsets across 90-passage note write only the 1 edited row; gen bump and chunk_no shift succeed", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      const note = await t.kernel.create({ parent_id: null, doc: { name: "Long", type: "note", text: "Lots of text" } });
      const { gen: gen1 } = await t.kernel.vecSetModel(makeModel());

      const rows90 = Array.from({ length: 90 }, (_, i) => makeRow(i, `p-${i}`));
      const w1 = await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen1, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t1"), rows: rows90 });
      expect(w1).toEqual({ ok: true, seq: 1, written: 90, deleted: 0, rows: 90 });

      // 1-line edit at top (chunk 0) shifting offsets of ALL 89 untouched passages -> writes 1 row, keeps original offsets.
      const shiftedEdited90 = rows90.map((r, i) =>
        i === 0
          ? makeRow(0, "p-0-edited")
          : { ...r, startU16: r.startU16 + 17, endU16: r.endU16 + 17, headingU16: 5 },
      );
      const w2 = await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen1, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t2"), rows: shiftedEdited90 });
      expect(w2).toEqual({ ok: true, seq: 2, written: 1, deleted: 1, rows: 90 });
      const storedAfter = (await t.kernel.vecReadAtomRows([note.id], gen1)).get(note.id)!;
      expect(storedAfter.find(r => r.chunkNo === 1)?.startU16).toBe(rows90[1]!.startU16);
      expect(storedAfter.find(r => r.chunkNo === 1)?.headingU16).toBe(-1);

      // Identical rewrite writes 0 rows and leaves seq unchanged.
      const wSame = await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen1, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t3"), rows: shiftedEdited90 });
      expect(wSame).toEqual({ ok: true, seq: null, written: 0, deleted: 0, rows: 90 });

      // Cutter shift: swap chunk_no 0 and 1 keeping identical input_hash (same gen).
      const shifted = [
        { ...shiftedEdited90[1]!, chunkNo: 0 },
        { ...shiftedEdited90[0]!, chunkNo: 1 },
        ...shiftedEdited90.slice(2),
      ];
      const wShift = await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen1, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t4"), rows: shifted });
      expect(wShift).toEqual({ ok: true, seq: 3, written: 2, deleted: 2, rows: 90 });

      // Model gen bump with identical input_hash replaces atom's old-gen rows in one tx with zero doubled rows.
      const { gen: gen2 } = await t.kernel.vecSetModel(makeModel(8, "model-v2"));
      expect(gen2).toBe(gen1 + 1);
      expect(
        await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen1, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t5"), rows: shifted }),
      ).toEqual({ ok: false, reason: "gen_mismatch" });

      const wGen2 = await t.kernel.vecWriteAtom({ atomId: note.id, gen: gen2, token: await enqueueAndClaim(t.file, t.kernel, note.id, "t6"), rows: shifted.slice(0, 10) });
      expect(wGen2).toEqual({ ok: true, seq: 4, written: 10, deleted: 90, rows: 10 });
      expect((await t.kernel.vecReadAtomRows([note.id], gen2)).get(note.id)?.length).toBe(10);
      expect((await t.kernel.vecReadAtomRows([note.id], gen1)).size).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  test("Items #1-#3 & #10: queue-filling backfill preserves fresh saves, deletes vec_fill_after when done, and ineligible cleans up", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      const nOld = await t.kernel.create({ parent_id: null, doc: { name: "Old", type: "note", text: "old" } });
      const nFresh = await t.kernel.create({ parent_id: null, doc: { name: "Fresh", type: "note", text: "fresh" } });
      const folder = await t.kernel.create({ parent_id: null, doc: { name: "Folder", type: "atom.folder" } });

      // Enable model: fillAfter starts at "" (not null).
      const { gen } = await t.kernel.vecSetModel(makeModel());
      expect((await t.kernel.vecMeta()).fillAfter).toBe("");

      // Fresh save happens BEFORE backfill runs -> gets newer updated_at and fresh token.
      await t.kernel.update(nFresh.id, { doc: { name: "Fresh", type: "note", text: "fresh-2" } });
      const [freshQ] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 5_000 });
      expect(freshQ?.atomId).toBe(nFresh.id);

      // Backfill fills vec_queue (ON CONFLICT DO NOTHING) and deletes vec_fill_after at end (`null`).
      const bf = await t.kernel.vecAdvanceBackfill(500);
      expect(bf.done).toBe(true);
      expect(bf.cursor).toBeNull();
      expect(bf.enqueued).toBe(1); // nOld only; nFresh already queued!
      expect((await t.kernel.vecMeta()).fillAfter).toBeNull();

      // Fresh save's queue row and token were NOT clobbered by backfill.
      const db = new Database(t.file, { readonly: true });
      const qFreshRow = db.query<{ token: string }, [string]>(`select token from vec_queue where atom_id = ?`).get(nFresh.id);
      db.close(true);
      expect(qFreshRow?.token).toBe(freshQ!.token);

      // Calling backfill again once finished is a no-op.
      expect(await t.kernel.vecAdvanceBackfill(500)).toEqual({ enqueued: 0, scanned: 0, done: true, cursor: null });

      // Fresh save while backfill holds an old token invalidates the backfill write.
      const [oldQ] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 5_000 });
      expect(oldQ?.atomId).toBe(nOld.id);
      await t.kernel.update(nOld.id, { doc: { name: "Old", type: "note", text: "edited-during-backfill" } });
      const staleRes = await t.kernel.vecWriteAtom({ atomId: nOld.id, gen, token: oldQ!.token, rows: [makeRow(0, "old-text")] });
      expect(staleRes).toEqual({ ok: false, reason: "stale_token" });

      // Item #10: ineligible write removes existing atom_vec rows and bumps vec_state(rows=0, seq).
      const [nOldLive] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 120_000, quietMs: 5_000 });
      const okOld = await t.kernel.vecWriteAtom({ atomId: nOld.id, gen, token: nOldLive!.token, rows: [makeRow(0, "ok")] });
      expect(okOld.ok).toBe(true);
      // Plant stale vec row for non-searchable folder and mark queued, then call vecWriteAtom -> ineligible + cleanup.
      const rw = new Database(t.file);
      rw.query(
        `insert into atom_vec (atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash)
         values (?, 0, ?, 'passage', 'text', 0, 1, -1, ?, ?, ?)`,
      ).run(folder.id, gen, makeVecBytes(8, 1), hash32("fb"), hash32("fi"));
      rw.query(`insert into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?, 0, 'tok-inel', 0, 0)`).run(folder.id);
      rw.close(true);
      const seqBefore = (await t.kernel.vecMeta()).seq;
      const inel = await t.kernel.vecWriteAtom({ atomId: folder.id, gen, token: "tok-inel", rows: [makeRow(0, "f")] });
      expect(inel).toEqual({ ok: false, reason: "ineligible" });
      expect((await t.kernel.vecReadAtomRows([folder.id], gen)).size).toBe(0);
      const after = await t.kernel.vecReadStateSince(seqBefore, 10);
      expect(after).toEqual([{ atomId: folder.id, seq: seqBefore + 1, gen, rows: 0 }]);
    } finally {
      await t.cleanup();
    }
  });

  test("write-tx vec_model gating, move zero-write invariant, claim lease, and turn-off monotonic vec_gen", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      const f1 = await t.kernel.create({ parent_id: null, doc: { name: "F1", type: "atom.folder" } });
      const f2 = await t.kernel.create({ parent_id: null, doc: { name: "F2", type: "atom.folder" } });
      const nOff = await t.kernel.create({ parent_id: f1.id, doc: { name: "Off", type: "note", text: "hi" } });
      expect((await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 })).length).toBe(0);
      expect((await t.kernel.vecWriteAtom({ atomId: nOff.id, gen: 0, token: "x", rows: [] })).ok).toBe(false);

      const { gen: g1 } = await t.kernel.vecSetModel(makeModel());
      expect(g1).toBe(1);

      const n1 = await t.kernel.create({ parent_id: f1.id, doc: { name: "One", type: "note", text: "hello" } });
      const now = Date.now();
      expect((await t.kernel.vecClaimQueue({ nowMs: now, quietMs: 5_000 })).length).toBe(0);
      const claimed = await t.kernel.vecClaimQueue({ nowMs: now + 6_000, quietMs: 5_000, leaseMs: 60_000 });
      expect(claimed.length).toBe(1);
      expect(claimed[0]!.retryAt).toBe(now + 66_000);
      expect((await t.kernel.vecClaimQueue({ nowMs: now + 30_000, quietMs: 5_000 })).length).toBe(0);
      const reclaimed = await t.kernel.vecClaimQueue({ nowMs: now + 67_000, quietMs: 5_000 });
      expect(reclaimed[0]!.attempts).toBe(2);

      expect(await t.kernel.vecWriteAtom({ atomId: n1.id, gen: g1, token: "wrong-token", rows: [makeRow(0, "a")] })).toEqual({ ok: false, reason: "stale_token" });
      expect((await t.kernel.vecWriteAtom({ atomId: n1.id, gen: g1, token: reclaimed[0]!.token, rows: [makeRow(0, "a")] })).ok).toBe(true);
      expect((await t.kernel.vecClaimQueue({ nowMs: now + 200_000, quietMs: 0 })).length).toBe(0);

      // Move writes ZERO queue rows.
      await t.kernel.move(n1.id, f2.id);
      expect((await t.kernel.vecClaimQueue({ nowMs: now + 300_000, quietMs: 0 })).length).toBe(0);

      // Rename enqueues.
      await t.kernel.update(n1.id, { doc: { name: "OneRenamed", type: "note", text: "hello" } });
      const afterRename = await t.kernel.vecClaimQueue({ nowMs: now + 400_000, quietMs: 0 });
      expect(afterRename.map(q => q.atomId)).toEqual([n1.id]);

      expect(await t.kernel.vecFailQueue(n1.id, "bad", now + 500_000)).toBe(false);
      expect(await t.kernel.vecFailQueue(n1.id, afterRename[0]!.token, now + 500_000)).toBe(true);
      expect((await t.kernel.vecClaimQueue({ nowMs: now + 450_000, quietMs: 0 })).length).toBe(0);
      expect((await t.kernel.vecClaimQueue({ nowMs: now + 501_000, quietMs: 0 })).length).toBe(1);

      const { gen: gOff } = await t.kernel.vecSetModel(null);
      expect(gOff).toBe(g1 + 1);
      const meta = await t.kernel.vecMeta();
      expect(meta.model).toBeNull();
      expect(meta.fillAfter).toBeNull();
      expect(await t.kernel.vecDrainOldGen(gOff, 10)).toEqual({ deleted: 1, more: false });
      expect((await t.kernel.vecReadSlice(g1, null)).rows).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });

  test("delete, vecPruneFloor (rows=0 only), lean keyset slicing, ST8 exclusion, and VectorIndex catchUp", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      const { gen } = await t.kernel.vecSetModel(makeModel());
      const folder = await t.kernel.create({ parent_id: null, doc: { name: "Vault", type: "atom.folder" } });
      const n1 = await t.kernel.create({ parent_id: folder.id, doc: { name: "N1", type: "note", text: "one" } });
      const n2 = await t.kernel.create({ parent_id: folder.id, doc: { name: "N2", type: "note", text: "two" } });
      const n3 = await t.kernel.create({ parent_id: folder.id, doc: { name: "N3", type: "note", text: "three" } });
      const keep = await t.kernel.create({ parent_id: null, doc: { name: "Keep", type: "note", text: "alive" } });

      await t.kernel.vecWriteAtom({ atomId: n1.id, gen, token: await enqueueAndClaim(t.file, t.kernel, n1.id, "k1"), rows: [makeRow(0, "n1a"), makeRow(1, "n1b")] });
      await t.kernel.vecWriteAtom({ atomId: n2.id, gen, token: await enqueueAndClaim(t.file, t.kernel, n2.id, "k2"), rows: [makeRow(0, "n2a")] });
      await t.kernel.vecWriteAtom({ atomId: n3.id, gen, token: await enqueueAndClaim(t.file, t.kernel, n3.id, "k3"), rows: [makeRow(0, "n3a")] });
      await t.kernel.vecWriteAtom({ atomId: keep.id, gen, token: await enqueueAndClaim(t.file, t.kernel, keep.id, "k4"), rows: [makeRow(0, "ka")] });

      // Item #8: lean keyset slice returns only { atomId, chunkNo, kind, vec }.
      const p1 = await t.kernel.vecReadSlice(gen, null, 2);
      expect(p1.rows.length).toBe(2);
      expect(p1.more).toBe(true);
      expect(Object.keys(p1.rows[0]!).sort()).toEqual(["atomId", "chunkNo", "kind", "vec"]);
      const p2 = await t.kernel.vecReadSlice(gen, p1.next, 2);
      const p3 = await t.kernel.vecReadSlice(gen, p2.next, 2);
      expect(p3.rows.length).toBe(1);
      expect(p3.more).toBe(false);
      expect((await t.kernel.vecReadSlice(gen, null, VEC_SQLITE_SLICE_LIMIT + 5_000)).rows.length).toBe(5);

      const idx = new VectorIndex({ gen, dim: 8, segmentRows: 16, initialState: "loading" });
      const startMeta = await t.kernel.vecMeta();
      idx.beginLoad(startMeta.seq);
      const allRows = await t.kernel.vecReadSlice(gen, null);
      const byAtom = new Map<string, { chunkIdx: number; kind: "passage" | "question"; values: Int8Array; scale: number }[]>();
      for (const r of allRows.rows) {
        const u = unpackQuantizedVec(r.vec, 8)!;
        const list = byAtom.get(r.atomId) ?? [];
        list.push({ chunkIdx: r.chunkNo, kind: r.kind, values: u.values, scale: u.scale });
        byAtom.set(r.atomId, list);
      }
      for (const [aid, entries] of byAtom) {
        expect(idx.upsertAtom(aid, gen, startMeta.seq, entries).ok).toBe(true);
      }
      idx.finishLoad();

      const seqBeforeRemove = (await t.kernel.vecMeta()).seq;
      await t.kernel.remove(folder.id);
      const afterRemove = await t.kernel.vecReadStateSince(seqBeforeRemove, 20);
      expect(afterRemove.map(s => s.seq)).toEqual([seqBeforeRemove + 1, seqBeforeRemove + 2, seqBeforeRemove + 3]);
      expect(afterRemove.every(s => s.rows === 0)).toBe(true);
      expect((await t.kernel.vecReadSlice(gen, null)).rows.map(r => r.atomId)).toEqual([keep.id]);

      const cu = await idx.catchUp({
        currentSeq: async () => (await t.kernel.vecMeta()).seq,
        floor: async () => (await t.kernel.vecMeta()).floor,
        readStateSince: (after, lim) => t.kernel.vecReadStateSince(after, lim),
        readAtomRows: async (ids, g) => {
          const rows = await t.kernel.vecReadAtomRows(ids, g);
          const mapped = new Map<string, { chunkIdx: number; kind: "passage" | "question"; values: Int8Array; scale: number }[]>();
          for (const [aid, list] of rows) {
            mapped.set(aid, list.map(r => {
              const u = unpackQuantizedVec(r.vec, 8)!;
              return { chunkIdx: r.chunkNo, kind: r.kind, values: u.values, scale: u.scale };
            }));
          }
          return mapped;
        },
      });
      expect(cu.ok).toBe(true);
      expect(idx.stats().liveSlots).toBe(1);

      expect(await t.kernel.vecPruneFloor(seqBeforeRemove + 3, 1)).toEqual({ pruned: 1, floor: seqBeforeRemove + 1 });
      expect(await t.kernel.vecPruneFloor(seqBeforeRemove + 3, 100)).toEqual({ pruned: 2, floor: seqBeforeRemove + 3 });
      // Item #5: maxSeq above live vec_seq clamps to live vec_seq (never triggers infinite reload).
      const liveSeq = (await t.kernel.vecMeta()).seq;
      expect(await t.kernel.vecPruneFloor(liveSeq + 999_999, 100)).toEqual({ pruned: 0, floor: liveSeq });
      expect((await t.kernel.vecReadStateSince(0, 20)).map(s => s.atomId)).toEqual([keep.id]);

      const exportedKeys: string[] = [];
      await t.kernel.exportSnapshot(
        meta => {
          exportedKeys.push(...Object.keys(meta));
        },
        row => {
          expect(row).not.toHaveProperty("vec");
          expect(row).not.toHaveProperty(VEC_STORE_KEYS.model);
        },
      );
      expect(exportedKeys).not.toContain("atom_vec");
      expect(exportedKeys).not.toContain("vec_state");
      expect(exportedKeys).not.toContain("vec_queue");
    } finally {
      await t.cleanup();
    }
  });

  test("Item #1: type definition search added/removed enqueues swept atoms with new token preserving max updated_at", async () => {
    const t = await openTempSqlite();
    try {
      const types = await t.kernel.create({ parent_id: null, urn: "types", doc: { name: "Types", type: "atom.folder", system: true } });
      const tDef = await t.kernel.create({
        parent_id: types.id,
        doc: { name: "memo", type: "atom.type", paths: [{ name: "text", type: "string", search: false }] },
      });
      const memo = await t.kernel.create({ parent_id: null, doc: { name: "M1", type: "memo", text: "searchable later" } });

      const { gen } = await t.kernel.vecSetModel(makeModel());
      expect((await t.kernel.vecAdvanceBackfill(500)).done).toBe(true);
      expect((await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 })).length).toBe(0);

      // Adding `search: true` triggers word sweep -> enqueues `memo` into vec_queue with a new token.
      await t.kernel.update(tDef.id, { doc: { name: "memo", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
      await t.kernel.sweep();
      const q1 = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 });
      expect(q1.map(q => q.atomId)).toEqual([memo.id]);

      const wrote = await t.kernel.vecWriteAtom({ atomId: memo.id, gen, token: q1[0]!.token, rows: [makeRow(0, "m1")] });
      expect(wrote.ok).toBe(true);

      // Removing last `search: true` path triggers sweep -> re-queues `memo` so vecWriteAtom drops old rows via ineligible.
      await t.kernel.update(tDef.id, { doc: { name: "memo", type: "atom.type", paths: [{ name: "text", type: "string", search: false }] } });
      await t.kernel.sweep();
      const q2 = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 });
      expect(q2.map(q => q.atomId)).toEqual([memo.id]);
      const seqBefore = (await t.kernel.vecMeta()).seq;
      expect(await t.kernel.vecWriteAtom({ atomId: memo.id, gen, token: q2[0]!.token, rows: [makeRow(0, "m1")] })).toEqual({ ok: false, reason: "ineligible" });
      expect((await t.kernel.vecReadAtomRows([memo.id], gen)).size).toBe(0);
      expect(await t.kernel.vecReadStateSince(seqBefore, 10)).toEqual([{ atomId: memo.id, seq: seqBefore + 1, gen, rows: 0 }]);

      // Swept atom already in queue gets a NEW token while keeping max(existing, atom's own) updated_at.
      const futureMs = Date.now() + 500_000;
      const rw = new Database(t.file);
      rw.query(`insert into vec_queue (atom_id, updated_at, token, attempts, retry_at) values (?, ?, 'old-tok', 0, 0)`).run(memo.id, futureMs);
      rw.close(true);
      await t.kernel.update(tDef.id, { doc: { name: "memo", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
      await t.kernel.sweep();
      const ro = new Database(t.file, { readonly: true });
      const rowAfter = ro.query<{ token: string; updated_at: number }, [string]>(`select token, updated_at from vec_queue where atom_id = ?`).get(memo.id);
      ro.close(true);
      expect(rowAfter?.token).not.toBe("old-tok");
      expect(rowAfter?.updated_at).toBe(futureMs);
    } finally {
      await t.cleanup();
    }
  });

  test("same-tx create+remove or kept-out never leaks into vec_queue; parseVecModelState enforces strict bounds", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      await t.kernel.vecSetModel(makeModel());
      await t.kernel.vecAdvanceBackfill(500);

      // Same-tx create + remove must leave zero vec_queue rows.
      let goneId = "";
      await t.kernel.transaction(async tx => {
        const created = await tx.create({ parent_id: null, doc: { name: "Ephemeral", type: "note", text: "bye" } });
        goneId = created.id;
        await tx.remove(created.id);
      });
      const ro = new Database(t.file, { readonly: true });
      try {
        expect(ro.query<{ n: number }, [string]>(`select count(*) as n from vec_queue where atom_id = ?`).get(goneId)?.n).toBe(0);
      } finally {
        ro.close(true);
      }

      // Same-tx create under folder + flip folder to kept-out must leave zero vec_queue rows.
      let keptOutNoteId = "";
      const rw = new Database(t.file);
      try {
        rw.query(`insert or replace into store (name, value) values ('name_index', '["secret-box"]')`).run();
      } finally {
        rw.close(true);
      }
      await t.kernel.transaction(async tx => {
        const folder = await tx.create({ parent_id: null, doc: { name: "Box", type: "atom.folder" } });
        const n = await tx.create({ parent_id: folder.id, doc: { name: "Inside", type: "note", text: "secret" } });
        keptOutNoteId = n.id;
        await tx.update(folder.id, { urn: "secret-box" });
      });
      const ro2 = new Database(t.file, { readonly: true });
      try {
        expect(ro2.query<{ n: number }, [string]>(`select count(*) as n from vec_queue where atom_id = ?`).get(keptOutNoteId)?.n).toBe(0);
      } finally {
        ro2.close(true);
      }

      // Strict bounds in parseVecModelState.
      const base = makeModel();
      expect(parseVecModelState(JSON.stringify({ ...base, model_id: "x".repeat(257) }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, prefix_id: "x".repeat(257) }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, digest: "x".repeat(257) }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_high: 0.4, sure_mid: 0.6 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_high: 1.5 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_mid: -1.5 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, probe_vec: [1e39, 0, 0, 0, 0, 0, 0, 0] }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_margin_floor: 0.35 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_margin_floor: 0.35, sure_margin_gap: null }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_margin_floor: 1.5, sure_margin_gap: 0.15 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_margin_floor: 0.35, sure_margin_gap: -0.01 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, sure_margin_floor: 0.35, sure_margin_gap: 2.5 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify(base))).not.toBeNull();
      expect(parseVecModelState(JSON.stringify(base))?.sure_margin_floor).toBeUndefined();
      expect(parseVecModelState(serializeVecModelState({ ...base, sure_margin_floor: 0.35, sure_margin_gap: 0.15 }))).toMatchObject({
        sure_margin_floor: 0.35,
        sure_margin_gap: 0.15,
      });
      expect(parseVecModelState(serializeVecModelState({ ...base, sure_margin_floor: null, sure_margin_gap: null }))).toMatchObject({
        sure_margin_floor: null,
        sure_margin_gap: null,
      });
      expect(parseVecModelState(JSON.stringify({ ...base, door_mid: 0.55 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, door_mid: 0.55, door_spread: null }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, door_mid: 1.5, door_spread: 0.05 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, door_mid: 0.55, door_spread: -0.01 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify({ ...base, door_mid: 0.55, door_spread: 1.5 }))).toBeNull();
      expect(parseVecModelState(JSON.stringify(base))?.door_mid).toBeUndefined();
      expect(parseVecModelState(serializeVecModelState({ ...base, door_mid: 0.55, door_spread: 0.064 }))).toMatchObject({
        door_mid: 0.55,
        door_spread: 0.064,
      });
      expect(parseVecModelState(serializeVecModelState({ ...base, door_mid: null, door_spread: null }))).toMatchObject({
        door_mid: null,
        door_spread: null,
      });

      // Searchable -> non-searchable type change on an atom WITH existing vectors must still enqueue so vecWriteAtom cleans it up.
      const typesRow = (await t.kernel.byUrn("types"))!;
      await t.kernel.create({
        parent_id: typesRow.id,
        doc: { name: "plain", type: "atom.type", paths: [{ name: "text", type: "string", search: false }] },
      });
      const { gen } = await t.kernel.vecMeta();
      const switched = await t.kernel.create({ parent_id: null, doc: { name: "SwitchMe", type: "note", text: "had vectors" } });
      const [claim1] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 });
      expect(claim1?.atomId).toBe(switched.id);
      expect((await t.kernel.vecWriteAtom({ atomId: switched.id, gen, token: claim1!.token, rows: [makeRow(0, "sw1")] })).ok).toBe(true);
      await t.kernel.update(switched.id, { doc: { name: "SwitchMe", type: "plain", text: "now non-searchable" } });
      const [claim2] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 120_000, quietMs: 0 });
      expect(claim2?.atomId).toBe(switched.id);
      expect(await t.kernel.vecWriteAtom({ atomId: switched.id, gen, token: claim2!.token, rows: [makeRow(0, "sw2")] })).toEqual({ ok: false, reason: "ineligible" });
      expect((await t.kernel.vecReadAtomRows([switched.id], gen)).size).toBe(0);

      // vecQueueCounts distinguishes unindexed queued atoms from already-indexed current-gen re-enqueues.
      const indexed = await t.kernel.create({ parent_id: null, doc: { name: "Indexed", type: "note", text: "already in vec_state" } });
      const fresh = await t.kernel.create({ parent_id: null, doc: { name: "Fresh", type: "note", text: "not yet indexed" } });
      expect(await t.kernel.vecQueueCounts(Date.now())).toEqual({ pending: 2, parked: 0, unindexed: 2 });
      const claims = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 180_000, quietMs: 0, limit: 10 });
      const indexedClaim = claims.find(c => c.atomId === indexed.id)!;
      expect((await t.kernel.vecWriteAtom({ atomId: indexed.id, gen, token: indexedClaim.token, rows: [makeRow(0, "idx1")] })).ok).toBe(true);
      expect(await t.kernel.vecQueueCounts(Date.now())).toEqual({ pending: 1, parked: 0, unindexed: 1 });
      // Re-enqueue the already-indexed atom (as a mid-fill edit or sweep does): pending rises to 2, unindexed stays 1.
      await t.kernel.update(indexed.id, { doc: { name: "Indexed", type: "note", text: "edited mid-fill" } });
      expect(await t.kernel.vecQueueCounts(Date.now())).toEqual({ pending: 2, parked: 0, unindexed: 1 });
      expect(fresh.id.length).toBeGreaterThan(0);
    } finally {
      await t.cleanup();
    }
  });

  test("SM13: a running store upgrades its door calibration once via vecPatchDoorCalibration CAS and runs multi-page recheck: backfill", async () => {
    const t = await openTempSqlite();
    try {
      await registerNoteType(t.kernel);
      const n1 = await t.kernel.create({ parent_id: null, doc: { name: "One", type: "note", text: "one" } });
      const n2 = await t.kernel.create({ parent_id: null, doc: { name: "Two", type: "note", text: "two" } });
      const { gen } = await t.kernel.vecSetModel(makeModel());
      while (!(await t.kernel.vecAdvanceBackfill(500)).done) {}
      const claims = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 10 });
      for (const c of claims) {
        const w = await t.kernel.vecWriteAtom({ atomId: c.atomId, gen, token: c.token, rows: [makeRow(0, c.atomId)] });
        expect(w.ok).toBe(true);
      }

      // Fresh save before recheck must not be clobbered.
      await t.kernel.update(n2.id, { doc: { name: "Two", type: "note", text: "two-fresh" } });
      const [freshQ] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 120_000, quietMs: 0, limit: 1 });
      expect(freshQ?.atomId).toBe(n2.id);

      // Mismatched expectedGen returns false.
      expect(await t.kernel.vecPatchDoorCalibration(gen + 1, 0.7, 0.05)).toBe(false);
      // First patch succeeds without changing vec_gen and starts `recheck:`.
      expect(await t.kernel.vecPatchDoorCalibration(gen, 0.72, 0.04)).toBe(true);
      const afterPatch = await t.kernel.vecMeta();
      expect(afterPatch.gen).toBe(gen);
      expect(afterPatch.model?.door_mid).toBe(0.72);
      expect(afterPatch.model?.door_spread).toBe(0.04);
      expect(afterPatch.fillAfter).toBe("recheck:");
      const dbFirst = new Database(t.file, { readonly: true });
      const firstFresh = dbFirst.query<{ token: string }, [string]>(`select token from vec_queue where atom_id = ?`).get(n2.id);
      dbFirst.close(true);
      expect(firstFresh?.token).toBe(freshQ!.token);

      // Second patch (single-winner CAS) returns false once door_mid is set (even if set to null).
      expect(await t.kernel.vecPatchDoorCalibration(gen, 0.8, 0.06)).toBe(false);
      const { gen: genNull } = await t.kernel.vecSetModel({ ...makeModel(), door_mid: null, door_spread: null });
      expect(await t.kernel.vecPatchDoorCalibration(genNull, 0.7, 0.05)).toBe(false);

      // Uncalibrated model accepts null/null + recheck:, refuses non-null door values.
      const { gen: genUncal } = await t.kernel.vecSetModel({ ...makeModel(), calibrated: false, sure_high: null, sure_mid: null });
      expect(await t.kernel.vecPatchDoorCalibration(genUncal, 0.7, 0.05)).toBe(false);
      expect(await t.kernel.vecPatchDoorCalibration(genUncal, null, null)).toBe(true);
      expect((await t.kernel.vecMeta()).model?.door_mid).toBeNull();
      expect((await t.kernel.vecMeta()).fillAfter).toBe("recheck:");

      // Advance to a fresh gen for multi-page recheck test (limit = 1 forces recheck: prefix to persist across pages).
      const { gen: genRecheck } = await t.kernel.vecSetModel(makeModel());
      while (!(await t.kernel.vecAdvanceBackfill(500)).done) {}
      const rcClaims = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 180_000, quietMs: 0, limit: 10 });
      for (const c of rcClaims) {
        await t.kernel.vecWriteAtom({ atomId: c.atomId, gen: genRecheck, token: c.token, rows: [makeRow(0, c.atomId)] });
      }
      await t.kernel.update(n2.id, { doc: { name: "Two", type: "note", text: "two-keep-token" } });
      const [keepQ] = await t.kernel.vecClaimQueue({ nowMs: Date.now() + 240_000, quietMs: 0, limit: 1 });
      expect(await t.kernel.vecPatchDoorCalibration(genRecheck, null, null)).toBe(true);
      expect((await t.kernel.vecMeta()).model?.door_mid).toBeNull();
      expect((await t.kernel.vecMeta()).fillAfter).toBe("recheck:");

      let pages = 0;
      let sawRecheckCursor = false;
      let totalEnqueued = 0;
      while (true) {
        const bf = await t.kernel.vecAdvanceBackfill(1);
        pages++;
        totalEnqueued += bf.enqueued;
        if (!bf.done && bf.cursor?.startsWith("recheck:")) sawRecheckCursor = true;
        if (bf.done) break;
      }
      expect(pages).toBeGreaterThanOrEqual(2);
      expect(sawRecheckCursor).toBe(true);
      expect(totalEnqueued).toBeGreaterThanOrEqual(1); // n1 re-enqueued even though already indexed
      expect((await t.kernel.vecMeta()).fillAfter).toBeNull();

      // Fresh save's queue token was preserved by ON CONFLICT DO NOTHING.
      const db = new Database(t.file, { readonly: true });
      const kept = db.query<{ token: string }, [string]>(`select token from vec_queue where atom_id = ?`).get(keepQ!.atomId);
      db.close(true);
      expect(kept?.token).toBe(keepQ!.token);
      expect(n1.id.length).toBeGreaterThan(0);
    } finally {
      await t.cleanup();
    }
  });
});

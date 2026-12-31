// SM6, SM7, SM10, SM12, DI14: tests for segmented RAM `VectorIndex`, native vs TypeScript parity,
// deterministic cross-replica tie-breaking, cooperative yield + mutation gate, monotonic per-atom
// `seq` guard, `vec_state` catch-up & `vec_floor` reload, compaction, non-whole refusal, and OOM.

import { describe, expect, test } from "bun:test";
import { createVecScanner, vecScanTs } from "../vec-scan";
import {
  VectorIndex,
  type VecStateChange,
  type VectorEntryInput,
} from "./index";

function makeEntry(dim: number, seed: number, chunkIdx = 0, kind: "passage" | "question" = "passage"): VectorEntryInput {
  let s = seed >>> 0;
  const values = new Int8Array(dim);
  for (let i = 0; i < dim; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    values[i] = ((s >>> 24) % 255) - 127;
  }
  return { chunkIdx, kind, values, scale: 1 / 127 };
}

function makeQuery(dim: number, seed: number): { values: Int8Array; scale: number } {
  const e = makeEntry(dim, seed);
  return { values: e.values, scale: e.scale };
}

describe("VectorIndex (e2: SM6, SM7, SM10, SM12, DI14)", () => {
  test("0 rows allocates 0 segments; rejects foreign gen or dim", () => {
    const idx = new VectorIndex({ gen: 3, dim: 8, segmentRows: 16 });
    expect(idx.stats().segments).toBe(0);
    expect(idx.stats().byteSize).toBe(0);

    expect(idx.upsertAtom("a1", 2, 1, [makeEntry(8, 1)])).toEqual({ ok: false, reason: "gen_mismatch" });
    expect(idx.upsertAtom("a1", 3, 1, [makeEntry(4, 1)])).toEqual({ ok: false, reason: "dim_mismatch" });
    expect(idx.stats().segments).toBe(0);
    expect(idx.stats().liveSlots).toBe(0);
  });

  test("native bun:ffi scanner and pure TypeScript fallback return identical hits and scores", () => {
    const scanner = createVecScanner();
    try {
      const dim = 64;
      const idxNative = new VectorIndex({ gen: 1, dim, segmentRows: 16, scan: scanner.scan });
      const idxTs = new VectorIndex({ gen: 1, dim, segmentRows: 16, scan: vecScanTs });

      for (let i = 0; i < 60; i++) {
        const atomId = `atom-${String(i).padStart(3, "0")}`;
        const entries = [makeEntry(dim, i * 17 + 3, 0), makeEntry(dim, i * 17 + 9, 1, i % 3 === 0 ? "question" : "passage")];
        idxNative.upsertAtom(atomId, 1, i + 1, entries);
        idxTs.upsertAtom(atomId, 1, i + 1, entries);
      }

      const q = makeQuery(dim, 777);
      const rN = idxNative.search(q.values, q.scale, 10);
      const rT = idxTs.search(q.values, q.scale, 10);
      expect(rN.ok).toBe(true);
      expect(rT.ok).toBe(true);
      if (rN.ok && rT.ok) {
        expect(rN.hits).toEqual(rT.hits);
      }

      // Narrow road allow-set parity + tombstone removal parity.
      idxNative.removeAtom("atom-005", 100);
      idxTs.removeAtom("atom-005", 100);
      const allow = new Set(["atom-005", "atom-010", "atom-020", "atom-045"]);
      const aN = idxNative.search(q.values, q.scale, 10, allow);
      const aT = idxTs.search(q.values, q.scale, 10, allow);
      expect(aN.ok && aT.ok).toBe(true);
      if (aN.ok && aT.ok) {
        expect(aN.hits).toEqual(aT.hits);
        expect(aN.hits.some(h => h.atomId === "atom-005")).toBe(false);
        expect(aN.hits.every(h => allow.has(h.atomId))).toBe(true);
      }
    } finally {
      scanner.close();
    }
  });

  test("final tie-break order is deterministic across insertion order: score DESC, atomId ASC, chunkIdx ASC", () => {
    const dim = 4;
    const sameVec = new Int8Array([10, 0, 0, 0]);
    const idxA = new VectorIndex({ gen: 1, dim, segmentRows: 2 });
    const idxB = new VectorIndex({ gen: 1, dim, segmentRows: 2 });

    idxA.upsertAtom("zeta", 1, 1, [{ chunkIdx: 1, kind: "passage", values: sameVec, scale: 1 }, { chunkIdx: 0, kind: "passage", values: sameVec, scale: 1 }]);
    idxA.upsertAtom("alpha", 1, 2, [{ chunkIdx: 0, kind: "passage", values: sameVec, scale: 1 }]);

    idxB.upsertAtom("alpha", 1, 1, [{ chunkIdx: 0, kind: "passage", values: sameVec, scale: 1 }]);
    idxB.upsertAtom("zeta", 1, 2, [{ chunkIdx: 0, kind: "passage", values: sameVec, scale: 1 }, { chunkIdx: 1, kind: "passage", values: sameVec, scale: 1 }]);

    const q = new Int8Array([10, 0, 0, 0]);
    const rA = idxA.search(q, 1, 3);
    const rB = idxB.search(q, 1, 3);
    expect(rA.ok && rB.ok).toBe(true);
    if (rA.ok && rB.ok) {
      expect(rA.hits.map(h => `${h.atomId}:${h.chunkIdx}`)).toEqual(["alpha:0", "zeta:0", "zeta:1"]);
      expect(rB.hits.map(h => `${h.atomId}:${h.chunkIdx}`)).toEqual(["alpha:0", "zeta:0", "zeta:1"]);
    }
  });

  test("monotonic per-atom seq ignores stale upserts/removals and keeps seq after removal", () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    expect(idx.upsertAtom("a1", 1, 10, [makeEntry(4, 1)])).toEqual({ ok: true, applied: true });
    expect(idx.upsertAtom("a1", 1, 10, [makeEntry(4, 2)])).toEqual({ ok: true, applied: false });
    expect(idx.upsertAtom("a1", 1, 9, [makeEntry(4, 3)])).toEqual({ ok: true, applied: false });

    expect(idx.removeAtom("a1", 9)).toBe(false);
    expect(idx.removeAtom("a1", 11)).toBe(true);
    expect(idx.stats().liveSlots).toBe(0);
    // Atom ID slot is freed while seq stays guarded against stale resurrection.
    expect(idx.stats().internedAtoms).toBe(0);
    expect(idx.upsertAtom("a1", 1, 11, [makeEntry(4, 4)])).toEqual({ ok: true, applied: false });
    expect(idx.upsertAtom("a1", 1, 12, [makeEntry(4, 5)])).toEqual({ ok: true, applied: true });
    expect(idx.stats().liveSlots).toBe(1);
    expect(idx.stats().internedAtoms).toBe(1);
  });

  test("non-whole index (loading, behind, oom, off) never answers partial results", () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 4 });
    idx.upsertAtom("a1", 1, 1, [makeEntry(4, 1)]);
    const q = makeQuery(4, 1);

    for (const s of ["loading", "behind", "oom", "off"] as const) {
      idx.setState(s);
      expect(idx.search(q.values, q.scale, 5)).toEqual({ ok: false, state: s });
    }
    idx.setState("ready");
    expect(idx.search(q.values, q.scale, 5).ok).toBe(true);
  });

  test("searchAsync yields between segments and holds mutations behind the gate until scan completes", async () => {
    const events: string[] = [];
    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(r => (releaseYield = r));
    let yieldedOnce = false;

    const idx = new VectorIndex({
      gen: 1,
      dim: 4,
      segmentRows: 2,
      yieldEverySegments: 1,
      yieldFn: async () => {
        if (!yieldedOnce) {
          yieldedOnce = true;
          events.push("scan-yield");
          await yieldGate;
        }
      },
    });
    for (let i = 0; i < 6; i++) idx.upsertAtom(`a${i}`, 1, i + 1, [makeEntry(4, i + 1)]);

    const q = makeQuery(4, 1);
    const scanPromise = idx.searchAsync(q.values, q.scale, 3).then(r => {
      events.push("scan-done");
      return r;
    });

    // Mutation waits on the gate while scan is yielded between segments.
    const mutPromise = idx.waitForMutationGate().then(() => {
      events.push("mut-enter");
      idx.removeAtom("a0", 99);
    });

    await Promise.resolve();
    expect(events).toEqual(["scan-yield"]);
    // Direct mutation without waiting throws while async scan is active.
    expect(() => idx.removeAtom("a1", 100)).toThrow(/async scan/);

    releaseYield();
    const [scanRes] = await Promise.all([scanPromise, mutPromise]);
    expect(scanRes.ok).toBe(true);
    if (scanRes.ok) expect(scanRes.yieldedCount).toBeGreaterThan(0);
    expect(events).toEqual(["scan-yield", "scan-done", "mut-enter"]);
    expect(idx.stats().liveSlots).toBe(5);
  });

  test("compacts one segment at a time when dead > 1,000 and > 20%, and drops empty segments", () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2_000 });
    for (let i = 0; i < 1_500; i++) idx.upsertAtom(`a${i}`, 1, i + 1, [makeEntry(4, i + 1)]);
    expect(idx.stats().segments).toBe(1);
    expect(idx.compactOneSegment()).toBe(false);

    for (let i = 0; i < 1_100; i++) idx.removeAtom(`a${i}`, 2_000 + i);
    expect(idx.stats().deadSlots).toBe(1_100);
    expect(idx.compactOneSegment()).toBe(true);
    expect(idx.stats().deadSlots).toBe(0);
    expect(idx.stats().liveSlots).toBe(400);

    // Removing the rest lets compactOneSegment drop the empty segment outright.
    for (let i = 1_100; i < 1_500; i++) idx.removeAtom(`a${i}`, 4_000 + i);
    expect(idx.compactOneSegment()).toBe(true);
    expect(idx.stats().segments).toBe(0);
    // Removed atoms' last seq stay retained until pruned past floor (accounted in byteSize).
    expect(idx.stats().liveSlots).toBe(0);
    expect(idx.stats().internedAtoms).toBe(0);
    expect(idx.stats().byteSize).toBeGreaterThan(0);
    idx.clear();
    expect(idx.stats().byteSize).toBe(0);
  });

  test("catchUp handles incremental updates, deletions, and vec_floor reload trigger", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    const rows = new Map<string, readonly VectorEntryInput[]>([
      ["a1", [makeEntry(4, 1)]],
      ["a2", [makeEntry(4, 2)]],
    ]);
    let changes: VecStateChange[] = [
      { atomId: "a1", seq: 1, gen: 1, rows: 1 },
      { atomId: "a2", seq: 2, gen: 1, rows: 1 },
    ];
    let curSeq = 2;
    let curFloor = 0;
    const source = {
      currentSeq: () => curSeq,
      floor: () => curFloor,
      readStateSince: (after: number, limit: number) => changes.filter(c => c.seq > after).slice(0, limit),
      readAtomRows: (ids: readonly string[]) => {
        const m = new Map<string, readonly VectorEntryInput[]>();
        for (const id of ids) m.set(id, rows.get(id) ?? []);
        return m;
      },
    };

    const r1 = await idx.catchUp(source);
    expect(r1).toEqual({ ok: true, applied: 2, lastSeq: 2, hasMore: false });
    expect(idx.stats().liveSlots).toBe(2);

    changes = [{ atomId: "a1", seq: 3, gen: 1, rows: 0 }];
    curSeq = 3;
    const r2 = await idx.catchUp(source);
    expect(r2).toEqual({ ok: true, applied: 1, lastSeq: 3, hasMore: false });
    expect(idx.stats().liveSlots).toBe(1);

    // Behind vec_floor triggers reload_required and moves state to "behind".
    curFloor = 10;
    const r3 = await idx.catchUp(source);
    expect(r3).toEqual({ ok: false, reason: "reload_required", lastSeq: 3, floor: 10 });
    expect(idx.state).toBe("behind");
    expect(idx.search(makeQuery(4, 1).values, 1, 5)).toEqual({ ok: false, state: "behind" });
  });

  test("maxBytes OOM latches state cleanly without crash; clear() frees everything (SM12)", () => {
    const idx = new VectorIndex({ gen: 1, dim: 16, segmentRows: 16, maxBytes: 500 });
    const res = idx.upsertAtom("a1", 1, 1, [makeEntry(16, 1)]);
    expect(res).toEqual({ ok: false, reason: "oom" });
    expect(idx.state).toBe("oom");
    expect(idx.search(makeQuery(16, 1).values, 1, 5)).toEqual({ ok: false, state: "oom" });

    idx.clear();
    expect(idx.state).toBe("off");
    expect(idx.stats().segments).toBe(0);
    expect(idx.stats().byteSize).toBe(0);
  });
});

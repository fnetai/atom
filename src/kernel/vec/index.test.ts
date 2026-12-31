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
    const scanPromise = idx.searchAsync(q.values, q.scale, 6).then(r => {
      events.push("scan-done");
      return r;
    });

    // Mutation waits on the gate via runMutation while scan is yielded between segments.
    const mutPromise = idx.runMutation(() => {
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
    if (scanRes.ok) {
      expect(scanRes.yieldedCount).toBeGreaterThan(0);
      // Scan saw all 6 live slots before mutation entered (even though finally wakes mut before .then).
      expect(scanRes.hits.some(h => h.atomId === "a0")).toBe(true);
    }
    expect(events[0]).toBe("scan-yield");
    expect(events).toContain("scan-done");
    expect(events).toContain("mut-enter");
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

  test("single-segment > k exact-score ties are deterministic across reversed insertion orders", () => {
    const dim = 4;
    const tied = new Int8Array([10, 0, 0, 0]);
    const higher = new Int8Array([20, 0, 0, 0]);
    const q = new Int8Array([10, 0, 0, 0]);

    // Case 1: 4 tied rows in a single segment with k = 2, reversed order.
    const idxA = new VectorIndex({ gen: 1, dim, segmentRows: 16 });
    const idxB = new VectorIndex({ gen: 1, dim, segmentRows: 16 });
    for (const [i, id] of ["delta", "gamma", "beta", "alpha"].entries()) {
      idxA.upsertAtom(id, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: tied, scale: 1 }]);
    }
    for (const [i, id] of ["alpha", "beta", "gamma", "delta"].entries()) {
      idxB.upsertAtom(id, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: tied, scale: 1 }]);
    }
    // Add one strictly higher row at the end to verify evicted lower-slot ties are still swept.
    idxA.upsertAtom("top", 1, 10, [{ chunkIdx: 0, kind: "passage", values: higher, scale: 1 }]);
    idxB.upsertAtom("top", 1, 10, [{ chunkIdx: 0, kind: "passage", values: higher, scale: 1 }]);

    const rA = idxA.search(q, 1, 3);
    const rB = idxB.search(q, 1, 3);
    expect(rA.ok && rB.ok).toBe(true);
    if (rA.ok && rB.ok) {
      expect(rA.hits.map(h => h.atomId)).toEqual(["top", "alpha", "beta"]);
      expect(rB.hits.map(h => h.atomId)).toEqual(["top", "alpha", "beta"]);
    }

    // Case 2: exact tie with higher score inserted before vs after ties and with allow filter.
    const allow = new Set(["delta", "gamma", "alpha"]);
    const fA = idxA.search(q, 1, 2, allow);
    const fB = idxB.search(q, 1, 2, allow);
    expect(fA.ok && fB.ok).toBe(true);
    if (fA.ok && fB.ok) {
      expect(fA.hits.map(h => h.atomId)).toEqual(["alpha", "delta"]);
      expect(fB.hits.map(h => h.atomId)).toEqual(["alpha", "delta"]);
    }
  });

  test("searchAsync aborts cleanly if clear() or setState() (or clear+ready) runs while yielded", async () => {
    const q = makeQuery(4, 1);

    for (const action of ["behind", "loading", "oom", "off", "clear", "clear-and-ready"] as const) {
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let didYield = false;
      const idx = new VectorIndex({
        gen: 1,
        dim: 4,
        segmentRows: 2,
        yieldEverySegments: 1,
        yieldFn: async () => {
          if (!didYield) {
            didYield = true;
            await gate;
          }
        },
      });
      for (let i = 0; i < 6; i++) idx.upsertAtom(`a${i}`, 1, i + 1, [makeEntry(4, i + 1)]);

      const scanP = idx.searchAsync(q.values, q.scale, 3);
      await Promise.resolve();
      if (action === "clear") {
        idx.clear();
      } else if (action === "clear-and-ready") {
        idx.clear();
        idx.setState("ready");
      } else {
        idx.setState(action);
      }
      release();
      const res = await scanP;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        if (action === "clear") expect(res.state).toBe("off");
        else if (action === "clear-and-ready") expect(res.state).toBe("loading");
        else expect(res.state).toBe(action);
      }
    }
  });

  test("overlapping searchAsync calls cannot starve runMutation and never trigger wakeup race", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => (releaseFirst = r));
    let yieldIdx = 0;
    const idx = new VectorIndex({
      gen: 1,
      dim: 4,
      segmentRows: 2,
      yieldEverySegments: 1,
      yieldFn: async () => {
        if (yieldIdx++ === 0) {
          events.push("scan1-yield");
          await firstGate;
        }
      },
    });
    for (let i = 0; i < 6; i++) idx.upsertAtom(`a${i}`, 1, i + 1, [makeEntry(4, i + 1)]);
    const q = makeQuery(4, 1);

    const scan1 = idx.searchAsync(q.values, q.scale, 3).then(r => {
      events.push("scan1-done");
      return r;
    });
    await Promise.resolve();

    // Queue a mutation while scan1 is yielded, then queue scan2 right behind it.
    const mut = idx.runMutation(() => {
      events.push("mut-run");
      idx.removeAtom("a0", 50);
    });
    const scan2 = idx.searchAsync(q.values, q.scale, 3).then(r => {
      events.push("scan2-done");
      return r;
    });

    releaseFirst();
    const [r1, , r2] = await Promise.all([scan1, mut, scan2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // `finally` hands the gate straight to `mut` before `scan1`'s outer `.then()` runs;
    // causal order scan1 < mut < scan2 is proven by `r1` seeing `a0`, `r2` missing `a0`,
    // and `mut-run` executing strictly before `scan2-done`.
    expect(events[0]).toBe("scan1-yield");
    expect(events.indexOf("mut-run")).toBeGreaterThan(0);
    expect(events.indexOf("mut-run")).toBeLessThan(events.indexOf("scan2-done"));
    if (r1.ok && r2.ok) {
      expect(r1.hits.some(h => h.atomId === "a0")).toBe(true);
      expect(r2.hits.some(h => h.atomId === "a0")).toBe(false);
    }
  });

  test("catchUp sorts by seq, stops before failed/missing rows, and respects clear() during readAtomRows", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    idx.upsertAtom("keep", 1, 1, [makeEntry(4, 1)]);

    // 1. dim_mismatch mid-batch must NOT advance lastSeq past the failing row (even if out of order).
    const rDim = await idx.catchUp({
      currentSeq: () => 5,
      floor: () => 0,
      readStateSince: () => [
        { atomId: "later", seq: 5, gen: 1, rows: 1 },
        { atomId: "bad", seq: 3, gen: 1, rows: 1 },
        { atomId: "good", seq: 2, gen: 1, rows: 1 },
      ],
      readAtomRows: () =>
        new Map<string, readonly VectorEntryInput[]>([
          ["good", [makeEntry(4, 2)]],
          ["bad", [makeEntry(2, 3)]],
          ["later", [makeEntry(4, 5)]],
        ]),
    });
    expect(rDim).toEqual({ ok: false, reason: "dim_mismatch", lastSeq: 2, floor: 0 });
    expect(idx.lastSeq).toBe(2);

    // 2. Partial readAtomRows omitting an atom returns missing_rows without deleting or advancing lastSeq.
    const rMiss = await idx.catchUp({
      currentSeq: () => 4,
      floor: () => 0,
      readStateSince: () => [{ atomId: "keep", seq: 4, gen: 1, rows: 1 }],
      readAtomRows: () => new Map<string, readonly VectorEntryInput[]>(),
    });
    expect(rMiss).toEqual({ ok: false, reason: "missing_rows", lastSeq: 2, floor: 0 });
    expect(idx.stats().liveSlots).toBe(2);
    expect(idx.lastSeq).toBe(2);

    // 3. readStateSince returning fewer rows than currentSeq reports hasMore: true; [] keeps "behind".
    idx.setState("behind");
    const rShort = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a3", seq: 3, gen: 1, rows: 1 }],
      readAtomRows: () => new Map([["a3", [makeEntry(4, 3)]]]),
    });
    expect(rShort).toEqual({ ok: true, applied: 1, lastSeq: 3, hasMore: true });
    expect(idx.state).toBe("behind");

    const rEmpty = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(rEmpty).toEqual({ ok: true, applied: 0, lastSeq: 3, hasMore: false });
    expect(idx.state).toBe("behind");

    // 4. clear() during readAtomRows returns off without restoring lastSeq.
    const rClear = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a4", seq: 4, gen: 1, rows: 1 }],
      readAtomRows: async () => {
        idx.clear();
        return new Map([["a4", [makeEntry(4, 4)]]]);
      },
    });
    expect(rClear).toEqual({ ok: false, reason: "off", lastSeq: 0, floor: 0 });
    expect(idx.state).toBe("off");
    expect(idx.lastSeq).toBe(0);
  });

  test("catchUp returns oom cleanly without advancing lastSeq past the failing row", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 16, segmentRows: 16, maxBytes: 500 });
    const rOom = await idx.catchUp({
      currentSeq: () => 2,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a1", seq: 1, gen: 1, rows: 1 }],
      readAtomRows: () => new Map([["a1", [makeEntry(16, 1)]]]),
    });
    expect(rOom).toEqual({ ok: false, reason: "oom", lastSeq: 0, floor: 0 });
    expect(idx.state).toBe("oom");
    expect(idx.lastSeq).toBe(0);
    // removeAtom also refuses while latched in oom.
    expect(idx.removeAtom("a2", 2)).toBe(false);
  });

  test("compactOneSegment shifts SlotRef.segIdx when dropping segment 0 and skips cleanly under tight maxBytes", () => {
    // Drop segment 0 while segment 1 remains live.
    const idxDrop = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2 });
    idxDrop.upsertAtom("s0-a", 1, 1, [makeEntry(4, 1)]);
    idxDrop.upsertAtom("s0-b", 1, 2, [makeEntry(4, 2)]);
    idxDrop.upsertAtom("s1-a", 1, 3, [makeEntry(4, 3)]);
    expect(idxDrop.stats().segments).toBe(2);

    idxDrop.removeAtom("s0-a", 4);
    idxDrop.removeAtom("s0-b", 5);
    expect(idxDrop.compactOneSegment()).toBe(true);
    expect(idxDrop.stats().segments).toBe(1);
    expect(idxDrop.stats().liveSlots).toBe(1);

    // Updating/removing s1-a after segIdx shifted from 1 -> 0 must still hit the exact slot.
    idxDrop.removeAtom("s1-a", 6);
    expect(idxDrop.stats().liveSlots).toBe(0);
    expect(idxDrop.stats().deadSlots).toBe(1);
    expect(idxDrop.compactOneSegment()).toBe(true);
    expect(idxDrop.stats().segments).toBe(0);

    // Optional compaction under tight maxBytes returns false without latching oom.
    const probe = new VectorIndex({ gen: 1, dim: 1024, segmentRows: 2_000 });
    for (let i = 0; i < 1_500; i++) {
      probe.upsertAtom(`a${i}`, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: new Int8Array(1024), scale: 1 }]);
    }
    const peakUpsert = probe.stats().byteSize;
    for (let i = 0; i < 1_100; i++) probe.removeAtom(`a${i}`, 2_000 + i);
    const tightMax = Math.max(peakUpsert, probe.stats().byteSize) + 500_000;

    const idxTight = new VectorIndex({ gen: 1, dim: 1024, segmentRows: 2_000, maxBytes: tightMax });
    for (let i = 0; i < 1_500; i++) {
      const r = idxTight.upsertAtom(`a${i}`, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: new Int8Array(1024), scale: 1 }]);
      expect(r.ok).toBe(true);
    }
    for (let i = 0; i < 1_100; i++) idxTight.removeAtom(`a${i}`, 2_000 + i);
    expect(idxTight.compactOneSegment()).toBe(false);
    expect(idxTight.state).toBe("ready");
    expect(idxTight.search(new Int8Array(1024), 1, 5).ok).toBe(true);
  });

  test("validates constructor options, chunkIdx bounds, metadata maxBytes pre-check, #freeAtomNums reuse, and floor pruning", async () => {
    expect(() => new VectorIndex({ gen: 1, dim: 4, segmentRows: 0 })).toThrow();
    expect(() => new VectorIndex({ gen: 1, dim: 4, segmentRows: 1.5 })).toThrow();
    expect(() => new VectorIndex({ gen: 1, dim: 4, segmentRows: Number.NaN })).toThrow();
    expect(() => new VectorIndex({ gen: 1, dim: 4, yieldEverySegments: 0 })).toThrow();
    expect(() => new VectorIndex({ gen: 1, dim: 4, yieldEverySegments: 2.5 })).toThrow();

    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    expect(idx.upsertAtom("bad-chunk", 1, 1, [makeEntry(4, 1, -1)])).toEqual({ ok: false, reason: "invalid_entry" });
    expect(idx.upsertAtom("bad-chunk", 1, 1, [makeEntry(4, 1, 65_536)])).toEqual({ ok: false, reason: "invalid_entry" });
    expect(idx.stats().liveSlots).toBe(0);

    // #freeAtomNums reuse keeps interned/table byteSize stable across add/remove cycles.
    idx.upsertAtom("reuse-1", 1, 1, [makeEntry(4, 1)]);
    const bytesFirst = idx.stats().byteSize;
    idx.removeAtom("reuse-1", 2);
    const bytesAfterRemove = idx.stats().byteSize;
    idx.upsertAtom("reuse-2", 1, 3, [makeEntry(4, 2)]);
    idx.removeAtom("reuse-2", 4);
    expect(idx.stats().internedAtoms).toBe(0);

    // Pruning past floor drops removed atoms' seq entries and reduces byteSize.
    await idx.catchUp({
      currentSeq: () => 4,
      floor: () => 4,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(idx.stats().byteSize).toBeLessThan(bytesAfterRemove);
    expect(idx.stats().byteSize).toBeLessThan(bytesFirst);

    // Metadata pre-check prevents overshoot when maxBytes cannot fit new intern/seq entries.
    const tiny = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2, maxBytes: 79 });
    expect(tiny.upsertAtom("a1", 1, 1, [makeEntry(4, 1)])).toEqual({ ok: false, reason: "oom" });
    expect(tiny.state).toBe("oom");
    expect(tiny.stats().byteSize).toBe(0);
    expect(tiny.stats().internedAtoms).toBe(0);
    expect(tiny.lastSeq).toBe(0);
  });
});

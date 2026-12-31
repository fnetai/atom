// SM6, SM7, SM10, SM12, DI14: tests for segmented RAM `VectorIndex`, native vs TypeScript parity,
// deterministic cross-replica tie-breaking, cooperative yield + mutation gate, monotonic per-atom
// `seq` guard, `vec_state` catch-up & `vec_floor` reload, compaction, non-whole refusal, and OOM.

import { describe, expect, test } from "bun:test";
import { createVecScanner, vecScanTs, type VecScanFn } from "../vec-scan";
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
  test("fresh index starts loading; 0 rows allocates 0 segments; rejects foreign gen or dim", () => {
    const fresh = new VectorIndex({ gen: 3, dim: 8, segmentRows: 16 });
    expect(fresh.state).toBe("loading");
    expect(fresh.search(makeQuery(8, 1).values, 1, 5)).toEqual({ ok: false, state: "loading" });

    const idx = new VectorIndex({ gen: 3, dim: 8, segmentRows: 16, initialState: "ready" });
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
      const idxNative = new VectorIndex({ gen: 1, dim, segmentRows: 16, initialState: "ready", scan: scanner.scan });
      const idxTs = new VectorIndex({ gen: 1, dim, segmentRows: 16, initialState: "ready", scan: vecScanTs });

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
    const idxA = new VectorIndex({ gen: 1, dim, segmentRows: 2, initialState: "ready" });
    const idxB = new VectorIndex({ gen: 1, dim, segmentRows: 2, initialState: "ready" });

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
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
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
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 4, initialState: "ready" });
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
      initialState: "ready",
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
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2_000, initialState: "ready" });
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
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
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
    expect(r1).toEqual({ ok: true, applied: 2, skipped: 0, lastSeq: 2, hasMore: false });
    expect(idx.stats().liveSlots).toBe(2);

    changes = [{ atomId: "a1", seq: 3, gen: 1, rows: 0 }];
    curSeq = 3;
    const r2 = await idx.catchUp(source);
    expect(r2).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 3, hasMore: false });
    expect(idx.stats().liveSlots).toBe(1);

    // Behind vec_floor triggers reload_required and moves state to "behind".
    curFloor = 10;
    const r3 = await idx.catchUp(source);
    expect(r3).toEqual({ ok: false, reason: "reload_required", lastSeq: 3, floor: 10 });
    expect(idx.state).toBe("behind");
    expect(idx.search(makeQuery(4, 1).values, 1, 5)).toEqual({ ok: false, state: "behind" });
  });

  test("maxBytes OOM drops all memory immediately and records oomWantedBytes (SM12)", () => {
    const idx = new VectorIndex({ gen: 1, dim: 16, segmentRows: 16, maxBytes: 1_500, initialState: "ready" });
    expect(idx.upsertAtom("a1", 1, 1, [makeEntry(16, 1)]).ok).toBe(true);
    expect(idx.stats().byteSize).toBeGreaterThan(0);

    // Force OOM with a huge atom requiring a second segment beyond maxBytes.
    const big = Array.from({ length: 18 }, (_, i) => makeEntry(16, i + 10, i));
    const res = idx.upsertAtom("a2", 1, 2, big);
    expect(res).toEqual({ ok: false, reason: "oom" });
    expect(idx.state).toBe("oom");
    expect(idx.stats().segments).toBe(0);
    expect(idx.stats().liveSlots).toBe(0);
    expect(idx.stats().internedAtoms).toBe(0);
    expect(idx.stats().byteSize).toBe(0);
    expect(idx.stats().oomWantedBytes).toBeGreaterThan(1_500);
    expect(idx.search(makeQuery(16, 1).values, 1, 5)).toEqual({ ok: false, state: "oom" });
    expect(() => idx.beginLoad(0)).toThrow(/oom/i);

    idx.clear();
    expect(idx.state).toBe("off");
    expect(idx.stats().segments).toBe(0);
    expect(idx.stats().byteSize).toBe(0);
    expect(idx.stats().oomWantedBytes).toBeNull();
  });

  test("single-segment > k exact-score ties are deterministic across reversed insertion orders", () => {
    const dim = 4;
    const tied = new Int8Array([10, 0, 0, 0]);
    const higher = new Int8Array([20, 0, 0, 0]);
    const q = new Int8Array([10, 0, 0, 0]);

    // Case 1: 4 tied rows in a single segment with k = 2, reversed order.
    const idxA = new VectorIndex({ gen: 1, dim, segmentRows: 16, initialState: "ready" });
    const idxB = new VectorIndex({ gen: 1, dim, segmentRows: 16, initialState: "ready" });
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
        initialState: "ready",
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
        expect("state" in res).toBe(true);
        if ("state" in res) {
          if (action === "clear") expect(res.state).toBe("off");
          else if (action === "clear-and-ready") expect(res.state).toBe("loading");
          else expect(res.state).toBe(action);
        }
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
      initialState: "ready",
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

  test("catchUp sorts by seq, skips bad rows without wedging, stops on missing_rows, and respects clear()", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    idx.upsertAtom("keep", 1, 1, [makeEntry(4, 1)]);

    // 1. Poisoned row (dim_mismatch / scale 0) is tombstoned with seq kept, counted in skippedAtoms,
    //    and catch-up continues cleanly past it to apply later rows.
    const rBad = await idx.catchUp({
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
    expect(rBad).toEqual({ ok: true, applied: 2, skipped: 1, lastSeq: 5, hasMore: false });
    expect(idx.lastSeq).toBe(5);
    expect(idx.stats().skippedAtoms).toBe(1);
    expect(idx.stats().liveSlots).toBe(3); // keep, good, later

    // 2. Partial readAtomRows omitting an atom stops with missing_rows without deleting or advancing lastSeq.
    const rMiss = await idx.catchUp({
      currentSeq: () => 7,
      floor: () => 0,
      readStateSince: () => [{ atomId: "keep", seq: 7, gen: 1, rows: 1 }],
      readAtomRows: () => new Map<string, readonly VectorEntryInput[]>(),
    });
    expect(rMiss).toEqual({ ok: false, reason: "missing_rows", lastSeq: 5, floor: 0 });
    expect(idx.stats().liveSlots).toBe(3);
    expect(idx.lastSeq).toBe(5);

    // 3. readStateSince returning fewer rows than currentSeq reports hasMore: true; [] keeps "behind".
    idx.setState("behind");
    const rShort = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a3", seq: 6, gen: 1, rows: 1 }],
      readAtomRows: () => new Map([["a3", [makeEntry(4, 6)]]]),
    });
    expect(rShort).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 6, hasMore: true });
    expect(idx.state).toBe("behind");

    const rEmpty = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(rEmpty).toEqual({ ok: true, applied: 0, skipped: 0, lastSeq: 6, hasMore: false });
    expect(idx.state).toBe("behind");

    // 4. clear() during readAtomRows returns off without restoring lastSeq.
    const rClear = await idx.catchUp({
      currentSeq: () => 10,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a4", seq: 7, gen: 1, rows: 1 }],
      readAtomRows: async () => {
        idx.clear();
        return new Map([["a4", [makeEntry(4, 7)]]]);
      },
    });
    expect(rClear).toEqual({ ok: false, reason: "off", lastSeq: 0, floor: 0 });
    expect(idx.state).toBe("off");
    expect(idx.lastSeq).toBe(0);
  });

  test("catchUp returns oom cleanly without advancing lastSeq past the failing row", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 16, segmentRows: 16, maxBytes: 500, initialState: "ready" });
    const rOom = await idx.catchUp({
      currentSeq: () => 2,
      floor: () => 0,
      readStateSince: () => [{ atomId: "a1", seq: 1, gen: 1, rows: 1 }],
      readAtomRows: () => new Map([["a1", [makeEntry(16, 1)]]]),
    });
    expect(rOom).toEqual({ ok: false, reason: "oom", lastSeq: 0, floor: 0 });
    expect(idx.state).toBe("oom");
    expect(idx.lastSeq).toBe(0);
    expect(idx.stats().byteSize).toBe(0);
    expect(idx.stats().oomWantedBytes).toBeGreaterThan(500);
    // removeAtom also refuses while latched in oom.
    expect(idx.removeAtom("a2", 2)).toBe(false);
  });

  test("direct upsertAtom/removeAtom never advance lastSeq past another replica's change", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    idx.beginLoad(1);
    idx.upsertAtom("a1", 1, 1, [makeEntry(4, 1)]);
    expect(idx.finishLoad()).toBe(true);
    expect(idx.lastSeq).toBe(1);
    expect(idx.state).toBe("behind");

    // Local direct write at seq 3 must NOT jump #lastSeq past replica's seq 2.
    expect(idx.upsertAtom("local", 1, 3, [makeEntry(4, 3)]).ok).toBe(true);
    expect(idx.lastSeq).toBe(1);

    const seenAfter: number[] = [];
    const res = await idx.catchUp({
      currentSeq: () => 3,
      floor: () => 0,
      readStateSince: after => {
        seenAfter.push(after);
        return [
          { atomId: "remote", seq: 2, gen: 1, rows: 1 },
          { atomId: "local", seq: 3, gen: 1, rows: 1 },
        ].filter(c => c.seq > after);
      },
      readAtomRows: ids => {
        const m = new Map<string, readonly VectorEntryInput[]>();
        for (const id of ids) m.set(id, [makeEntry(4, id === "remote" ? 2 : 3)]);
        return m;
      },
    });
    expect(seenAfter).toEqual([1]);
    expect(res).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 3, hasMore: false });
    expect(idx.state).toBe("ready");
    expect(idx.stats().liveSlots).toBe(3);
  });

  test("beginLoad/finishLoad preserves concurrent rewrite, delete of loaded atom, and delete of unloaded atom", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    // Snapshot startSeq = 10 BEFORE reading first slice.
    idx.beginLoad(10);
    expect(idx.state).toBe("loading");

    // Slice 1 loads "a" (old seq 5) and "b" (seq 6).
    // catchUp must refuse while still in "loading".
    expect(
      await idx.catchUp({
        currentSeq: () => 10,
        floor: () => 0,
        readStateSince: () => [],
        readAtomRows: () => new Map(),
      }),
    ).toEqual({ ok: false, reason: "loading", lastSeq: 0, floor: 0 });
    idx.upsertAtom("a", 1, 5, [makeEntry(4, 5)]);
    idx.upsertAtom("b", 1, 6, [makeEntry(4, 6)]);

    // Slice 2 loads "z" (seq 120, newer than startSeq) and "c" (old seq 7, deleted later in catchUp).
    idx.upsertAtom("z", 1, 120, [makeEntry(4, 120)]);
    idx.upsertAtom("c", 1, 7, [makeEntry(4, 7)]);

    // While loading ran, store recorded:
    // - seq 100: rewrite of already-loaded "a"
    // - seq 101: delete of already-loaded "b"
    // - seq 102: delete of not-yet-loaded "d" (then slice arrives stale or absent)
    expect(idx.finishLoad()).toBe(true);
    expect(idx.state).toBe("behind");
    expect(idx.lastSeq).toBe(10);
    expect(idx.search(makeQuery(4, 1).values, 1, 5)).toEqual({ ok: false, state: "behind" });

    const rewrittenVec = new Int8Array([120, 0, 0, 0]);
    const res = await idx.catchUp({
      currentSeq: () => 120,
      floor: () => 0,
      readStateSince: after =>
        [
          { atomId: "a", seq: 100, gen: 1, rows: 1 },
          { atomId: "b", seq: 101, gen: 1, rows: 0 },
          { atomId: "d", seq: 102, gen: 1, rows: 0 },
          { atomId: "z", seq: 120, gen: 1, rows: 1 },
        ].filter(c => c.seq > after),
      readAtomRows: ids => {
        const m = new Map<string, readonly VectorEntryInput[]>();
        for (const id of ids) {
          if (id === "a") m.set("a", [{ chunkIdx: 0, kind: "passage", values: rewrittenVec, scale: 1 }]);
        }
        return m;
      },
    });
    expect(res).toEqual({ ok: true, applied: 3, skipped: 0, lastSeq: 120, hasMore: false });
    expect(idx.state).toBe("ready");
    // Live atoms: "a" (rewritten), "c", "z" ("b" and "d" deleted).
    expect(idx.stats().liveSlots).toBe(3);

    const search = idx.search(new Int8Array([120, 0, 0, 0]), 1, 5);
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.hits[0]!.atomId).toBe("a");
      expect(search.hits[0]!.seq).toBe(100);
      expect(search.hits.some(h => h.atomId === "b" || h.atomId === "d")).toBe(false);
    }

    // If vec_floor passes startSeq during load, catchUp forces reload_required.
    idx.beginLoad(50);
    expect(idx.finishLoad()).toBe(true);
    const behindRes = await idx.catchUp({
      currentSeq: () => 100,
      floor: () => 60,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(behindRes).toEqual({ ok: false, reason: "reload_required", lastSeq: 50, floor: 60 });
    expect(idx.state).toBe("behind");
  });

  test("invalid query returns invalid_query; idle catchUp skips writer gate; tie-break uses rawScore and kind", async () => {
    const dim = 4;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let yielded = false;
    const idx = new VectorIndex({
      gen: 1,
      dim,
      segmentRows: 2,
      initialState: "ready",
      yieldEverySegments: 1,
      yieldFn: async () => {
        if (!yielded) {
          yielded = true;
          await gate;
        }
      },
    });
    // Raw scores differ (20 vs 19) even when tiny queryScale collapses Math.fround(raw * queryScale) to 0.
    idx.upsertAtom("lower-raw", 1, 1, [{ chunkIdx: 0, kind: "passage", values: new Int8Array([19, 0, 0, 0]), scale: 1 }]);
    idx.upsertAtom("higher-raw", 1, 2, [{ chunkIdx: 0, kind: "passage", values: new Int8Array([20, 0, 0, 0]), scale: 1 }]);
    // Same atom, same chunkIdx, different kind: "passage" must come before "question".
    idx.upsertAtom("kind-tie", 1, 3, [
      { chunkIdx: 0, kind: "question", values: new Int8Array([10, 0, 0, 0]), scale: 1 },
      { chunkIdx: 0, kind: "passage", values: new Int8Array([10, 0, 0, 0]), scale: 1 },
    ]);

    const badQ = idx.search(new Int8Array([1, 2]), 1, 5);
    expect(badQ).toEqual({ ok: false, reason: "invalid_query" });
    expect(idx.search(new Int8Array([1, 0, 0, 0]), 0, 5)).toEqual({ ok: false, reason: "invalid_query" });
    expect(idx.search(new Int8Array([1, 0, 0, 0]), 1, 0)).toEqual({ ok: false, reason: "invalid_query" });
    expect(await idx.searchAsync(new Int8Array([1, 2]), 1, 5)).toEqual({ ok: false, reason: "invalid_query" });

    const ranked = idx.search(new Int8Array([1, 0, 0, 0]), 1e-40, 4);
    expect(ranked.ok).toBe(true);
    if (ranked.ok) {
      expect(ranked.hits.map(h => `${h.atomId}:${h.kind}`)).toEqual([
        "higher-raw:passage",
        "lower-raw:passage",
        "kind-tie:passage",
        "kind-tie:question",
      ]);
    }

    // Idle catchUp must resolve while searchAsync is yielded (never takes writer gate).
    const scanP = idx.searchAsync(new Int8Array([1, 0, 0, 0]), 1, 4);
    await Promise.resolve();
    const idleRes = await idx.catchUp({
      currentSeq: () => 0,
      floor: () => 0,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(idleRes).toEqual({ ok: true, applied: 0, skipped: 0, lastSeq: 0, hasMore: false });
    release();
    expect((await scanP).ok).toBe(true);
  });

  test("compactOneSegment shifts SlotRef.segIdx when dropping segment 0 and skips cleanly under tight maxBytes", () => {
    // Drop segment 0 while segment 1 remains live.
    const idxDrop = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2, initialState: "ready" });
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
    const probe = new VectorIndex({ gen: 1, dim: 1024, segmentRows: 2_000, initialState: "ready" });
    for (let i = 0; i < 1_500; i++) {
      probe.upsertAtom(`a${i}`, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: new Int8Array(1024), scale: 1 }]);
    }
    const peakUpsert = probe.stats().byteSize;
    for (let i = 0; i < 1_100; i++) probe.removeAtom(`a${i}`, 2_000 + i);
    const tightMax = Math.max(peakUpsert, probe.stats().byteSize) + 500_000;

    const idxTight = new VectorIndex({ gen: 1, dim: 1024, segmentRows: 2_000, maxBytes: tightMax, initialState: "ready" });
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

    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    expect(idx.upsertAtom("bad-chunk", 1, 1, [makeEntry(4, 1, -1)])).toEqual({ ok: false, reason: "invalid_entry" });
    expect(idx.upsertAtom("bad-chunk", 1, 1, [makeEntry(4, 1, 65_536)])).toEqual({ ok: false, reason: "invalid_entry" });
    expect(idx.stats().liveSlots).toBe(0);

    // #freeAtomNums reuse keeps interned/table byteSize stable across add/remove cycles.
    idx.beginLoad(4);
    idx.upsertAtom("reuse-1", 1, 1, [makeEntry(4, 1)]);
    const bytesFirst = idx.stats().byteSize;
    idx.removeAtom("reuse-1", 2);
    const bytesAfterRemove = idx.stats().byteSize;
    idx.upsertAtom("reuse-2", 1, 3, [makeEntry(4, 2)]);
    idx.removeAtom("reuse-2", 4);
    expect(idx.stats().internedAtoms).toBe(0);
    expect(idx.finishLoad()).toBe(true);

    // Pruning past floor drops removed atoms' seq entries and reduces byteSize.
    await idx.catchUp({
      currentSeq: () => 4,
      floor: () => 4,
      readStateSince: () => [],
      readAtomRows: () => new Map(),
    });
    expect(idx.stats().byteSize).toBeLessThan(bytesAfterRemove);
    expect(idx.stats().byteSize).toBeLessThan(bytesFirst);

    // Partial-byte allow bitset inversion (used = 5, non-multiple of 8, 2 dead + 3 live).
    const partial = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    for (let i = 0; i < 5; i++) {
      partial.upsertAtom(`p${i}`, 1, i + 1, [{ chunkIdx: 0, kind: "passage", values: new Int8Array([10, 0, 0, 0]), scale: 1 }]);
    }
    partial.removeAtom("p1", 10);
    partial.removeAtom("p4", 11);
    const pRes = partial.search(new Int8Array([10, 0, 0, 0]), 1, 8);
    expect(pRes.ok).toBe(true);
    if (pRes.ok) {
      expect(pRes.hits.map(h => h.atomId)).toEqual(["p0", "p2", "p3"]);
    }

    // Metadata pre-check prevents overshoot when maxBytes cannot fit new intern/seq entries.
    const tiny = new VectorIndex({ gen: 1, dim: 4, segmentRows: 2, maxBytes: 79, initialState: "ready" });
    expect(tiny.upsertAtom("a1", 1, 1, [makeEntry(4, 1)])).toEqual({ ok: false, reason: "oom" });
    expect(tiny.state).toBe("oom");
    expect(tiny.stats().byteSize).toBe(0);
    expect(tiny.stats().internedAtoms).toBe(0);
    expect(tiny.lastSeq).toBe(0);
    expect(tiny.stats().oomWantedBytes).toBeGreaterThan(79);
  });

  test("beginLoad refuses off; concurrent catchUp prevents resurrection (A), avoids false reload_required (B), and shares runs", async () => {
    // C: beginLoad refuses "off" (SM12 raises vec_gen).
    const offIdx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    offIdx.clear();
    expect(offIdx.state).toBe("off");
    expect(() => offIdx.beginLoad(0)).toThrow(/off/);

    // A: held promise in readAtomRows while a second catchUp carrying delete seq 9 arrives -> X@5 must never resurrect.
    const idxA = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    let releaseReadA!: () => void;
    const holdReadA = new Promise<void>(r => (releaseReadA = r));
    let markEnteredReadA!: () => void;
    const enteredReadA = new Promise<void>(r => (markEnteredReadA = r));
    let stateCallA = 0;
    const srcA = {
      currentSeq: () => 9,
      floor: () => 0,
      readStateSince: (after: number) => {
        stateCallA++;
        if (after === 0) return [{ atomId: "X", seq: 5, gen: 1, rows: 1 }];
        return [{ atomId: "X", seq: 9, gen: 1, rows: 0 }];
      },
      readAtomRows: async (ids: readonly string[]) => {
        if (ids.includes("X") && stateCallA === 1) {
          markEnteredReadA();
          await holdReadA;
        }
        return new Map<string, readonly VectorEntryInput[]>([["X", [makeEntry(4, 5)]]]);
      },
    };
    const sPromise = idxA.catchUp(srcA);
    await enteredReadA;
    // Second catchUp arrives while first is paused inside readAtomRows (already read currentSeq).
    const fPromise = idxA.catchUp(srcA);
    releaseReadA();
    const [rS, rF] = await Promise.all([sPromise, fPromise]);
    expect(rS).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 5, hasMore: true });
    expect(rF).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 9, hasMore: false });
    expect(idxA.stats().liveSlots).toBe(0);

    // B: behind -> ready state flip during catchUp must NOT cause false reload_required.
    const idxB = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8 });
    idxB.beginLoad(1);
    expect(idxB.finishLoad()).toBe(true);
    let releaseReadB!: () => void;
    const holdReadB = new Promise<void>(r => (releaseReadB = r));
    let markEnteredReadB!: () => void;
    const enteredReadB = new Promise<void>(r => (markEnteredReadB = r));
    const srcB = {
      currentSeq: () => 2,
      floor: () => 0,
      readStateSince: (after: number) => (after < 2 ? [{ atomId: "b1", seq: 2, gen: 1, rows: 1 }] : []),
      readAtomRows: async () => {
        markEnteredReadB();
        await holdReadB;
        // Simulate another transition flipping behind -> ready while readAtomRows was in flight.
        idxB.setState("ready");
        return new Map<string, readonly VectorEntryInput[]>([["b1", [makeEntry(4, 2)]]]);
      },
    };
    const b1 = idxB.catchUp(srcB);
    await enteredReadB;
    const b2 = idxB.catchUp(srcB);
    releaseReadB();
    const [rb1, rb2] = await Promise.all([b1, b2]);
    expect(rb1).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 2, hasMore: false });
    expect(rb2).toEqual({ ok: true, applied: 0, skipped: 0, lastSeq: 2, hasMore: false });
    expect(idxB.state).toBe("ready");

    // Single-flight sharing: 10 concurrent questions arriving before currentSeq share 1 readStateSince;
    // 10 more arriving after currentSeq wait and share 1 more (2 total, never 20).
    const idxShare = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    let releaseFloor!: () => void;
    const holdFloor = new Promise<void>(r => (releaseFloor = r));
    let releaseRows!: () => void;
    const holdRows = new Promise<void>(r => (releaseRows = r));
    let markEnteredRows!: () => void;
    const enteredRows = new Promise<void>(r => (markEnteredRows = r));
    let floorCalls = 0;
    let readStateSinceCalls = 0;
    const shareSrc = {
      currentSeq: () => (readStateSinceCalls === 0 ? 1 : 2),
      floor: async () => {
        if (floorCalls++ === 0) await holdFloor;
        return 0;
      },
      readStateSince: (after: number) => {
        readStateSinceCalls++;
        if (after === 0) return [{ atomId: "s1", seq: 1, gen: 1, rows: 1 }];
        return [{ atomId: "s2", seq: 2, gen: 1, rows: 1 }];
      },
      readAtomRows: async (ids: readonly string[]) => {
        if (ids.includes("s1")) {
          markEnteredRows();
          await holdRows;
        }
        const m = new Map<string, readonly VectorEntryInput[]>();
        for (const id of ids) m.set(id, [makeEntry(4, id === "s1" ? 1 : 2)]);
        return m;
      },
    };
    const wave1 = Array.from({ length: 10 }, () => idxShare.catchUp(shareSrc));
    releaseFloor();
    await enteredRows;
    const wave2 = Array.from({ length: 10 }, () => idxShare.catchUp(shareSrc));
    releaseRows();
    const [res1, res2] = await Promise.all([Promise.all(wave1), Promise.all(wave2)]);
    expect(readStateSinceCalls).toBe(2);
    expect(res1.every(r => r.ok && r.lastSeq === 1)).toBe(true);
    expect(res2.every(r => r.ok && r.lastSeq === 2)).toBe(true);
  });

  test("turn-taking searchAsync interleaves concurrent TS scans one batch per turn", async () => {
    const dim = 4;
    let calls = 0;
    let maxCallsPerTurn = 0;
    let callsThisTurn = 0;
    let yieldTicks = 0;
    const order: number[] = [];
    const customScan: VecScanFn = (rows, query, scales, allow, outScores, outIdx) => {
      calls++;
      callsThisTurn++;
      if (callsThisTurn > maxCallsPerTurn) maxCallsPerTurn = callsThisTurn;
      order.push(calls);
      return vecScanTs(rows, query, scales, allow, outScores, outIdx);
    };

    const idx = new VectorIndex({
      gen: 1,
      dim,
      segmentRows: 4,
      initialState: "ready",
      scan: customScan,
      shareScanTurns: true,
      yieldEverySegments: 1,
      yieldFn: async () => {
        yieldTicks++;
        callsThisTurn = 0;
        await new Promise<void>(r => setImmediate(r));
      },
    });
    for (let i = 0; i < 12; i++) {
      idx.upsertAtom(`a${i}`, 1, i + 1, [makeEntry(dim, i + 1)]);
    }

    const q = new Int8Array([1, 0, 0, 0]);
    const results = await Promise.all(Array.from({ length: 10 }, () => idx.searchAsync(q, 1, 3)));
    expect(results.every(r => r.ok && r.hits.length === 3)).toBe(true);
    expect(calls).toBe(30); // 10 scans * 3 segments
    expect(maxCallsPerTurn).toBe(1); // never stacks multiple segments on the same turn
    expect(yieldTicks).toBeGreaterThanOrEqual(29);
    // Exact same hits as synchronous search.
    const sync = idx.search(q, 1, 3);
    expect(sync.ok).toBe(true);
    if (sync.ok) {
      for (const r of results) {
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.hits).toEqual(sync.hits);
      }
    }
  });

  test("catchUp waiter arriving after currentSeq swallows failed active run and starts its own", async () => {
    const idx = new VectorIndex({ gen: 1, dim: 4, segmentRows: 8, initialState: "ready" });
    let releaseFloor!: () => void;
    const holdFloor = new Promise<void>(r => (releaseFloor = r));
    let markEnteredRead!: () => void;
    const enteredRead = new Promise<void>(r => (markEnteredRead = r));
    let releaseRead!: () => void;
    const holdRead = new Promise<void>(r => (releaseRead = r));

    let attempt = 0;
    let floorCalls = 0;
    const flakySource = {
      floor: async () => {
        if (floorCalls++ === 0) await holdFloor;
        return 0;
      },
      currentSeq: () => 5,
      readStateSince: () => [{ atomId: "x1", seq: 5, gen: 1, rows: 1 }],
      readAtomRows: async () => {
        attempt++;
        if (attempt === 1) {
          markEnteredRead();
          await holdRead;
          throw new Error("boom: transient DB failure");
        }
        return new Map<string, readonly VectorEntryInput[]>([["x1", [makeEntry(4, 1)]]]);
      },
    };

    const early1 = idx.catchUp(flakySource);
    const early2 = idx.catchUp(flakySource);
    releaseFloor();
    await enteredRead;
    // Arrives AFTER currentSeq was read: must swallow early run's error and succeed on retry.
    const waiter = idx.catchUp(flakySource);
    releaseRead();

    await expect(early1).rejects.toThrow("boom: transient DB failure");
    await expect(early2).rejects.toThrow("boom: transient DB failure");
    const waiterRes = await waiter;
    expect(waiterRes).toEqual({ ok: true, applied: 1, skipped: 0, lastSeq: 5, hasMore: false });
    expect(attempt).toBe(2);
  });
});

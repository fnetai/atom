// SM6, SM7, SM10, SM12, DI14: segmented in-memory Int8 vector index with `vec_state` catch-up,
// cooperative scan yielding with a mutation gate, deterministic cross-replica tie-breaking,
// and exact native (`bun:ffi`) / TypeScript (`vec-scan.ts`) parity.
//
// Vectors live in store **Format 19** (`17` = links' tables, `18` = links written, `19` = vectors).
// No DB schema or migration lives here yet. Zero rows allocates zero segments (`DI14`).

import { compareCodePoints } from "../../shared/sort-key";
import { vecScanTs, type VecScanFn } from "../vec-scan";

/** Default rows per fixed segment (no doubling array copy spikes). */
export const DEFAULT_SEGMENT_ROWS = 8_192;

/** Minimum dead rows inside a segment before single-segment compaction triggers. */
export const COMPACT_MIN_DEAD = 1_000;

/** Minimum dead ratio inside a segment before single-segment compaction triggers. */
export const COMPACT_DEAD_RATIO = 0.2;

/** Default `vec_state` rows read per catch-up call (`SM10`). */
export const DEFAULT_CATCHUP_LIMIT = 5_000;

/** Index lifecycle states: an index that is not `"ready"` (whole) never answers searches. */
export type VectorIndexState = "off" | "loading" | "ready" | "behind" | "oom";

export interface VectorEntryInput {
  readonly chunkIdx: number;
  readonly kind: "passage" | "question";
  readonly values: Int8Array;
  readonly scale: number;
}

export interface VectorHit {
  readonly atomId: string;
  readonly chunkIdx: number;
  readonly kind: "passage" | "question";
  readonly gen: number;
  readonly seq: number;
  readonly score: number;
  readonly segmentIndex: number;
  readonly slotIndex: number;
}

export type VectorSearchResult =
  | { readonly ok: true; readonly hits: readonly VectorHit[]; readonly yieldedCount: number }
  | { readonly ok: false; readonly state: Exclude<VectorIndexState, "ready"> };

export interface VectorIndexStats {
  readonly gen: number;
  readonly dim: number;
  readonly state: VectorIndexState;
  readonly segments: number;
  readonly segmentRows: number;
  readonly liveSlots: number;
  readonly deadSlots: number;
  readonly totalSlots: number;
  readonly internedAtoms: number;
  readonly byteSize: number;
  readonly maxBytes: number | null;
  readonly lastSeq: number;
}

export interface VectorIndexOptions {
  /** Generation bound to this index (one index = one `gen` = one `dim`). */
  readonly gen: number;
  /** Embedding dimension bound to this index. */
  readonly dim: number;
  /** Fixed row capacity per segment (default `8,192`). */
  readonly segmentRows?: number;
  /** Optional RAM cap in bytes (never guessed silently; `null` = unbounded unless allocation throws). */
  readonly maxBytes?: number | null;
  /** Initial state (default `"ready"`). */
  readonly initialState?: VectorIndexState;
  /** Scan implementation (`scanner.scan` from `vec-scan.ts` or `vecScanTs`). */
  readonly scan?: VecScanFn;
  /** Number of segments scanned per tick before cooperatively yielding in `searchAsync` (default `4`). */
  readonly yieldEverySegments?: number;
  /** Custom yield hook for testing deterministic interleaving with pending mutations. */
  readonly yieldFn?: () => Promise<void>;
}

export interface VecStateChange {
  readonly atomId: string;
  readonly seq: number;
  readonly gen: number;
  readonly rows: number;
}

export interface VecCatchUpSource {
  readonly currentSeq: () => Promise<number> | number;
  readonly floor: () => Promise<number> | number;
  readonly readStateSince: (afterSeq: number, limit: number) => Promise<readonly VecStateChange[]> | readonly VecStateChange[];
  readonly readAtomRows: (atomIds: readonly string[], gen: number) => Promise<ReadonlyMap<string, readonly VectorEntryInput[]>> | ReadonlyMap<string, readonly VectorEntryInput[]>;
}

export type CatchUpResult =
  | { readonly ok: true; readonly applied: number; readonly lastSeq: number; readonly hasMore: boolean }
  | { readonly ok: false; readonly reason: "reload_required" | "oom" | "off"; readonly lastSeq: number; readonly floor: number };

interface SlotRef {
  segIdx: number;
  slot: number;
}

interface Segment {
  readonly rows: Int8Array;
  readonly scales: Float32Array;
  readonly atomNum: Uint32Array;
  readonly chunkIdx: Uint16Array;
  readonly seq: Float64Array;
  readonly kind: Uint8Array;
  readonly deleted: Uint8Array;
  used: number;
  live: number;
  dead: number;
  readonly byteSize: number;
}

/** Per-entry JS overhead estimate for maps/arrays holding interned atom IDs and slot refs. */
const MAP_ENTRY_BYTES = 96;
const SLOT_REF_BYTES = 32;
const STRING_BASE_BYTES = 40;

function segmentByteSize(capacity: number, dim: number): number {
  return (
    capacity * dim + // rows (Int8Array)
    capacity * 4 + // scales (Float32Array)
    capacity * 4 + // atomNum (Uint32Array)
    capacity * 2 + // chunkIdx (Uint16Array)
    capacity * 8 + // seq (Float64Array)
    capacity * 1 + // kind (Uint8Array)
    Math.ceil(capacity / 8) // deleted (Uint8Array bitset)
  );
}

function makeSegment(capacity: number, dim: number): Segment {
  return {
    rows: new Int8Array(capacity * dim),
    scales: new Float32Array(capacity),
    atomNum: new Uint32Array(capacity),
    chunkIdx: new Uint16Array(capacity),
    seq: new Float64Array(capacity),
    kind: new Uint8Array(capacity),
    deleted: new Uint8Array(Math.ceil(capacity / 8)),
    used: 0,
    live: 0,
    dead: 0,
    byteSize: segmentByteSize(capacity, dim),
  };
}

function compareHits(a: VectorHit, b: VectorHit): number {
  if (a.score !== b.score) return b.score - a.score;
  const idCmp = compareCodePoints(a.atomId, b.atomId);
  if (idCmp !== 0) return idCmp;
  return a.chunkIdx - b.chunkIdx;
}

function defaultYield(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

export class VectorIndex {
  readonly gen: number;
  readonly dim: number;
  readonly segmentRows: number;
  readonly maxBytes: number | null;
  readonly yieldEverySegments: number;
  readonly #scan: VecScanFn;
  readonly #yieldFn: () => Promise<void>;

  #state: VectorIndexState;
  #segments: Segment[] = [];
  #lastSeq = 0;
  #liveSlots = 0;
  #deadSlots = 0;
  #segmentBytes = 0;
  #metaBytes = 0;

  // Interned numeric atom IDs (`Uint32Array` slots point into `#idTable`, never one string per slot).
  #idTable: (string | null)[] = [];
  #freeAtomNums: number[] = [];
  #atomToNum = new Map<string, number>();
  #numSlots = new Map<number, SlotRef[]>();
  // Per-atom last seen seq (retained after removal until pruned past `floor` so overlapping catch-ups never resurrect deleted rows).
  #atomSeq = new Map<string, number>();

  // Cooperative scan mutation gate: mutations wait while an async scan is yielded between segments.
  #activeAsyncScans = 0;
  #mutationWaiters: (() => void)[] = [];

  constructor(options: VectorIndexOptions) {
    if (!Number.isInteger(options.gen) || options.gen < 0) {
      throw new Error("VectorIndex gen must be a non-negative integer");
    }
    if (!Number.isInteger(options.dim) || options.dim < 1 || options.dim > 4_096) {
      throw new Error("VectorIndex dim must be between 1 and 4096");
    }
    this.gen = options.gen;
    this.dim = options.dim;
    this.segmentRows = Math.max(1, options.segmentRows ?? DEFAULT_SEGMENT_ROWS);
    this.maxBytes = options.maxBytes ?? null;
    this.#state = options.initialState ?? "ready";
    this.#scan = options.scan ?? vecScanTs;
    this.yieldEverySegments = Math.max(1, options.yieldEverySegments ?? 4);
    this.#yieldFn = options.yieldFn ?? defaultYield;
  }

  get state(): VectorIndexState {
    return this.#state;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  setState(next: VectorIndexState): void {
    this.#state = next;
  }

  stats(): VectorIndexStats {
    let totalSlots = 0;
    for (const s of this.#segments) totalSlots += s.used;
    return {
      gen: this.gen,
      dim: this.dim,
      state: this.#state,
      segments: this.#segments.length,
      segmentRows: this.segmentRows,
      liveSlots: this.#liveSlots,
      deadSlots: this.#deadSlots,
      totalSlots,
      internedAtoms: this.#atomToNum.size,
      byteSize: this.#segmentBytes + this.#metaBytes,
      maxBytes: this.maxBytes,
      lastSeq: this.#lastSeq,
    };
  }

  /**
   * Acquires the mutation gate so writes wait cleanly while an async scan is yielded between
   * segments. Returns immediately when no async scan is active.
   */
  async waitForMutationGate(): Promise<void> {
    if (this.#activeAsyncScans === 0) return;
    await new Promise<void>(resolve => {
      this.#mutationWaiters.push(resolve);
    });
  }

  #releaseScanGate(): void {
    this.#activeAsyncScans--;
    if (this.#activeAsyncScans === 0 && this.#mutationWaiters.length > 0) {
      const waiters = this.#mutationWaiters;
      this.#mutationWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  #internAtom(atomId: string): number {
    const existing = this.#atomToNum.get(atomId);
    if (existing !== undefined) return existing;
    let num: number;
    if (this.#freeAtomNums.length > 0) {
      num = this.#freeAtomNums.pop()!;
      this.#idTable[num] = atomId;
    } else {
      num = this.#idTable.length;
      this.#idTable.push(atomId);
      this.#metaBytes += 8; // table slot pointer
    }
    this.#atomToNum.set(atomId, num);
    this.#metaBytes += STRING_BASE_BYTES + atomId.length * 2 + MAP_ENTRY_BYTES;
    return num;
  }

  #releaseAtomNumIfUnused(atomId: string, num: number): void {
    const refs = this.#numSlots.get(num);
    if (refs !== undefined && refs.length > 0) return;
    this.#numSlots.delete(num);
    if (this.#atomToNum.get(atomId) === num) {
      this.#atomToNum.delete(atomId);
      this.#idTable[num] = null;
      this.#freeAtomNums.push(num);
      this.#metaBytes -= STRING_BASE_BYTES + atomId.length * 2 + MAP_ENTRY_BYTES;
    }
  }

  #setAtomSeq(atomId: string, seq: number): void {
    if (!this.#atomSeq.has(atomId)) this.#metaBytes += MAP_ENTRY_BYTES + STRING_BASE_BYTES + atomId.length * 2;
    this.#atomSeq.set(atomId, seq);
    if (seq > this.#lastSeq) this.#lastSeq = seq;
  }

  #pruneRemovedSeqs(floor: number): void {
    if (floor <= 0) return;
    for (const [atomId, seq] of this.#atomSeq) {
      if (seq <= floor && !this.#atomToNum.has(atomId)) {
        this.#atomSeq.delete(atomId);
        this.#metaBytes -= MAP_ENTRY_BYTES + STRING_BASE_BYTES + atomId.length * 2;
      }
    }
  }

  #canAllocate(extraBytes: number): boolean {
    if (this.maxBytes === null) return true;
    return this.#segmentBytes + this.#metaBytes + extraBytes <= this.maxBytes;
  }

  #allocateSegment(): Segment | null {
    const need = segmentByteSize(this.segmentRows, this.dim);
    if (!this.#canAllocate(need)) {
      this.#state = "oom";
      return null;
    }
    try {
      const seg = makeSegment(this.segmentRows, this.dim);
      this.#segments.push(seg);
      this.#segmentBytes += seg.byteSize;
      return seg;
    } catch {
      this.#state = "oom";
      return null;
    }
  }

  #tombstoneAtomSlots(atomId: string): void {
    const num = this.#atomToNum.get(atomId);
    if (num === undefined) return;
    const refs = this.#numSlots.get(num);
    if (refs !== undefined) {
      for (const ref of refs) {
        const seg = this.#segments[ref.segIdx]!;
        const byteIdx = ref.slot >>> 3;
        const bit = 1 << (ref.slot & 7);
        if ((seg.deleted[byteIdx]! & bit) === 0) {
          seg.deleted[byteIdx]! |= bit;
          seg.live--;
          seg.dead++;
          this.#liveSlots--;
          this.#deadSlots++;
        }
      }
      this.#metaBytes -= refs.length * SLOT_REF_BYTES;
      this.#numSlots.delete(num);
    }
    this.#releaseAtomNumIfUnused(atomId, num);
  }

  /**
   * Upserts all chunks of one atom synchronously (call `waitForMutationGate()` first when sharing
   * with `searchAsync`). Refuses foreign `gen`, wrong `dim`, non-monotonic `seq`, or OOM.
   */
  upsertAtom(
    atomId: string,
    gen: number,
    seq: number,
    entries: readonly VectorEntryInput[],
  ): { ok: true; applied: boolean } | { ok: false; reason: "gen_mismatch" | "dim_mismatch" | "oom" | "off" } {
    if (this.#state === "off") return { ok: false, reason: "off" };
    if (this.#state === "oom") return { ok: false, reason: "oom" };
    if (gen !== this.gen) return { ok: false, reason: "gen_mismatch" };
    if (this.#activeAsyncScans > 0) {
      throw new Error("Cannot mutate VectorIndex while an async scan is active; await waitForMutationGate() first");
    }

    const prevSeq = this.#atomSeq.get(atomId);
    if (prevSeq !== undefined && seq <= prevSeq) {
      return { ok: true, applied: false };
    }

    for (const e of entries) {
      if (e.values.length !== this.dim || !Number.isFinite(e.scale) || e.scale <= 0) {
        return { ok: false, reason: "dim_mismatch" };
      }
    }

    // Ensure enough segment space exists BEFORE tombstoning old rows on potential OOM.
    const needed = entries.length;
    if (needed > 0) {
      let freeInTail = 0;
      if (this.#segments.length > 0) {
        freeInTail = this.segmentRows - this.#segments[this.#segments.length - 1]!.used;
      }
      const extraRows = Math.max(0, needed - freeInTail);
      const extraSegs = Math.ceil(extraRows / this.segmentRows);
      const extraBytes = extraSegs * segmentByteSize(this.segmentRows, this.dim) + needed * SLOT_REF_BYTES;
      if (!this.#canAllocate(extraBytes)) {
        this.#state = "oom";
        return { ok: false, reason: "oom" };
      }
    }

    this.#tombstoneAtomSlots(atomId);
    this.#setAtomSeq(atomId, seq);

    if (entries.length === 0) {
      return { ok: true, applied: true };
    }

    const atomNum = this.#internAtom(atomId);
    const refs: SlotRef[] = [];
    for (const entry of entries) {
      let segIdx = this.#segments.length - 1;
      let seg = segIdx >= 0 ? this.#segments[segIdx]! : null;
      if (seg === null || seg.used >= this.segmentRows) {
        seg = this.#allocateSegment();
        if (seg === null) {
          return { ok: false, reason: "oom" };
        }
        segIdx = this.#segments.length - 1;
      }
      const slot = seg.used++;
      seg.rows.set(entry.values, slot * this.dim);
      seg.scales[slot] = entry.scale;
      seg.atomNum[slot] = atomNum;
      seg.chunkIdx[slot] = entry.chunkIdx;
      seg.seq[slot] = seq;
      seg.kind[slot] = entry.kind === "question" ? 1 : 0;
      seg.live++;
      this.#liveSlots++;
      refs.push({ segIdx, slot });
    }
    this.#numSlots.set(atomNum, refs);
    this.#metaBytes += refs.length * SLOT_REF_BYTES;
    return { ok: true, applied: true };
  }

  /**
   * Tombstone-deletes one atom in O(live chunks). Ignores stale `seq <= atomLastSeq`.
   * Retains `atomSeq` until pruned past `floor` so overlapping catch-ups never resurrect it.
   */
  removeAtom(atomId: string, seq: number): boolean {
    if (this.#state === "off") return false;
    if (this.#activeAsyncScans > 0) {
      throw new Error("Cannot mutate VectorIndex while an async scan is active; await waitForMutationGate() first");
    }
    const prevSeq = this.#atomSeq.get(atomId);
    if (prevSeq !== undefined && seq <= prevSeq) {
      return false;
    }
    this.#tombstoneAtomSlots(atomId);
    this.#setAtomSeq(atomId, seq);
    return true;
  }

  /**
   * Compacts at most one segment whose dead count exceeds `COMPACT_MIN_DEAD` (1,000) AND dead
   * ratio exceeds `COMPACT_DEAD_RATIO` (0.20), or drops completely empty segments immediately.
   * Zero whole-index copy spikes.
   */
  compactOneSegment(): boolean {
    if (this.#activeAsyncScans > 0) {
      throw new Error("Cannot compact VectorIndex while an async scan is active; await waitForMutationGate() first");
    }

    for (let segIdx = 0; segIdx < this.#segments.length; segIdx++) {
      const seg = this.#segments[segIdx]!;
      const shouldCompact =
        (seg.live === 0 && seg.used > 0) ||
        (seg.dead > COMPACT_MIN_DEAD && seg.dead / seg.used > COMPACT_DEAD_RATIO);
      if (!shouldCompact) continue;

      if (seg.live === 0) {
        this.#deadSlots -= seg.dead;
        this.#segmentBytes -= seg.byteSize;
        this.#segments.splice(segIdx, 1);
        // Re-index SlotRefs above removed segment.
        for (const refs of this.#numSlots.values()) {
          for (const ref of refs) {
            if (ref.segIdx > segIdx) ref.segIdx--;
          }
        }
        return true;
      }

      if (!this.#canAllocate(seg.byteSize)) {
        this.#state = "oom";
        return false;
      }

      let fresh: Segment;
      try {
        fresh = makeSegment(this.segmentRows, this.dim);
      } catch {
        this.#state = "oom";
        return false;
      }

      // Copy only live slots into `fresh` and rewrite affected SlotRefs in-place.
      const remapped = new Map<number, number>();
      for (let slot = 0; slot < seg.used; slot++) {
        if ((seg.deleted[slot >>> 3]! & (1 << (slot & 7))) !== 0) continue;
        const dst = fresh.used++;
        fresh.rows.set(seg.rows.subarray(slot * this.dim, (slot + 1) * this.dim), dst * this.dim);
        fresh.scales[dst] = seg.scales[slot]!;
        fresh.atomNum[dst] = seg.atomNum[slot]!;
        fresh.chunkIdx[dst] = seg.chunkIdx[slot]!;
        fresh.seq[dst] = seg.seq[slot]!;
        fresh.kind[dst] = seg.kind[slot]!;
        fresh.live++;
        remapped.set(slot, dst);
      }

      for (const refs of this.#numSlots.values()) {
        for (const ref of refs) {
          if (ref.segIdx === segIdx) {
            const dst = remapped.get(ref.slot);
            if (dst !== undefined) ref.slot = dst;
          }
        }
      }

      this.#deadSlots -= seg.dead;
      this.#segments[segIdx] = fresh;
      return true;
    }

    return false;
  }

  /** SM12: immediately clears all segments, interned IDs, and state (zero retained memory). */
  clear(): void {
    this.#segments = [];
    this.#idTable = [];
    this.#freeAtomNums = [];
    this.#atomToNum.clear();
    this.#numSlots.clear();
    this.#atomSeq.clear();
    this.#lastSeq = 0;
    this.#liveSlots = 0;
    this.#deadSlots = 0;
    this.#segmentBytes = 0;
    this.#metaBytes = 0;
    this.#state = "off";
  }

  #buildAllowBitsets(allowedAtomIds: ReadonlySet<string> | undefined): (Uint8Array | null)[] | null {
    if (allowedAtomIds === undefined) {
      return this.#segments.map(seg => {
        if (seg.dead === 0) return null;
        const bytes = Math.ceil(seg.used / 8);
        const allow = new Uint8Array(bytes);
        for (let slot = 0; slot < seg.used; slot++) {
          const byteIdx = slot >>> 3;
          const bit = 1 << (slot & 7);
          if ((seg.deleted[byteIdx]! & bit) === 0) allow[byteIdx]! |= bit;
        }
        return allow;
      });
    }

    // Narrow road: mark only live slots of `allowedAtomIds`.
    const masks = this.#segments.map(seg => new Uint8Array(Math.ceil(Math.max(1, seg.used) / 8)));
    let anyAllowed = false;
    for (const atomId of allowedAtomIds) {
      const num = this.#atomToNum.get(atomId);
      if (num === undefined) continue;
      const refs = this.#numSlots.get(num);
      if (refs === undefined) continue;
      for (const ref of refs) {
        const seg = this.#segments[ref.segIdx]!;
        const byteIdx = ref.slot >>> 3;
        const bit = 1 << (ref.slot & 7);
        if ((seg.deleted[byteIdx]! & bit) === 0) {
          masks[ref.segIdx]![byteIdx]! |= bit;
          anyAllowed = true;
        }
      }
    }
    return anyAllowed ? masks : null;
  }

  #scanOneSegment(
    segIdx: number,
    seg: Segment,
    queryValues: Int8Array,
    queryScale: number,
    k: number,
    allow: Uint8Array | null,
    scoreBuf: Float32Array,
    idxBuf: Uint32Array,
  ): VectorHit[] {
    if (seg.used === 0 || seg.live === 0) return [];
    const rowsView = seg.used === this.segmentRows ? seg.rows : seg.rows.subarray(0, seg.used * this.dim);
    const scalesView = seg.used === this.segmentRows ? seg.scales : seg.scales.subarray(0, seg.used);
    const allowArg = allow === null ? new Uint8Array(0) : allow;
    const found = this.#scan(rowsView, queryValues, scalesView, allowArg, scoreBuf, idxBuf);
    if (found <= 0) return [];

    const out: VectorHit[] = [];
    for (let i = 0; i < found; i++) {
      const slot = idxBuf[i]!;
      const num = seg.atomNum[slot]!;
      const atomId = this.#idTable[num];
      if (atomId === null || atomId === undefined) continue;
      out.push({
        atomId,
        chunkIdx: seg.chunkIdx[slot]!,
        kind: seg.kind[slot] === 1 ? "question" : "passage",
        gen: this.gen,
        seq: seg.seq[slot]!,
        score: Math.fround(scoreBuf[i]! * queryScale),
        segmentIndex: segIdx,
        slotIndex: slot,
      });
    }
    return out;
  }

  /**
   * Synchronous exact top-`k` search across all segments. Refuses with `{ ok: false, state }`
   * whenever the index is not `"ready"` (whole). Final order is deterministic across replicas
   * and restarts: `(score DESC, atomId ASC, chunkIdx ASC)`.
   */
  search(
    queryValues: Int8Array,
    queryScale: number,
    k: number,
    allowedAtomIds?: ReadonlySet<string>,
  ): VectorSearchResult {
    if (this.#state !== "ready") return { ok: false, state: this.#state };
    if (k <= 0 || queryValues.length !== this.dim || !Number.isFinite(queryScale) || queryScale <= 0) {
      return { ok: true, hits: [], yieldedCount: 0 };
    }
    if (this.#liveSlots === 0) return { ok: true, hits: [], yieldedCount: 0 };

    const masks = this.#buildAllowBitsets(allowedAtomIds);
    if (masks === null) return { ok: true, hits: [], yieldedCount: 0 };

    const scoreBuf = new Float32Array(k);
    const idxBuf = new Uint32Array(k);
    const merged: VectorHit[] = [];

    for (let segIdx = 0; segIdx < this.#segments.length; segIdx++) {
      const hits = this.#scanOneSegment(segIdx, this.#segments[segIdx]!, queryValues, queryScale, k, masks[segIdx]!, scoreBuf, idxBuf);
      for (const h of hits) merged.push(h);
    }
    merged.sort(compareHits);
    return { ok: true, hits: merged.slice(0, k), yieldedCount: 0 };
  }

  /**
   * Cooperative async top-`k` search that yields between segment batches (`yieldEverySegments`)
   * while holding the mutation gate so concurrent mutations wait until the whole scan finishes.
   */
  async searchAsync(
    queryValues: Int8Array,
    queryScale: number,
    k: number,
    allowedAtomIds?: ReadonlySet<string>,
  ): Promise<VectorSearchResult> {
    if (this.#state !== "ready") return { ok: false, state: this.#state };
    if (k <= 0 || queryValues.length !== this.dim || !Number.isFinite(queryScale) || queryScale <= 0) {
      return { ok: true, hits: [], yieldedCount: 0 };
    }
    if (this.#liveSlots === 0) return { ok: true, hits: [], yieldedCount: 0 };

    this.#activeAsyncScans++;
    try {
      const masks = this.#buildAllowBitsets(allowedAtomIds);
      if (masks === null) return { ok: true, hits: [], yieldedCount: 0 };

      const scoreBuf = new Float32Array(k);
      const idxBuf = new Uint32Array(k);
      const merged: VectorHit[] = [];
      let yieldedCount = 0;

      for (let segIdx = 0; segIdx < this.#segments.length; segIdx++) {
        const hits = this.#scanOneSegment(segIdx, this.#segments[segIdx]!, queryValues, queryScale, k, masks[segIdx]!, scoreBuf, idxBuf);
        for (const h of hits) merged.push(h);
        if ((segIdx + 1) % this.yieldEverySegments === 0 && segIdx + 1 < this.#segments.length) {
          yieldedCount++;
          await this.#yieldFn();
        }
      }
      merged.sort(compareHits);
      return { ok: true, hits: merged.slice(0, k), yieldedCount };
    } finally {
      this.#releaseScanGate();
    }
  }

  /**
   * SM10: bounded replica catch-up against `vec_state` (no timers, `DI14`).
   * - If `lastSeq < floor`, flips state to `"behind"` and returns `reload_required`.
   * - Otherwise reads up to `limit` ascending `vec_state` changes (`seq > lastSeq`) and applies
   *   `removeAtom` (`rows === 0`) or `upsertAtom` (`rows > 0`).
   */
  async catchUp(source: VecCatchUpSource, limit: number = DEFAULT_CATCHUP_LIMIT): Promise<CatchUpResult> {
    if (this.#state === "off") return { ok: false, reason: "off", lastSeq: this.#lastSeq, floor: 0 };
    if (this.#state === "oom") return { ok: false, reason: "oom", lastSeq: this.#lastSeq, floor: 0 };

    await this.waitForMutationGate();
    const floor = await source.floor();
    if (this.#lastSeq < floor) {
      this.#state = "behind";
      return { ok: false, reason: "reload_required", lastSeq: this.#lastSeq, floor };
    }

    const currentSeq = await source.currentSeq();
    if (this.#lastSeq >= currentSeq) {
      this.#pruneRemovedSeqs(floor);
      return { ok: true, applied: 0, lastSeq: this.#lastSeq, hasMore: false };
    }

    const changes = await source.readStateSince(this.#lastSeq, Math.max(1, limit));
    if (changes.length === 0) {
      return { ok: true, applied: 0, lastSeq: this.#lastSeq, hasMore: false };
    }

    // Keep only the highest seq per atomId in this batch.
    const latest = new Map<string, VecStateChange>();
    let maxSeqInBatch = this.#lastSeq;
    for (const c of changes) {
      if (c.seq > maxSeqInBatch) maxSeqInBatch = c.seq;
      const prev = latest.get(c.atomId);
      if (prev === undefined || c.seq > prev.seq) latest.set(c.atomId, c);
    }

    const toFetch: string[] = [];
    for (const c of latest.values()) {
      if (c.rows > 0 && c.gen === this.gen) {
        const prevSeq = this.#atomSeq.get(c.atomId);
        if (prevSeq === undefined || c.seq > prevSeq) toFetch.push(c.atomId);
      }
    }
    const fetched = toFetch.length > 0 ? await source.readAtomRows(toFetch, this.gen) : new Map<string, readonly VectorEntryInput[]>();

    await this.waitForMutationGate();
    let applied = 0;
    for (const c of latest.values()) {
      if (c.rows === 0 || c.gen !== this.gen) {
        if (this.removeAtom(c.atomId, c.seq)) applied++;
        continue;
      }
      const rows = fetched.get(c.atomId) ?? [];
      const res = this.upsertAtom(c.atomId, c.gen, c.seq, rows);
      if (!res.ok) {
        if (res.reason === "oom") return { ok: false, reason: "oom", lastSeq: this.#lastSeq, floor };
        continue;
      }
      if (res.applied) applied++;
    }
    if (maxSeqInBatch > this.#lastSeq) this.#lastSeq = maxSeqInBatch;
    this.#pruneRemovedSeqs(floor);

    const hasMore = this.#lastSeq < currentSeq;
    if (!hasMore && this.#state === "behind") {
      this.#state = "ready";
    }
    return { ok: true, applied, lastSeq: this.#lastSeq, hasMore };
  }
}

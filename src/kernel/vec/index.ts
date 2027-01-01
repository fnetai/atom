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
  | { readonly ok: false; readonly state: Exclude<VectorIndexState, "ready"> }
  | { readonly ok: false; readonly reason: "invalid_query" };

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
  readonly oomWantedBytes: number | null;
  readonly lastSeq: number;
  readonly skippedAtoms: number;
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
  /** Initial state (default `"loading"` so a fresh index never answers empty before loading completes). */
  readonly initialState?: VectorIndexState;
  /** Scan implementation (`scanner.scan` from `vec-scan.ts` or `vecScanTs`). */
  readonly scan?: VecScanFn;
  /** Number of segments scanned per tick before cooperatively yielding in `searchAsync` (default `1` to keep stalls under ~10 ms). */
  readonly yieldEverySegments?: number;
  /** Custom yield hook for testing deterministic interleaving with pending mutations. */
  readonly yieldFn?: () => Promise<void>;
  /**
   * When `true`, concurrent `searchAsync` calls take FIFO turns per `yieldEverySegments` batch
   * (one batch per event-loop turn across the whole index) so overlapping TypeScript scans never
   * stack on the same turn. Defaults to `true` for `vecScanTs` and `false` for native scanners.
   */
  readonly shareScanTurns?: boolean;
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
  | { readonly ok: true; readonly applied: number; readonly skipped: number; readonly lastSeq: number; readonly hasMore: boolean }
  | {
      readonly ok: false;
      readonly reason: "reload_required" | "oom" | "off" | "loading" | "missing_rows";
      readonly lastSeq: number;
      readonly floor: number;
    };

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

interface RankedHit {
  readonly rawScore: number;
  readonly kindNum: number;
  readonly hit: VectorHit;
}

function compareRankedHits(a: RankedHit, b: RankedHit): number {
  if (a.rawScore !== b.rawScore) return b.rawScore - a.rawScore;
  const idCmp = compareCodePoints(a.hit.atomId, b.hit.atomId);
  if (idCmp !== 0) return idCmp;
  if (a.hit.chunkIdx !== b.hit.chunkIdx) return a.hit.chunkIdx - b.hit.chunkIdx;
  return a.kindNum - b.kindNum;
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
  readonly #shareScanTurns: boolean;

  #state: VectorIndexState;
  #segments: Segment[] = [];
  #lastSeq = 0;
  #loadStartSeq: number | null = null;
  #prunedFloor = 0;
  #skippedAtoms = 0;
  #oomWantedBytes: number | null = null;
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

  // `#epoch` bumps on any lifecycle transition (aborts yielded scans).
  // `#storageEpoch` bumps ONLY when storage is reset (`beginLoad`, `clear`, OOM) so state flips
  // like `"behind" -> "ready"` never cause a false `reload_required` in `catchUp`.
  #epoch = 0;
  #storageEpoch = 0;
  // Single-flight `catchUp` sharing: callers arriving before `currentSeq` is read share the run.
  #activeCatchUp: { promise: Promise<CatchUpResult>; readCurrentSeq: boolean } | null = null;

  // Writer-preferring cooperative scan mutation gate: overlapping scans cannot starve writers,
  // and queued writers run exclusively with zero wakeup race.
  #activeAsyncScans = 0;
  #writerActive = false;
  #pendingWriters = 0;
  #readerQueue: (() => void)[] = [];
  #writerQueue: (() => void)[] = [];
  #scanTurnActive = false;
  #scanTurnQueue: (() => void)[] = [];

  constructor(options: VectorIndexOptions) {
    if (!Number.isInteger(options.gen) || options.gen < 0) {
      throw new Error("VectorIndex gen must be a non-negative integer");
    }
    if (!Number.isInteger(options.dim) || options.dim < 1 || options.dim > 4_096) {
      throw new Error("VectorIndex dim must be between 1 and 4096");
    }
    const segmentRows = options.segmentRows ?? DEFAULT_SEGMENT_ROWS;
    if (!Number.isInteger(segmentRows) || segmentRows < 1) {
      throw new Error("VectorIndex segmentRows must be a positive integer");
    }
    const yieldEverySegments = options.yieldEverySegments ?? 1;
    if (!Number.isInteger(yieldEverySegments) || yieldEverySegments < 1) {
      throw new Error("VectorIndex yieldEverySegments must be a positive integer");
    }
    this.gen = options.gen;
    this.dim = options.dim;
    this.segmentRows = segmentRows;
    this.maxBytes = options.maxBytes ?? null;
    this.#state = options.initialState ?? "loading";
    this.#scan = options.scan ?? vecScanTs;
    this.yieldEverySegments = yieldEverySegments;
    this.#yieldFn = options.yieldFn ?? defaultYield;
    this.#shareScanTurns = options.shareScanTurns ?? this.#scan === vecScanTs;
  }

  get state(): VectorIndexState {
    return this.#state;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  setState(next: VectorIndexState): void {
    this.#epoch++;
    this.#state = next;
  }

  /**
   * Starts a first load anchored at `startSeq` (`vec_seq` read BEFORE the first slice).
   * Resets all stored rows and moves state to `"loading"` so slices can be written via `upsertAtom`.
   * Refuses on `"oom"` and `"off"` (SM12 raises `vec_gen`); recovery is creating a new `VectorIndex`.
   */
  beginLoad(startSeq: number): void {
    if (this.#state === "oom" || this.#state === "off") {
      throw new Error(`Cannot beginLoad on an ${this.#state} VectorIndex; create a new VectorIndex`);
    }
    if (!Number.isInteger(startSeq) || startSeq < 0) {
      throw new Error("VectorIndex beginLoad startSeq must be a non-negative integer");
    }
    this.#resetStorage();
    this.#loadStartSeq = startSeq;
    this.#state = "loading";
  }

  /**
   * Finishes a slice-by-slice load begun with `beginLoad(startSeq)`.
   * Anchors `#lastSeq = startSeq` and moves state to `"behind"` until `catchUp()` catches up to
   * `currentSeq` (only then flipping `"behind"` -> `"ready"`).
   */
  finishLoad(): boolean {
    if (this.#state !== "loading" || this.#loadStartSeq === null) return false;
    this.#lastSeq = this.#loadStartSeq;
    this.#loadStartSeq = null;
    this.#epoch++;
    this.#state = "behind";
    return true;
  }

  hasAtom(atomId: string): boolean {
    return this.#atomToNum.has(atomId);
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
      oomWantedBytes: this.#oomWantedBytes,
      lastSeq: this.#lastSeq,
      skippedAtoms: this.#skippedAtoms,
    };
  }

  /**
   * Acquires the writer-preferring mutation gate exclusively for `fn`, guaranteeing zero
   * starvation from overlapping `searchAsync` calls and zero wakeup race against new scans.
   */
  async runMutation<T>(fn: () => T | Promise<T>): Promise<T> {
    this.#pendingWriters++;
    if (this.#activeAsyncScans === 0 && !this.#writerActive) {
      this.#writerActive = true;
    } else {
      await new Promise<void>(resolve => {
        this.#writerQueue.push(resolve);
      });
    }
    try {
      return await fn();
    } finally {
      this.#pendingWriters--;
      this.#writerActive = false;
      this.#drainGate();
    }
  }

  async #acquireReader(): Promise<void> {
    if (!this.#writerActive && this.#pendingWriters === 0) {
      this.#activeAsyncScans++;
      return;
    }
    await new Promise<void>(resolve => {
      this.#readerQueue.push(resolve);
    });
  }

  #releaseScanGate(): void {
    this.#activeAsyncScans--;
    this.#drainGate();
  }

  #drainGate(): void {
    if (this.#writerActive || this.#activeAsyncScans > 0) return;
    const nextWriter = this.#writerQueue.shift();
    if (nextWriter !== undefined) {
      this.#writerActive = true;
      nextWriter();
      return;
    }
    if (this.#readerQueue.length > 0) {
      const readers = this.#readerQueue;
      this.#readerQueue = [];
      this.#activeAsyncScans += readers.length;
      for (const resolve of readers) resolve();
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
  }

  #pruneRemovedSeqs(floor: number): void {
    if (floor <= this.#prunedFloor) return;
    for (const [atomId, seq] of this.#atomSeq) {
      if (seq <= floor && !this.#atomToNum.has(atomId)) {
        this.#atomSeq.delete(atomId);
        this.#metaBytes -= MAP_ENTRY_BYTES + STRING_BASE_BYTES + atomId.length * 2;
      }
    }
    this.#prunedFloor = floor;
  }

  #resetStorage(): void {
    this.#epoch++;
    this.#storageEpoch++;
    this.#segments = [];
    this.#idTable = [];
    this.#freeAtomNums = [];
    this.#atomToNum.clear();
    this.#numSlots.clear();
    this.#atomSeq.clear();
    this.#lastSeq = 0;
    this.#loadStartSeq = null;
    this.#prunedFloor = 0;
    this.#skippedAtoms = 0;
    this.#oomWantedBytes = null;
    this.#liveSlots = 0;
    this.#deadSlots = 0;
    this.#segmentBytes = 0;
    this.#metaBytes = 0;
  }

  /**
   * Latches `"oom"`, records how many bytes were wanted, and releases all segments and maps
   * immediately so an OOM index never holds RAM it cannot serve. Recovery is a new `VectorIndex`.
   */
  #enterOom(extraBytes: number): void {
    const wanted = this.#segmentBytes + this.#metaBytes + extraBytes;
    this.#resetStorage();
    this.#oomWantedBytes = wanted;
    this.#state = "oom";
  }

  #canAllocate(extraBytes: number): boolean {
    if (this.maxBytes === null) return true;
    return this.#segmentBytes + this.#metaBytes + extraBytes <= this.maxBytes;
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
   * Upserts all chunks of one atom synchronously (call inside `runMutation()` when sharing with
   * `searchAsync`). Refuses foreign `gen`, wrong `dim`, invalid `chunkIdx`, non-monotonic `seq`,
   * or OOM without leaving partial state.
   */
  upsertAtom(
    atomId: string,
    gen: number,
    seq: number,
    entries: readonly VectorEntryInput[],
  ):
    | { ok: true; applied: boolean }
    | { ok: false; reason: "gen_mismatch" | "dim_mismatch" | "invalid_entry" | "oom" | "off" } {
    if (this.#state === "off") return { ok: false, reason: "off" };
    if (this.#state === "oom") return { ok: false, reason: "oom" };
    if (gen !== this.gen) return { ok: false, reason: "gen_mismatch" };
    if (this.#activeAsyncScans > 0) {
      throw new Error("Cannot mutate VectorIndex while an async scan is active; use runMutation() first");
    }

    const prevSeq = this.#atomSeq.get(atomId);
    if (prevSeq !== undefined && seq <= prevSeq) {
      return { ok: true, applied: false };
    }

    for (const e of entries) {
      if (e.values.length !== this.dim || !Number.isFinite(e.scale) || e.scale <= 0) {
        return { ok: false, reason: "dim_mismatch" };
      }
      if (!Number.isInteger(e.chunkIdx) || e.chunkIdx < 0 || e.chunkIdx > 0xffff) {
        return { ok: false, reason: "invalid_entry" };
      }
    }

    // Account for both new segment bytes and new intern/seq/slot-ref metadata before mutating.
    const needed = entries.length;
    const oldLen = this.#segments.length;
    const freeInTail = oldLen > 0 ? this.segmentRows - this.#segments[oldLen - 1]!.used : 0;
    const extraRows = Math.max(0, needed - freeInTail);
    const extraSegs = needed > 0 ? Math.ceil(extraRows / this.segmentRows) : 0;
    const atomEntryBytes = STRING_BASE_BYTES + atomId.length * 2 + MAP_ENTRY_BYTES;
    const needSeqMeta = !this.#atomSeq.has(atomId);
    const needInternMeta = needed > 0 && !this.#atomToNum.has(atomId);
    const extraMetaBytes =
      (needSeqMeta ? atomEntryBytes : 0) +
      (needInternMeta ? atomEntryBytes + (this.#freeAtomNums.length === 0 ? 8 : 0) : 0) +
      needed * SLOT_REF_BYTES;
    const extraBytes = extraSegs * segmentByteSize(this.segmentRows, this.dim) + extraMetaBytes;
    if (!this.#canAllocate(extraBytes)) {
      this.#enterOom(extraBytes);
      return { ok: false, reason: "oom" };
    }

    // Pre-allocate all needed segments BEFORE tombstoning old rows so allocation throws roll back cleanly.
    const newSegments: Segment[] = [];
    if (extraSegs > 0) {
      try {
        for (let i = 0; i < extraSegs; i++) {
          newSegments.push(makeSegment(this.segmentRows, this.dim));
        }
      } catch {
        this.#enterOom(extraBytes);
        return { ok: false, reason: "oom" };
      }
    }
    for (const seg of newSegments) {
      this.#segments.push(seg);
      this.#segmentBytes += seg.byteSize;
    }

    this.#tombstoneAtomSlots(atomId);
    this.#setAtomSeq(atomId, seq);

    if (needed === 0) {
      return { ok: true, applied: true };
    }

    const atomNum = this.#internAtom(atomId);
    const refs: SlotRef[] = [];
    let writeSegIdx = oldLen === 0 ? 0 : freeInTail > 0 ? oldLen - 1 : oldLen;
    for (const entry of entries) {
      while (this.#segments[writeSegIdx]!.used >= this.segmentRows) {
        writeSegIdx++;
      }
      const seg = this.#segments[writeSegIdx]!;
      const slot = seg.used++;
      seg.rows.set(entry.values, slot * this.dim);
      seg.scales[slot] = entry.scale;
      seg.atomNum[slot] = atomNum;
      seg.chunkIdx[slot] = entry.chunkIdx;
      seg.seq[slot] = seq;
      seg.kind[slot] = entry.kind === "question" ? 1 : 0;
      seg.live++;
      this.#liveSlots++;
      refs.push({ segIdx: writeSegIdx, slot });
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
    if (this.#state === "off" || this.#state === "oom") return false;
    if (this.#activeAsyncScans > 0) {
      throw new Error("Cannot mutate VectorIndex while an async scan is active; use runMutation() first");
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

      // Optional compaction skips cleanly without latching `"oom"` when temporary headroom is tight.
      if (!this.#canAllocate(seg.byteSize)) {
        return false;
      }

      let fresh: Segment;
      try {
        fresh = makeSegment(this.segmentRows, this.dim);
      } catch {
        return false;
      }

      // Copy only live slots into `fresh` and rewrite affected SlotRefs only for atoms in this segment.
      const remapped = new Map<number, number>();
      const touchedAtoms = new Set<number>();
      for (let slot = 0; slot < seg.used; slot++) {
        if ((seg.deleted[slot >>> 3]! & (1 << (slot & 7))) !== 0) continue;
        const dst = fresh.used++;
        const atomNum = seg.atomNum[slot]!;
        fresh.rows.set(seg.rows.subarray(slot * this.dim, (slot + 1) * this.dim), dst * this.dim);
        fresh.scales[dst] = seg.scales[slot]!;
        fresh.atomNum[dst] = atomNum;
        fresh.chunkIdx[dst] = seg.chunkIdx[slot]!;
        fresh.seq[dst] = seg.seq[slot]!;
        fresh.kind[dst] = seg.kind[slot]!;
        fresh.live++;
        remapped.set(slot, dst);
        touchedAtoms.add(atomNum);
      }

      for (const atomNum of touchedAtoms) {
        const refs = this.#numSlots.get(atomNum);
        if (refs === undefined) continue;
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
    this.#resetStorage();
    this.#state = "off";
  }

  #buildAllowBitsets(allowedAtomIds: ReadonlySet<string> | undefined): (Uint8Array | null)[] | null {
    if (allowedAtomIds === undefined) {
      return this.#segments.map(seg => {
        if (seg.dead === 0) return null;
        const bytes = Math.ceil(seg.used / 8);
        const allow = new Uint8Array(bytes);
        for (let b = 0; b < bytes; b++) {
          allow[b] = (~seg.deleted[b]!) & 0xff;
        }
        const rem = seg.used & 7;
        if (rem !== 0) {
          allow[bytes - 1]! &= (1 << rem) - 1;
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

  #pushHit(out: RankedHit[], segIdx: number, seg: Segment, slot: number, rawScore: number, queryScale: number): void {
    const num = seg.atomNum[slot]!;
    const atomId = this.#idTable[num];
    if (atomId === null || atomId === undefined) return;
    const kindNum = seg.kind[slot] === 1 ? 1 : 0;
    out.push({
      rawScore,
      kindNum,
      hit: {
        atomId,
        chunkIdx: seg.chunkIdx[slot]!,
        kind: kindNum === 1 ? "question" : "passage",
        gen: this.gen,
        seq: seg.seq[slot]!,
        score: Math.fround(rawScore * queryScale),
        segmentIndex: segIdx,
        slotIndex: slot,
      },
    });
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
  ): RankedHit[] {
    if (seg.used === 0 || seg.live === 0) return [];
    const probeK = Math.min(seg.live, k + 1);
    const probeScore = probeK === scoreBuf.length ? scoreBuf : scoreBuf.subarray(0, probeK);
    const probeIdx = probeK === idxBuf.length ? idxBuf : idxBuf.subarray(0, probeK);
    const rowsView = seg.used === this.segmentRows ? seg.rows : seg.rows.subarray(0, seg.used * this.dim);
    const scalesView = seg.used === this.segmentRows ? seg.scales : seg.scales.subarray(0, seg.used);
    const allowArg = allow === null ? new Uint8Array(0) : allow;
    const found = this.#scan(rowsView, queryValues, scalesView, allowArg, probeScore, probeIdx);
    if (found <= 0) return [];

    const hasBoundaryTie = found === k + 1 && probeScore[k]! === probeScore[k - 1]!;
    const emitCount = hasBoundaryTie ? found : Math.min(found, k);
    const out: RankedHit[] = [];
    for (let i = 0; i < emitCount; i++) {
      this.#pushHit(out, segIdx, seg, probeIdx[i]!, probeScore[i]!, queryScale);
    }

    // Cross-replica determinism: scanner breaks exact ties by lowest slot index, so when > k
    // allowed slots share `score[k - 1]`, sweep slots strictly after `probeIdx[k]` so
    // `compareRankedHits` (`rawScore DESC, atomId ASC, chunkIdx ASC, kind ASC`) never depends on insertion order.
    if (hasBoundaryTie) {
      const tieScore = probeScore[k - 1]!;
      const allowLen = allowArg.length;
      const dim = this.dim;
      for (let slot = probeIdx[k]! + 1; slot < seg.used; slot++) {
        if (allowLen !== 0 && (allowArg[slot >>> 3]! & (1 << (slot & 7))) === 0) continue;
        let dot = 0;
        const base = slot * dim;
        for (let j = 0; j < dim; j++) {
          dot = (dot + seg.rows[base + j]! * queryValues[j]!) | 0;
        }
        const rawScore = Math.fround(dot * seg.scales[slot]!);
        if (rawScore === tieScore) {
          this.#pushHit(out, segIdx, seg, slot, rawScore, queryScale);
        }
      }
    }
    return out;
  }

  /**
   * Synchronous exact top-`k` search across all segments. Refuses with `{ ok: false, state }`
   * whenever the index is not `"ready"` (whole), and `{ ok: false, reason: "invalid_query" }`
   * for wrong query dimension, non-finite/non-positive scale, or invalid `k`. Final order is
   * deterministic across replicas and restarts: `(rawScore DESC, atomId ASC, chunkIdx ASC, kind ASC)`.
   */
  search(
    queryValues: Int8Array,
    queryScale: number,
    k: number,
    allowedAtomIds?: ReadonlySet<string>,
  ): VectorSearchResult {
    if (this.#state !== "ready") return { ok: false, state: this.#state };
    if (k <= 0 || !Number.isInteger(k) || queryValues.length !== this.dim || !Number.isFinite(queryScale) || queryScale <= 0) {
      return { ok: false, reason: "invalid_query" };
    }
    if (this.#liveSlots === 0) return { ok: true, hits: [], yieldedCount: 0 };

    const masks = this.#buildAllowBitsets(allowedAtomIds);
    if (masks === null) return { ok: true, hits: [], yieldedCount: 0 };

    const scoreBuf = new Float32Array(k + 1);
    const idxBuf = new Uint32Array(k + 1);
    const merged: RankedHit[] = [];

    for (let segIdx = 0; segIdx < this.#segments.length; segIdx++) {
      const hits = this.#scanOneSegment(segIdx, this.#segments[segIdx]!, queryValues, queryScale, k, masks[segIdx]!, scoreBuf, idxBuf);
      for (const h of hits) merged.push(h);
    }
    merged.sort(compareRankedHits);
    return { ok: true, hits: merged.slice(0, k).map(r => r.hit), yieldedCount: 0 };
  }

  #acquireScanTurn(): Promise<void> | null {
    if (!this.#scanTurnActive) {
      this.#scanTurnActive = true;
      return null;
    }
    return new Promise(resolve => {
      this.#scanTurnQueue.push(resolve);
    });
  }

  #releaseScanTurn(): void {
    // Keep `#scanTurnActive = true` across one event-loop turn even when the queue is empty, so
    // concurrent scans waking from `await this.#acquireReader()` on the same turn still take turns
    // instead of running back-to-back.
    const done = () => {
      const next = this.#scanTurnQueue.shift();
      if (next === undefined) {
        this.#scanTurnActive = false;
        return;
      }
      next();
    };
    let p: Promise<void>;
    try {
      p = this.#yieldFn();
    } catch {
      p = Promise.resolve();
    }
    p.then(done, done);
  }

  /**
   * Cooperative async top-`k` search that yields between segment batches (`yieldEverySegments`)
   * while holding the writer-preferring mutation gate. When `shareScanTurns` is enabled (default
   * for pure TypeScript scans), concurrent callers take FIFO turns — at most one batch per
   * event-loop turn across the whole index. Aborts cleanly if `clear()` or `setState()` runs while
   * yielded so stale/partial hits are never returned.
   */
  async searchAsync(
    queryValues: Int8Array,
    queryScale: number,
    k: number,
    allowedAtomIds?: ReadonlySet<string>,
  ): Promise<VectorSearchResult> {
    if (this.#state !== "ready") return { ok: false, state: this.#state };
    if (k <= 0 || !Number.isInteger(k) || queryValues.length !== this.dim || !Number.isFinite(queryScale) || queryScale <= 0) {
      return { ok: false, reason: "invalid_query" };
    }
    if (this.#liveSlots === 0) return { ok: true, hits: [], yieldedCount: 0 };

    await this.#acquireReader();
    try {
      if (this.#state !== "ready") return { ok: false, state: this.#state };
      if (this.#liveSlots === 0) return { ok: true, hits: [], yieldedCount: 0 };
      const startEpoch = this.#epoch;

      const masks = this.#buildAllowBitsets(allowedAtomIds);
      if (masks === null) return { ok: true, hits: [], yieldedCount: 0 };

      const scoreBuf = new Float32Array(k + 1);
      const idxBuf = new Uint32Array(k + 1);
      const merged: RankedHit[] = [];
      let yieldedCount = 0;

      if (this.#shareScanTurns) {
        for (let segIdx = 0; segIdx < this.#segments.length; segIdx += this.yieldEverySegments) {
          const turn = this.#acquireScanTurn();
          if (turn !== null) await turn;
          try {
            if (this.#state !== "ready") return { ok: false, state: this.#state };
            if (this.#epoch !== startEpoch) return { ok: false, state: "loading" };
            const end = Math.min(this.#segments.length, segIdx + this.yieldEverySegments);
            for (let s = segIdx; s < end; s++) {
              const hits = this.#scanOneSegment(s, this.#segments[s]!, queryValues, queryScale, k, masks[s]!, scoreBuf, idxBuf);
              for (const h of hits) merged.push(h);
            }
          } finally {
            this.#releaseScanTurn();
          }
          if (segIdx + this.yieldEverySegments < this.#segments.length) {
            yieldedCount++;
          }
        }
      } else {
        for (let segIdx = 0; segIdx < this.#segments.length; segIdx++) {
          const hits = this.#scanOneSegment(segIdx, this.#segments[segIdx]!, queryValues, queryScale, k, masks[segIdx]!, scoreBuf, idxBuf);
          for (const h of hits) merged.push(h);
          if ((segIdx + 1) % this.yieldEverySegments === 0 && segIdx + 1 < this.#segments.length) {
            yieldedCount++;
            await this.#yieldFn();
            if (this.#state !== "ready") return { ok: false, state: this.#state };
            if (this.#epoch !== startEpoch) return { ok: false, state: "loading" };
          }
        }
      }
      if (this.#state !== "ready") return { ok: false, state: this.#state };
      if (this.#epoch !== startEpoch) return { ok: false, state: "loading" };
      merged.sort(compareRankedHits);
      return { ok: true, hits: merged.slice(0, k).map(r => r.hit), yieldedCount };
    } finally {
      this.#releaseScanGate();
    }
  }

  #checkCatchUpState(startStorageEpoch: number, floor: number): Extract<CatchUpResult, { ok: false }> | null {
    const state = this.#state;
    if (state === "off") return { ok: false, reason: "off", lastSeq: this.#lastSeq, floor };
    if (state === "oom") return { ok: false, reason: "oom", lastSeq: this.#lastSeq, floor };
    if (state === "loading") return { ok: false, reason: "loading", lastSeq: this.#lastSeq, floor };
    if (this.#storageEpoch !== startStorageEpoch) return { ok: false, reason: "reload_required", lastSeq: this.#lastSeq, floor };
    return null;
  }

  /**
   * SM10: bounded replica catch-up against `vec_state` (no timers, `DI14`).
   * - Single-flight sharing: callers arriving before the active run reads `currentSeq` share it;
   *   callers arriving after `currentSeq` is read wait for the active run and then start (or join)
   *   the next so a question started after a save always sees that save.
   * - Uses `#storageEpoch` (bumped only on `beginLoad`, `clear`, OOM) so a `"behind" -> "ready"`
   *   transition never causes a false `reload_required`.
   * - Inside `runMutation`, skips any row with `c.seq <= this.#lastSeq` before checking `rows` or
   *   `missing_rows`, preventing resurrected deletes or false `missing_rows`.
   * - Refuses while `"loading"`, `"off"`, or `"oom"` (call `finishLoad()` before `catchUp()`).
   * - If `lastSeq < floor`, flips state to `"behind"` and returns `reload_required`.
   * - Idle catch-up (no rows to apply, `floor <= prunedFloor`, and not `"behind"`) never takes
   *   the writer gate so concurrent searches run freely.
   * - Bad rows (`dim_mismatch` / `invalid_entry`) tombstone that atom (keeping its per-atom `seq`),
   *   increment `skippedAtoms` (so `e5` can re-queue them), and continue without blocking the index.
   * - `missing_rows` stops without advancing `#lastSeq` so the next catch-up re-reads the newer
   *   state (`e5`'s caller must bound retries on persistent `missing_rows`).
   */
  async catchUp(source: VecCatchUpSource, limit: number = DEFAULT_CATCHUP_LIMIT): Promise<CatchUpResult> {
    while (this.#activeCatchUp !== null) {
      const active = this.#activeCatchUp;
      if (!active.readCurrentSeq) {
        return active.promise;
      }
      try {
        await active.promise;
      } catch {
        // Active run failed; waiters queued for the next run swallow its error and start their own.
      }
    }
    if (this.#state === "off") return { ok: false, reason: "off", lastSeq: this.#lastSeq, floor: 0 };
    if (this.#state === "oom") return { ok: false, reason: "oom", lastSeq: this.#lastSeq, floor: 0 };
    if (this.#state === "loading") return { ok: false, reason: "loading", lastSeq: this.#lastSeq, floor: 0 };

    const entry = { promise: null as unknown as Promise<CatchUpResult>, readCurrentSeq: false };
    this.#activeCatchUp = entry;
    const promise = this.#runCatchUp(source, limit, entry).finally(() => {
      if (this.#activeCatchUp === entry) this.#activeCatchUp = null;
    });
    entry.promise = promise;
    return promise;
  }

  async #runCatchUp(
    source: VecCatchUpSource,
    limit: number,
    entry: { readCurrentSeq: boolean },
  ): Promise<CatchUpResult> {
    const startStorageEpoch = this.#storageEpoch;

    const floor = await source.floor();
    const afterFloor = this.#checkCatchUpState(startStorageEpoch, floor);
    if (afterFloor !== null) return afterFloor;
    if (this.#lastSeq < floor) {
      this.#epoch++;
      this.#state = "behind";
      return { ok: false, reason: "reload_required", lastSeq: this.#lastSeq, floor };
    }

    entry.readCurrentSeq = true;
    const currentSeq = await source.currentSeq();
    const afterCur = this.#checkCatchUpState(startStorageEpoch, floor);
    if (afterCur !== null) return afterCur;
    if (this.#lastSeq >= currentSeq) {
      // Idle fast path: skip the writer gate when there is nothing to prune and no "behind" to clear.
      if (floor <= this.#prunedFloor && this.#state !== "behind") {
        return { ok: true, applied: 0, skipped: 0, lastSeq: this.#lastSeq, hasMore: false };
      }
      return this.runMutation(() => {
        const inside = this.#checkCatchUpState(startStorageEpoch, floor);
        if (inside !== null) return inside;
        this.#pruneRemovedSeqs(floor);
        if (this.#state === "behind") {
          this.#epoch++;
          this.#state = "ready";
        }
        return { ok: true, applied: 0, skipped: 0, lastSeq: this.#lastSeq, hasMore: false };
      });
    }

    const changes = await source.readStateSince(this.#lastSeq, Math.max(1, limit));
    const afterChanges = this.#checkCatchUpState(startStorageEpoch, floor);
    if (afterChanges !== null) return afterChanges;
    if (changes.length === 0) {
      return { ok: true, applied: 0, skipped: 0, lastSeq: this.#lastSeq, hasMore: false };
    }

    // Keep only the highest seq per atomId in this batch, then apply strictly in ascending seq order.
    const latest = new Map<string, VecStateChange>();
    let maxSeqInBatch = this.#lastSeq;
    for (const c of changes) {
      if (c.seq > maxSeqInBatch) maxSeqInBatch = c.seq;
      const prev = latest.get(c.atomId);
      if (prev === undefined || c.seq > prev.seq) latest.set(c.atomId, c);
    }
    const ordered = [...latest.values()].sort((a, b) => a.seq - b.seq);

    const toFetch: string[] = [];
    for (const c of ordered) {
      if (c.rows > 0 && c.gen === this.gen) {
        const prevSeq = this.#atomSeq.get(c.atomId);
        if (prevSeq === undefined || c.seq > prevSeq) toFetch.push(c.atomId);
      }
    }
    const fetched = toFetch.length > 0 ? await source.readAtomRows(toFetch, this.gen) : new Map<string, readonly VectorEntryInput[]>();

    return this.runMutation(() => {
      const inside = this.#checkCatchUpState(startStorageEpoch, floor);
      if (inside !== null) return inside;

      let applied = 0;
      let skipped = 0;
      for (const c of ordered) {
        // Skip anything already superseded by `#lastSeq` before checking `rows`/`missing_rows`,
        // so a stale read can never resurrect an atom deleted and pruned at a higher seq.
        if (c.seq <= this.#lastSeq) continue;

        if (c.rows === 0 || c.gen !== this.gen) {
          if (this.removeAtom(c.atomId, c.seq)) applied++;
          if (c.seq > this.#lastSeq) this.#lastSeq = c.seq;
          continue;
        }
        const prevSeq = this.#atomSeq.get(c.atomId);
        if (prevSeq !== undefined && c.seq <= prevSeq) {
          if (c.seq > this.#lastSeq) this.#lastSeq = c.seq;
          continue;
        }
        // Never treat a missing entry from a partial `readAtomRows` response as a deletion;
        // stop without advancing `#lastSeq` (e5's caller must bound retries on `missing_rows`).
        if (!fetched.has(c.atomId)) {
          return { ok: false, reason: "missing_rows", lastSeq: this.#lastSeq, floor };
        }
        const res = this.upsertAtom(c.atomId, c.gen, c.seq, fetched.get(c.atomId)!);
        if (!res.ok) {
          if (res.reason === "dim_mismatch" || res.reason === "invalid_entry") {
            // Do not let one poisoned row wedge catch-up forever: tombstone it (keeping seq),
            // count it for e5 to re-queue, and continue.
            this.removeAtom(c.atomId, c.seq);
            skipped++;
            this.#skippedAtoms++;
            if (c.seq > this.#lastSeq) this.#lastSeq = c.seq;
            continue;
          }
          const reason = res.reason === "oom" ? "oom" : "off";
          return { ok: false, reason, lastSeq: this.#lastSeq, floor };
        }
        if (res.applied) applied++;
        if (c.seq > this.#lastSeq) this.#lastSeq = c.seq;
      }
      if (maxSeqInBatch > this.#lastSeq) this.#lastSeq = maxSeqInBatch;
      this.#pruneRemovedSeqs(floor);

      const hasMore = this.#lastSeq < currentSeq;
      if (!hasMore && this.#state === "behind") {
        this.#epoch++;
        this.#state = "ready";
      }
      return { ok: true, applied, skipped, lastSeq: this.#lastSeq, hasMore };
    });
  }
}

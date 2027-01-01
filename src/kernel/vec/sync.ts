// SM10, SM12, DI14: replica VectorIndex sync coordinator.
//
// - Loads `atom_vec` in bounded keyset slices (`<= 2,000` SQLite / `<= 5,000` PG).
// - Runs bounded `vec_state` catch-up via `VectorIndex.catchUp()`.
// - Caps `missing_rows` retries (default 2) before falling back to one bounded reload.
// - Caps consecutive `reload_required` cycles (default 2) per sync attempt before entering
//   `"unavailable"` with exponential backoff (`2 s -> 60 s`) so the next wake recovers cleanly.
// - Latches `"model_changed"` (no backoff loop) and `"oom"` (releases all RAM immediately).

import type { Kernel } from "../kernel";
import { vecScanTs, type VecScanFn } from "../vec-scan";
import {
  computeRamCapBytes,
  VEC_PG_SLICE_LIMIT,
  VEC_SQLITE_SLICE_LIMIT,
  type VecConfigState,
} from "../vec-store";
import {
  DEFAULT_CATCHUP_LIMIT,
  VectorIndex,
  type VecCatchUpSource,
  type VectorEntryInput,
  type VectorIndexState,
  type VectorIndexStats,
} from "./index";
import { unpackQuantizedVec } from "./quantize";

export type VecSyncState = VectorIndexState | "unavailable" | "model_changed";

export interface VecSyncOptions {
  readonly kernel: Kernel;
  readonly maxBytes?: number | null;
  readonly scan?: VecScanFn;
  /** Optional lazy scanner resolver invoked on first `VectorIndex` creation (never while off). */
  readonly resolveScan?: () => VecScanFn;
  readonly sliceLimit?: number;
  readonly catchUpLimit?: number;
  readonly maxMissingRowsRetries?: number;
  readonly maxReloadAttempts?: number;
  readonly maxCatchUpPages?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly yieldFn?: () => Promise<void>;
  readonly now?: () => number;
  readonly onOom?: (gen: number) => void;
}

export interface VecSyncStatus {
  readonly state: VecSyncState;
  readonly gen: number;
  readonly dim: number;
  readonly internedAtoms: number;
  readonly liveSlots: number;
  readonly byteSize: number;
  readonly maxBytes: number | null;
  readonly oomWantedBytes: number | null;
  readonly retryAtMs: number | null;
}

export type VecSyncResult =
  | { readonly ok: true; readonly state: "ready" | "off"; readonly index: VectorIndex | null }
  | { readonly ok: false; readonly state: "unavailable" | "model_changed" | "oom"; readonly retryAtMs: number | null };

const defaultYield = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

export class VecSync {
  readonly kernel: Kernel;
  readonly maxBytes: number | null;
  scan: VecScanFn;
  readonly #resolveScan?: () => VecScanFn;
  #scanResolved = false;
  readonly sliceLimit: number;
  readonly catchUpLimit: number;
  readonly maxMissingRowsRetries: number;
  readonly maxReloadAttempts: number;
  readonly maxCatchUpPages: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly #yieldFn: () => Promise<void>;
  readonly #now: () => number;
  readonly #onOom?: (gen: number) => void;

  #index: VectorIndex | null = null;
  #state: VecSyncState = "off";
  #epoch = 0;
  #activeSync: Promise<VecSyncResult> | null = null;
  #modelChangedGen: number | null = null;
  #oomGen: number | null = null;
  #backoffStreak = 0;
  #retryAtMs: number | null = null;

  constructor(options: VecSyncOptions) {
    this.kernel = options.kernel;
    this.maxBytes = options.maxBytes === undefined ? computeRamCapBytes() : options.maxBytes;
    this.scan = options.scan ?? vecScanTs;
    this.#resolveScan = options.resolveScan;
    this.#scanResolved = options.resolveScan === undefined;
    const defaultSlice = options.kernel.storeKind === "postgres" ? VEC_PG_SLICE_LIMIT : VEC_SQLITE_SLICE_LIMIT;
    this.sliceLimit = Math.max(1, Math.min(options.sliceLimit ?? defaultSlice, defaultSlice));
    this.catchUpLimit = Math.max(1, options.catchUpLimit ?? DEFAULT_CATCHUP_LIMIT);
    this.maxMissingRowsRetries = Math.max(0, options.maxMissingRowsRetries ?? 2);
    this.maxReloadAttempts = Math.max(1, options.maxReloadAttempts ?? 2);
    this.maxCatchUpPages = Math.max(1, options.maxCatchUpPages ?? 100);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 2_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
    this.#yieldFn = options.yieldFn ?? defaultYield;
    this.#now = options.now ?? Date.now;
    this.#onOom = options.onOom;
  }

  get index(): VectorIndex | null {
    return this.#index;
  }

  get state(): VecSyncState {
    return this.#state;
  }

  get retryAtMs(): number | null {
    return this.#retryAtMs;
  }

  hasAtom(atomId: string): boolean {
    return this.#index?.hasAtom(atomId) ?? false;
  }

  stats(): VectorIndexStats | null {
    return this.#index ? this.#index.stats() : null;
  }

  status(): VecSyncStatus {
    const s = this.#index?.stats() ?? null;
    return {
      state: this.#state,
      gen: s?.gen ?? 0,
      dim: s?.dim ?? 0,
      internedAtoms: s?.internedAtoms ?? 0,
      liveSlots: s?.liveSlots ?? 0,
      byteSize: s?.byteSize ?? 0,
      maxBytes: this.maxBytes,
      oomWantedBytes: s?.oomWantedBytes ?? null,
      retryAtMs: this.#retryAtMs,
    };
  }

  /** Clears RAM immediately and cancels any in-flight slice load. */
  clear(): void {
    this.#epoch++;
    if (this.#index !== null) {
      this.#index.clear();
      this.#index = null;
    }
    this.#state = "off";
    this.#backoffStreak = 0;
    this.#retryAtMs = null;
    this.#modelChangedGen = null;
    this.#oomGen = null;
  }

  /** Resets lazy scan resolution so turning on again re-resolves the active scanner backend. */
  resetScan(): void {
    if (this.#resolveScan !== undefined) {
      this.#scanResolved = false;
      this.scan = vecScanTs;
    }
  }

  /** Stops RAM serving for `gen` because `dim` or `probe_vec` drifted (no backoff loop). */
  markModelChanged(gen: number): void {
    this.#epoch++;
    if (this.#index !== null) {
      this.#index.clear();
      this.#index = null;
    }
    this.#modelChangedGen = gen;
    this.#state = "model_changed";
    this.#backoffStreak = 0;
    this.#retryAtMs = null;
  }

  /** Releases RAM immediately and latches `"oom"` for `gen`. */
  markOom(gen: number): void {
    this.#epoch++;
    if (this.#index !== null) {
      this.#index.clear();
      this.#index = null;
    }
    this.#oomGen = gen;
    this.#state = "oom";
    this.#backoffStreak = 0;
    this.#retryAtMs = null;
    this.#onOom?.(gen);
  }

  /** Synchronizes RAM `VectorIndex` with the store (single-flight, bounded reloads and retries). */
  sync(options?: { force?: boolean }): Promise<VecSyncResult> {
    if (this.#activeSync !== null) return this.#activeSync;
    const run = this.#runSync(options?.force === true).finally(() => {
      this.#activeSync = null;
    });
    this.#activeSync = run;
    return run;
  }

  async #runSync(force: boolean): Promise<VecSyncResult> {
    const startEpoch = this.#epoch;
    let meta: VecConfigState;
    try {
      meta = await this.kernel.vecMeta();
    } catch {
      return this.#enterUnavailable();
    }
    if (this.#epoch !== startEpoch) {
      return this.#currentResult();
    }
    if (meta.model === null) {
      this.clear();
      return { ok: true, state: "off", index: null };
    }
    if (this.#modelChangedGen === meta.gen) {
      return { ok: false, state: "model_changed", retryAtMs: null };
    }
    if (this.#oomGen === meta.gen) {
      return { ok: false, state: "oom", retryAtMs: null };
    }
    // New generation clears prior latched states.
    if (this.#modelChangedGen !== null && this.#modelChangedGen !== meta.gen) {
      this.#modelChangedGen = null;
    }
    if (this.#oomGen !== null && this.#oomGen !== meta.gen) {
      this.#oomGen = null;
    }

    const now = this.#now();
    if (this.#state === "unavailable" && !force && this.#retryAtMs !== null && now < this.#retryAtMs) {
      return { ok: false, state: "unavailable", retryAtMs: this.#retryAtMs };
    }

    let reloadAttempts = 0;
    let missingRetries = 0;

    while (this.#epoch === startEpoch) {
      if (meta.model === null) {
        this.clear();
        return { ok: true, state: "off", index: null };
      }
      // Load fresh index if absent, wrong gen/dim, or previously cleared/behind without storage.
      if (this.#index === null || this.#index.gen !== meta.gen || this.#index.dim !== meta.model.dim) {
        if (reloadAttempts >= this.maxReloadAttempts) {
          return this.#enterUnavailable();
        }
        reloadAttempts++;
        const loaded = await this.#reload(meta, startEpoch);
        if (this.#epoch !== startEpoch) return this.#currentResult();
        if (loaded === "oom") {
          this.markOom(meta.gen);
          return { ok: false, state: "oom", retryAtMs: null };
        }
        if (loaded === "off") {
          this.clear();
          return { ok: true, state: "off", index: null };
        }
        if (loaded === "gen_changed") {
          const freshMeta = await this.kernel.vecMeta();
          if (this.#epoch !== startEpoch) return this.#currentResult();
          if (freshMeta.model === null) {
            this.clear();
            return { ok: true, state: "off", index: null };
          }
          meta = freshMeta;
          continue;
        }
        if (loaded === "error") {
          return this.#enterUnavailable();
        }
      }

      const idx = this.#index!;
      const source = this.#makeCatchUpSource(meta.gen);
      let needReload = false;
      let retryMissing = false;

      for (let page = 0; page < this.maxCatchUpPages; page++) {
        if (this.#epoch !== startEpoch) return this.#currentResult();
        let res;
        try {
          res = await idx.catchUp(source, this.catchUpLimit);
        } catch {
          return this.#enterUnavailable();
        }
        if (this.#epoch !== startEpoch) return this.#currentResult();
        if (res.ok) {
          missingRetries = 0;
          if (!res.hasMore) {
            // Confirm store didn't move to another gen/off while catching up.
            const after = await this.kernel.vecMeta();
            if (this.#epoch !== startEpoch) return this.#currentResult();
            if (after.model === null) {
              this.clear();
              return { ok: true, state: "off", index: null };
            }
            if (after.gen !== meta.gen) {
              meta = after;
              needReload = true;
              break;
            }
            this.#backoffStreak = 0;
            this.#retryAtMs = null;
            this.#state = "ready";
            return { ok: true, state: "ready", index: idx };
          }
          continue;
        }

        if (res.reason === "oom") {
          this.markOom(meta.gen);
          return { ok: false, state: "oom", retryAtMs: null };
        }
        if (res.reason === "off") {
          this.clear();
          return { ok: true, state: "off", index: null };
        }
        if (res.reason === "missing_rows") {
          if (missingRetries < this.maxMissingRowsRetries) {
            missingRetries++;
            retryMissing = true;
            break;
          }
          // Persistent missing_rows falls back to one bounded reload (capped by maxReloadAttempts).
          needReload = true;
          break;
        }
        if (res.reason === "reload_required" || res.reason === "loading") {
          needReload = true;
          break;
        }
      }

      if (retryMissing) {
        await this.#yieldFn();
        continue;
      }

      if (needReload) {
        if (reloadAttempts >= this.maxReloadAttempts) {
          return this.#enterUnavailable();
        }
        reloadAttempts++;
        const latest = await this.kernel.vecMeta();
        if (this.#epoch !== startEpoch) return this.#currentResult();
        if (latest.model === null) {
          this.clear();
          return { ok: true, state: "off", index: null };
        }
        meta = latest;
        const loaded = await this.#reload(meta, startEpoch);
        if (this.#epoch !== startEpoch) return this.#currentResult();
        if (loaded === "oom") {
          this.markOom(meta.gen);
          return { ok: false, state: "oom", retryAtMs: null };
        }
        if (loaded === "off") {
          this.clear();
          return { ok: true, state: "off", index: null };
        }
        if (loaded === "gen_changed") {
          continue;
        }
        if (loaded === "error") {
          return this.#enterUnavailable();
        }
        continue;
      }

      // Exceeded maxCatchUpPages without finishing.
      return this.#enterUnavailable();
    }

    return this.#currentResult();
  }

  async #reload(meta: VecConfigState, startEpoch: number): Promise<"ok" | "oom" | "off" | "gen_changed" | "error"> {
    if (meta.model === null) return "off";
    if (!this.#scanResolved && this.#resolveScan !== undefined) {
      this.scan = this.#resolveScan();
      this.#scanResolved = true;
    }
    const dim = meta.model.dim;
    const gen = meta.gen;
    const startSeq = meta.seq;
    const fresh = new VectorIndex({
      gen,
      dim,
      maxBytes: this.maxBytes,
      scan: this.scan,
      yieldFn: this.#yieldFn,
    });
    fresh.beginLoad(startSeq);
    this.#state = "loading";

    let cursor = null;
    let pendingAtomId: string | null = null;
    let pendingEntries: VectorEntryInput[] = [];

    const flushPending = (): boolean => {
      if (pendingAtomId === null) return true;
      const res = fresh.upsertAtom(pendingAtomId, gen, startSeq, pendingEntries);
      pendingAtomId = null;
      pendingEntries = [];
      if (!res.ok) {
        if (res.reason === "oom") return false;
        return true;
      }
      return true;
    };

    try {
      while (true) {
        if (this.#epoch !== startEpoch) {
          fresh.clear();
          return "off";
        }
        const page = await this.kernel.vecReadSlice(gen, cursor, this.sliceLimit);
        if (this.#epoch !== startEpoch) {
          fresh.clear();
          return "off";
        }
        for (const r of page.rows) {
          const unpacked = unpackQuantizedVec(r.vec, dim);
          if (unpacked === null) continue;
          if (pendingAtomId !== null && r.atomId !== pendingAtomId) {
            if (!flushPending()) {
              fresh.clear();
              return "oom";
            }
          }
          pendingAtomId = r.atomId;
          pendingEntries.push({
            chunkIdx: r.chunkNo,
            kind: r.kind,
            values: unpacked.values,
            scale: unpacked.scale,
          });
        }
        if (!page.more) break;
        cursor = page.next;
        await this.#yieldFn();
      }
      if (!flushPending()) {
        fresh.clear();
        return "oom";
      }
    } catch {
      fresh.clear();
      return "error";
    }

    const afterMeta = await this.kernel.vecMeta();
    if (this.#epoch !== startEpoch) {
      fresh.clear();
      return "off";
    }
    if (afterMeta.model === null) {
      fresh.clear();
      return "off";
    }
    if (afterMeta.gen !== gen) {
      fresh.clear();
      return "gen_changed";
    }

    if (this.#index !== null) {
      this.#index.clear();
    }
    fresh.finishLoad();
    this.#index = fresh;
    this.#state = "behind";
    return "ok";
  }

  #makeCatchUpSource(gen: number): VecCatchUpSource {
    return {
      currentSeq: async () => (await this.kernel.vecMeta()).seq,
      floor: async () => (await this.kernel.vecMeta()).floor,
      readStateSince: (afterSeq, limit) => this.kernel.vecReadStateSince(afterSeq, limit),
      readAtomRows: async (atomIds, reqGen) => {
        const out = new Map<string, VectorEntryInput[]>();
        if (reqGen !== gen) return out;
        const raw = await this.kernel.vecReadAtomRows(atomIds, reqGen);
        const dim = this.#index?.dim ?? 0;
        for (const [atomId, rows] of raw) {
          const entries: VectorEntryInput[] = [];
          for (const r of rows) {
            const unpacked = unpackQuantizedVec(r.vec, dim);
            if (unpacked === null) continue;
            entries.push({
              chunkIdx: r.chunkNo,
              kind: r.kind,
              values: unpacked.values,
              scale: unpacked.scale,
            });
          }
          out.set(atomId, entries);
        }
        return out;
      },
    };
  }

  #enterUnavailable(): Extract<VecSyncResult, { ok: false }> {
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.min(this.#backoffStreak, 6));
    this.#backoffStreak++;
    this.#retryAtMs = this.#now() + delay;
    this.#state = "unavailable";
    return { ok: false, state: "unavailable", retryAtMs: this.#retryAtMs };
  }

  #currentResult(): VecSyncResult {
    if (this.#state === "model_changed") return { ok: false, state: "model_changed", retryAtMs: null };
    if (this.#state === "oom") return { ok: false, state: "oom", retryAtMs: null };
    if (this.#state === "unavailable") return { ok: false, state: "unavailable", retryAtMs: this.#retryAtMs };
    if (this.#state === "ready" && this.#index !== null) return { ok: true, state: "ready", index: this.#index };
    return { ok: true, state: "off", index: null };
  }
}

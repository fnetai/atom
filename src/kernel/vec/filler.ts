// SM6, SM7, SM8b, SM8c, SM9, SM10, SM12, DI14: background vector filler worker.
//
// - Event-driven via `kernel.onVecQueued()` (never fires while meaning is off; zero `onCommit`
//   or `onTypeChange` listeners attached).
// - Zero polling timers when idle on SQLite (`DI14`). PostgreSQL keeps one slow look per ~60 s
//   (with jitter) ONLY while a model is known to be set, to pick up dead-replica leases and notice
//   `vec_gen`/off changes made by another replica.
// - Checks `kernel.vecReadEligible()` right before extracting/sending any text (returns live `gen`
//   and `enabled` in the same read so off on another replica halts sends immediately).
// - Reuses existing same-`gen` vectors by `(kind, input_hash)` before calling the embedder, and
//   keeps `chunk_no` stable as a name (not an order), assigning the lowest free integer to new
//   passages so inserting a paragraph at the top embeds 1 passage and writes 1 row.
// - Bad notes vs embedder down: `PROBE_SENTENCE`-gated bisection; server/transport/5xx/timeout
//   trips a global exponential backoff breaker with 0 text strikes; `dim`/`probe_vec` mismatch
//   stops in `"model_changed"` (no backoff loop, no `gen` bump); refused passages take strikes
//   (keyed by hash, zero raw text retained), and a note with all passages refused stays parked in
//   `vec_queue` with `retry_at = now + 24 h` (reset automatically by the next save).
// - Queue-filling backfill runs to completion first (`"preparing"` with no numbers while
//   `fillAfter !== null`), then `status()` reports `total = max(ready, ready + pending)` + `parked`
//   from `vecQueueCounts()` cached for `statsCacheMs` (default 5 s).

import type { Id } from "../../../contract/model";
import type { Kernel } from "../kernel";
import { cutPassages, PASSAGE_TEXT_BYTES_MAX, type PassageKind } from "../passages";
import { cutUtf8, MARKDOWN_FILE_TYPE_URN, projectFieldsText } from "../text";
import {
  bytesToHex,
  VEC_BACKFILL_BATCH,
  VEC_CHUNK_NO_MAX,
  VEC_CLAIM_LEASE_MS,
  VEC_DRAIN_LIMIT,
  VEC_PARK_MS,
  VEC_QUIET_MS,
  type VecEligibleAtom,
  type VecModelState,
  type VecQueueCounts,
  type VecRowInput,
  type VecRowRecord,
} from "../vec-store";
import { embedBatchBisected } from "./bisect";
import { embedOnce, FILLER_TIMEOUT_MS, type EmbedderEndpoint, type EmbedderError } from "./embedder";
import { EmbedQueueError, FairEmbedQueue } from "./embed-queue";
import { applyModelPrefix, PROBE_SENTENCE, resolveModelSpec, type ResolvedModel } from "./models";
import { isProbeMatch, packQuantizedVec, PROBE_MIN_COSINE, quantizeInt8 } from "./quantize";
import { VecSync, type VecSyncState } from "./sync";

export type VecFillerState = "off" | "preparing" | "on" | "unavailable" | "model_changed" | "oom";

export interface VecFillerStatus {
  readonly state: VecFillerState;
  readonly gen: number;
  readonly ready: number | null;
  readonly total: number | null;
  readonly parked: number;
  readonly byteSize: number;
  readonly maxBytes: number | null;
  readonly lastErrorKind: EmbedderError["kind"] | "dim_mismatch" | "probe_mismatch" | null;
  readonly lastErrorStatus: number | null;
  readonly hasTimer: boolean;
}

export interface ChunkCandidate {
  readonly kind: PassageKind;
  readonly pathKey: string;
  readonly startU16: number;
  readonly endU16: number;
  readonly headingU16: number;
  readonly embeddedInput: string;
  readonly contentHash: Uint8Array;
  readonly inputHash: Uint8Array;
  readonly inputKey: string;
}

export interface AssignedChunks {
  /** Rows already embedded in the same `gen` with matching `(kind, input_hash)` and dim. */
  readonly reused: readonly VecRowInput[];
  /** New chunks that must be sent to the embedder, each assigned a stable lowest-free `chunkNo`. */
  readonly missing: readonly (ChunkCandidate & { readonly chunkNo: number })[];
}

export type ProbeCheckResult =
  | { readonly status: "ok"; readonly digest: string | null }
  | { readonly status: "unreachable"; readonly error: EmbedderError }
  | { readonly status: "model_changed"; readonly reason: "dim_mismatch" | "probe_mismatch" };

export interface VecFillerOptions {
  readonly kernel: Kernel;
  readonly endpoint: EmbedderEndpoint | (() => EmbedderEndpoint | null);
  readonly sync?: VecSync;
  readonly queue?: FairEmbedQueue;
  readonly quietMs?: number;
  readonly leaseMs?: number;
  readonly claimBatchSize?: number;
  readonly embedBatchSize?: number;
  readonly embedTimeoutMs?: number;
  readonly backfillBatchSize?: number;
  readonly drainBatchSize?: number;
  readonly noteRestMs?: number;
  readonly noteRestBusyMs?: number;
  readonly backfillRestMs?: number;
  /** PostgreSQL-only slow look period in ms (default `60_000`; ignored on SQLite). */
  readonly pgSlowPollMs?: number;
  readonly pgSlowPollJitter?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly parkMs?: number;
  readonly maxStrikes?: number;
  readonly refusalRetryMs?: number;
  readonly statsCacheMs?: number;
  readonly probeOnStart?: boolean;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onStatusChange?: (status: VecFillerStatus) => void;
}

const MAX_STRIKE_ENTRIES = 10_000;
const DEFAULT_CLAIM_BATCH = 8;
const DEFAULT_EMBED_BATCH = 16;
const DEFAULT_NOTE_REST_MS = 50;
const DEFAULT_NOTE_REST_BUSY_MS = 250;
const DEFAULT_BACKFILL_REST_MS = 20;
const DEFAULT_PG_SLOW_POLL_MS = 60_000;
const DEFAULT_PG_SLOW_POLL_JITTER = 0.15;
const DEFAULT_BASE_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_MAX_STRIKES = 3;
const DEFAULT_STATS_CACHE_MS = 5_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Computes a deterministic 32-byte SHA-256 digest of UTF-8 text. */
export function sha256Bytes(text: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher("sha256").update(text).digest());
}

/** Deterministic prefix identifier recorded in `store['vec_model'].prefix_id`. */
export function computePrefixId(resolved: Pick<ResolvedModel, "queryPrefix" | "docPrefix">): string {
  if (resolved.queryPrefix.length === 0 && resolved.docPrefix.length === 0) return "none";
  return bytesToHex(sha256Bytes(`${resolved.queryPrefix}\0${resolved.docPrefix}`)).slice(0, 16);
}

/** Canonical embedded input string (includes title/heading and model `docPrefix` so renames/prefix changes update `input_hash`). */
export function buildEmbeddedInput(parts: {
  readonly atomName: string;
  readonly heading: string;
  readonly text: string;
  readonly docPrefix: string;
}): string {
  const sections: string[] = [];
  if (parts.atomName.length > 0) sections.push(parts.atomName);
  if (parts.heading.length > 0) sections.push(parts.heading);
  sections.push(parts.text);
  const body = sections.join("\n\n");
  return parts.docPrefix.length > 0 ? `${parts.docPrefix}${body}` : body;
}

function readFieldValue(doc: Record<string, unknown>, parts: readonly string[]): unknown {
  let cur: unknown = doc;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Extracts bounded passages and frontmatter `queries:` from an eligible atom along its `SR4`
 * `search: true` paths, sharing the `64 KiB` UTF-8 ceiling and deduplicating by `(kind, input_hash)`.
 */
export function extractAtomChunks(atom: VecEligibleAtom, resolved: Pick<ResolvedModel, "docPrefix">): ChunkCandidate[] {
  const out: ChunkCandidate[] = [];
  const seenKeys = new Set<string>();
  const isMarkdown = atom.urn === MARKDOWN_FILE_TYPE_URN;
  let remainingBytes = PASSAGE_TEXT_BYTES_MAX;

  for (const path of atom.paths) {
    if (remainingBytes <= 0 || out.length > VEC_CHUNK_NO_MAX) break;
    const rawValue = readFieldValue(atom.doc as Record<string, unknown>, path.parts);
    if (rawValue === undefined) continue;

    let fieldText = "";
    if (path.kind === "string") {
      if (typeof rawValue === "string" && rawValue.length > 0) fieldText = rawValue;
    } else if (path.kind === "fields") {
      fieldText = projectFieldsText(rawValue);
    } else if (Array.isArray(rawValue)) {
      const lines: string[] = [];
      for (const item of rawValue) {
        if (typeof item === "string" && item.length > 0) lines.push(item);
      }
      if (lines.length > 0) fieldText = lines.join("\n");
    }
    if (fieldText.length === 0) continue;

    const bounded = cutUtf8(fieldText, remainingBytes);
    if (bounded.length === 0) continue;
    remainingBytes -= Buffer.byteLength(bounded, "utf8");
    if (remainingBytes > 0) remainingBytes -= 2; // separator budget matching extractTextWithMarkdown

    const cut = cutPassages(bounded, {
      markdown: isMarkdown && path.name === "text",
      maxBytes: PASSAGE_TEXT_BYTES_MAX,
    });

    for (const q of cut.questions) {
      if (out.length > VEC_CHUNK_NO_MAX) break;
      const embeddedInput = buildEmbeddedInput({
        atomName: atom.name,
        heading: "",
        text: q.text,
        docPrefix: resolved.docPrefix,
      });
      const inputHash = sha256Bytes(embeddedInput);
      const inputKey = `question:${bytesToHex(inputHash)}`;
      if (seenKeys.has(inputKey)) continue;
      seenKeys.add(inputKey);
      out.push({
        kind: "question",
        pathKey: path.name,
        startU16: q.startU16,
        endU16: q.endU16,
        headingU16: -1,
        embeddedInput,
        contentHash: new Uint8Array(q.contentHash),
        inputHash,
        inputKey,
      });
    }

    for (const p of cut.passages) {
      if (out.length > VEC_CHUNK_NO_MAX) break;
      const embeddedInput = buildEmbeddedInput({
        atomName: atom.name,
        heading: p.heading,
        text: p.text,
        docPrefix: resolved.docPrefix,
      });
      const inputHash = sha256Bytes(embeddedInput);
      const inputKey = `passage:${bytesToHex(inputHash)}`;
      if (seenKeys.has(inputKey)) continue;
      seenKeys.add(inputKey);
      out.push({
        kind: "passage",
        pathKey: path.name,
        startU16: p.startU16,
        endU16: p.endU16,
        headingU16: p.headingU16,
        embeddedInput,
        contentHash: new Uint8Array(p.contentHash),
        inputHash,
        inputKey,
      });
    }
  }

  return out;
}

/**
 * SM6: reuses existing same-`gen` vectors matched by `(kind, input_hash)` (keeping their existing
 * `chunk_no` unchanged as a name, not an order) and assigns the lowest free integer `chunk_no` to
 * new passages so a top-insert embeds only the added passage and writes only that row.
 */
export function assignChunkNosAndReuse(
  candidates: readonly ChunkCandidate[],
  existingRows: readonly VecRowRecord[],
  gen: number,
  expectedVecBytes: number,
): AssignedChunks {
  const existingByKey = new Map<string, VecRowRecord>();
  for (const row of existingRows) {
    if (row.gen !== gen || row.vec.byteLength !== expectedVecBytes) continue;
    existingByKey.set(`${row.kind}:${bytesToHex(row.inputHash)}`, row);
  }

  const usedChunkNos = new Set<number>();
  const reused: VecRowInput[] = [];
  const unmatched: ChunkCandidate[] = [];

  for (const c of candidates) {
    const hit = existingByKey.get(c.inputKey);
    if (hit !== undefined && !usedChunkNos.has(hit.chunkNo)) {
      usedChunkNos.add(hit.chunkNo);
      reused.push({
        chunkNo: hit.chunkNo,
        kind: c.kind,
        pathKey: c.pathKey,
        startU16: c.startU16,
        endU16: c.endU16,
        headingU16: c.headingU16,
        vec: hit.vec,
        contentHash: c.contentHash,
        inputHash: c.inputHash,
      });
    } else {
      unmatched.push(c);
    }
  }

  let nextChunk = 0;
  const missing: (ChunkCandidate & { readonly chunkNo: number })[] = [];
  for (const c of unmatched) {
    while (usedChunkNos.has(nextChunk)) nextChunk++;
    if (nextChunk > VEC_CHUNK_NO_MAX) break;
    usedChunkNos.add(nextChunk);
    missing.push({ ...c, chunkNo: nextChunk });
    nextChunk++;
  }

  return { reused, missing };
}

/** SM9: probes `PROBE_SENTENCE` by cosine similarity (`< 0.99` -> `model_changed`, unreachable -> no `gen` bump). */
export async function checkProbeVec(
  endpoint: EmbedderEndpoint,
  model: VecModelState,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<ProbeCheckResult> {
  const res = await embedOnce(
    { ...endpoint, model: model.model_id, expectedDim: model.dim },
    [PROBE_SENTENCE],
    { timeoutMs: options?.timeoutMs ?? FILLER_TIMEOUT_MS, signal: options?.signal },
  );
  if (!res.ok) {
    if (res.error.kind === "dim_mismatch") {
      return { status: "model_changed", reason: "dim_mismatch" };
    }
    return { status: "unreachable", error: res.error };
  }
  if (res.dim !== model.dim) {
    return { status: "model_changed", reason: "dim_mismatch" };
  }
  if (!isProbeMatch(res.vectors[0]!, model.probe_vec, PROBE_MIN_COSINE)) {
    return { status: "model_changed", reason: "probe_mismatch" };
  }
  return { status: "ok", digest: res.digest };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) return Promise.resolve(!signal.aborted);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.min(ms, MAX_TIMEOUT_MS));
    if (typeof timer.unref === "function") timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class VecFiller {
  readonly kernel: Kernel;
  readonly sync: VecSync;
  readonly queue: FairEmbedQueue;
  readonly quietMs: number;
  readonly leaseMs: number;
  readonly claimBatchSize: number;
  readonly embedBatchSize: number;
  readonly embedTimeoutMs: number;
  readonly backfillBatchSize: number;
  readonly drainBatchSize: number;
  readonly noteRestMs: number;
  readonly noteRestBusyMs: number;
  readonly backfillRestMs: number;
  readonly pgSlowPollMs: number;
  readonly pgSlowPollJitter: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly parkMs: number;
  readonly maxStrikes: number;
  readonly refusalRetryMs: number;
  readonly statsCacheMs: number;
  readonly probeOnStart: boolean;

  readonly #endpoint: () => EmbedderEndpoint | null;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onStatusChange?: (status: VecFillerStatus) => void;

  #unsubQueued: (() => void) | null = null;
  #running = false;
  #closed = false;
  #wakePending = false;
  #loopPromise: Promise<void> | null = null;
  #abort: AbortController | null = null;
  #wakeTimer: ReturnType<typeof setTimeout> | null = null;
  #wakeTimerAt: number | null = null;

  #activeGen: number | null = null;
  #knownModelOn = false;
  #probeCheckedForGen: number | null = null;
  #drainedUpToGen = -1;
  #fillAfterActive = false;

  #state: VecFillerState = "off";
  #ramExceeded = false;
  #modelChangedGen: number | null = null;
  #lastErrorKind: VecFillerStatus["lastErrorKind"] = null;
  #lastErrorStatus: number | null = null;

  #breakerStreak = 0;
  #breakerUntilMs = 0;

  // Bounded strike map keyed by `${kind}:${inputHashHex}` — zero raw text retained.
  readonly #strikes = new Map<string, number>();

  #cachedCounts: VecQueueCounts = { pending: 0, parked: 0 };
  #cachedCountsAt = -Infinity;

  constructor(options: VecFillerOptions) {
    this.kernel = options.kernel;
    const ep = options.endpoint;
    this.#endpoint = typeof ep === "function" ? ep : () => ep;
    this.sync = options.sync ?? new VecSync({ kernel: options.kernel, now: options.now });
    this.queue = options.queue ?? new FairEmbedQueue({ now: options.now });
    this.quietMs = Math.max(0, Math.floor(options.quietMs ?? VEC_QUIET_MS));
    this.leaseMs = Math.max(1, Math.floor(options.leaseMs ?? VEC_CLAIM_LEASE_MS));
    this.claimBatchSize = Math.max(1, options.claimBatchSize ?? DEFAULT_CLAIM_BATCH);
    this.embedBatchSize = Math.max(1, options.embedBatchSize ?? DEFAULT_EMBED_BATCH);
    this.embedTimeoutMs = Math.max(1, options.embedTimeoutMs ?? FILLER_TIMEOUT_MS);
    this.backfillBatchSize = Math.min(Math.max(1, options.backfillBatchSize ?? VEC_BACKFILL_BATCH), VEC_BACKFILL_BATCH);
    this.drainBatchSize = Math.min(Math.max(1, options.drainBatchSize ?? VEC_DRAIN_LIMIT), VEC_DRAIN_LIMIT);
    this.noteRestMs = Math.max(0, options.noteRestMs ?? DEFAULT_NOTE_REST_MS);
    this.noteRestBusyMs = Math.max(0, options.noteRestBusyMs ?? DEFAULT_NOTE_REST_BUSY_MS);
    this.backfillRestMs = Math.max(0, options.backfillRestMs ?? DEFAULT_BACKFILL_REST_MS);
    this.pgSlowPollMs = Math.max(0, options.pgSlowPollMs ?? DEFAULT_PG_SLOW_POLL_MS);
    this.pgSlowPollJitter = Math.max(0, Math.min(0.5, options.pgSlowPollJitter ?? DEFAULT_PG_SLOW_POLL_JITTER));
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.parkMs = Math.max(1, options.parkMs ?? VEC_PARK_MS);
    this.maxStrikes = Math.max(1, options.maxStrikes ?? DEFAULT_MAX_STRIKES);
    this.refusalRetryMs = Math.max(0, options.refusalRetryMs ?? this.baseBackoffMs);
    this.statsCacheMs = Math.max(0, options.statsCacheMs ?? DEFAULT_STATS_CACHE_MS);
    this.probeOnStart = options.probeOnStart ?? true;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#onStatusChange = options.onStatusChange;
  }

  get state(): VecFillerState {
    return this.#state;
  }

  get hasTimer(): boolean {
    return this.#wakeTimer !== null;
  }

  get syncState(): VecSyncState {
    return this.sync.state;
  }

  /** Subscribes to `kernel.onVecQueued()` (fires only when meaning is on) and performs one startup check. */
  start(): void {
    if (this.#closed || this.#running) return;
    this.#running = true;
    this.#unsubQueued = this.kernel.onVecQueued(() => this.wake());
    this.wake();
  }

  /** Coalesces bursts of commits into a single loop run (zero per-commit `vecNextWakeAt` queries). */
  wake(): void {
    if (this.#closed || !this.#running || this.#ramExceeded) return;
    this.#clearTimer();
    this.#wakePending = true;
    if (this.#loopPromise === null) {
      const p = this.#runLoop().finally(() => {
        this.#loopPromise = null;
        if (this.#wakePending && this.#running && !this.#closed && !this.#ramExceeded) {
          this.wake();
        }
      });
      this.#loopPromise = p;
    }
  }

  /**
   * Called after `vecSetModel(model)` (or external config change). Turning off aborts in-flight
   * HTTP immediately, clears RAM, clears any timer, and drains old generations in bounded batches.
   */
  notifyModelChanged(model: VecModelState | null): void {
    if (this.#closed) return;
    this.#cachedCountsAt = -Infinity;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#breakerStreak = 0;
    this.#breakerUntilMs = 0;
    this.#modelChangedGen = null;
    this.#probeCheckedForGen = null;
    this.#strikes.clear();
    if (model === null) {
      this.#knownModelOn = false;
      this.#fillAfterActive = false;
      this.#clearTimer();
      this.#abortInFlight();
      this.sync.clear();
      this.#setState("off");
      if (this.#running) this.wake();
    } else {
      this.#knownModelOn = true;
      this.#fillAfterActive = true;
      this.#setState("preparing");
      if (this.#running) this.wake();
    }
  }

  /** SM10: immediately drops RAM, aborts in-flight work, clears timers, and halts when over memory cap. */
  setMemoryExceeded(exceeded: boolean): void {
    this.#ramExceeded = exceeded;
    if (exceeded) {
      this.#clearTimer();
      this.#abortInFlight();
      this.sync.markOom(this.#activeGen ?? 0);
      this.#setState("oom");
    } else if (this.#running && !this.#closed) {
      this.#setState("off");
      this.wake();
    }
  }

  /** Waits for the current cycle (if any) to settle without stopping the worker. */
  async idle(): Promise<void> {
    while (this.#loopPromise !== null) {
      await this.#loopPromise;
    }
  }

  /** Stops the worker cleanly: detaches listener, aborts in-flight HTTP, clears timer, awaits exit. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#running = false;
    this.#wakePending = false;
    if (this.#unsubQueued !== null) {
      this.#unsubQueued();
      this.#unsubQueued = null;
    }
    this.#clearTimer();
    this.#abortInFlight();
    while (this.#loopPromise !== null) {
      await this.#loopPromise;
    }
  }

  /**
   * Settings snapshot without full-table `COUNT(*)`:
   * - While `fillAfter !== null`: `"preparing"` with `ready: null, total: null` (no estimates).
   * - Once `fillAfter === null`: reads `vecQueueCounts()` at most once per `statsCacheMs` (default 5 s)
   *   and returns `total = max(ready, ready + pending)` plus `parked`.
   */
  async status(nowMs = this.#now()): Promise<VecFillerStatus> {
    const syncStatus = this.sync.status();
    const base = {
      gen: this.#activeGen ?? syncStatus.gen,
      byteSize: syncStatus.byteSize,
      maxBytes: syncStatus.maxBytes,
      lastErrorKind: this.#lastErrorKind,
      lastErrorStatus: this.#lastErrorStatus,
      hasTimer: this.#wakeTimer !== null,
    };

    if (this.#state === "off" || this.#state === "model_changed" || this.#state === "oom" || this.#state === "unavailable") {
      return { state: this.#state, ready: null, total: null, parked: 0, ...base };
    }
    if (this.#fillAfterActive) {
      return { state: "preparing", ready: null, total: null, parked: 0, ...base };
    }
    if (nowMs - this.#cachedCountsAt >= this.statsCacheMs) {
      this.#cachedCounts = await this.kernel.vecQueueCounts(nowMs);
      this.#cachedCountsAt = nowMs;
    }
    const ready = syncStatus.internedAtoms;
    const total = Math.max(ready, ready + this.#cachedCounts.pending);
    const derived: VecFillerState = this.#cachedCounts.pending > 0 ? "preparing" : "on";
    return { state: derived, ready, total, parked: this.#cachedCounts.parked, ...base };
  }

  #setState(next: VecFillerState): void {
    if (this.#state === next) return;
    this.#state = next;
    if (this.#onStatusChange) {
      const s = this.sync.status();
      this.#onStatusChange({
        state: next,
        gen: this.#activeGen ?? s.gen,
        ready: null,
        total: null,
        parked: 0,
        byteSize: s.byteSize,
        maxBytes: s.maxBytes,
        lastErrorKind: this.#lastErrorKind,
        lastErrorStatus: this.#lastErrorStatus,
        hasTimer: this.#wakeTimer !== null,
      });
    }
  }

  #clearTimer(): void {
    if (this.#wakeTimer !== null) {
      clearTimeout(this.#wakeTimer);
      this.#wakeTimer = null;
      this.#wakeTimerAt = null;
    }
  }

  #scheduleAt(targetAtMs: number): void {
    if (this.#closed || !this.#running || this.#ramExceeded) return;
    const now = this.#now();
    const clampedAt = Math.max(now + 1, Math.floor(targetAtMs));
    if (this.#wakeTimer !== null && this.#wakeTimerAt !== null && this.#wakeTimerAt <= clampedAt) {
      return;
    }
    this.#clearTimer();
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, clampedAt - now));
    this.#wakeTimerAt = clampedAt;
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = null;
      this.#wakeTimerAt = null;
      this.wake();
    }, delay);
    if (typeof this.#wakeTimer.unref === "function") this.#wakeTimer.unref();
  }

  #pgSlowPollTarget(now: number): number | null {
    if (this.kernel.storeKind !== "postgres" || !this.#knownModelOn || this.pgSlowPollMs <= 0) return null;
    const factor = 1 + (this.#random() * 2 - 1) * this.pgSlowPollJitter;
    return now + Math.max(1, Math.round(this.pgSlowPollMs * factor));
  }

  #abortInFlight(): void {
    if (this.#abort !== null) {
      this.#abort.abort();
      this.#abort = null;
    }
  }

  #recordStrike(key: string): number {
    if (!this.#strikes.has(key) && this.#strikes.size >= MAX_STRIKE_ENTRIES) {
      const oldest = this.#strikes.keys().next().value;
      if (oldest !== undefined) this.#strikes.delete(oldest);
    }
    const next = (this.#strikes.get(key) ?? 0) + 1;
    this.#strikes.set(key, next);
    return next;
  }

  #tripBreaker(err: EmbedderError, now: number): number {
    this.#lastErrorKind = err.kind;
    this.#lastErrorStatus = err.status ?? null;
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.min(this.#breakerStreak, 6));
    this.#breakerStreak++;
    const waitMs = err.retryAfterMs !== undefined ? Math.max(exp, err.retryAfterMs) : exp;
    const cappedWait = Math.min(this.maxBackoffMs, waitMs);
    this.#breakerUntilMs = Math.max(this.#breakerUntilMs, now + cappedWait);
    this.#setState("unavailable");
    return cappedWait;
  }

  #enterModelChanged(gen: number, reason: "dim_mismatch" | "probe_mismatch"): void {
    this.#modelChangedGen = gen;
    this.#knownModelOn = false;
    this.#fillAfterActive = false;
    this.#lastErrorKind = reason;
    this.#lastErrorStatus = null;
    this.#clearTimer();
    this.sync.markModelChanged(gen);
    this.#setState("model_changed");
  }

  async #runLoop(): Promise<void> {
    const controller = new AbortController();
    this.#abort = controller;
    try {
      while (this.#running && !this.#closed && !this.#ramExceeded && !controller.signal.aborted) {
        this.#wakePending = false;
        const result = await this.#runOneTurn(controller.signal);
        if (result === "stop") break;
        if (result === "continue") continue;
      }
    } finally {
      if (this.#abort === controller) this.#abort = null;
    }
  }

  async #runOneTurn(signal: AbortSignal): Promise<"continue" | "stop"> {
    const meta = await this.kernel.vecMeta();
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

    // Meaning is off: clear RAM, disarm slow poll, drain old-gen rows in bounded batches, then stop with 0 timers.
    if (meta.model === null) {
      this.#knownModelOn = false;
      this.#fillAfterActive = false;
      this.#activeGen = meta.gen;
      this.#clearTimer();
      this.sync.clear();
      if (meta.gen > 0 && this.#drainedUpToGen < meta.gen) {
        const drain = await this.kernel.vecDrainOldGen(meta.gen, this.drainBatchSize);
        if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
        if (drain.more) {
          this.#setState("off");
          const ok = await sleepAbortable(this.backfillRestMs, signal);
          return ok ? "continue" : "stop";
        }
        this.#drainedUpToGen = meta.gen;
      }
      this.#setState("off");
      return "stop";
    }

    // Active model present.
    this.#knownModelOn = true;
    this.#fillAfterActive = meta.fillAfter !== null;
    if (this.#activeGen !== meta.gen) {
      this.#activeGen = meta.gen;
      this.#probeCheckedForGen = null;
      this.#breakerStreak = 0;
      this.#breakerUntilMs = 0;
      if (this.#modelChangedGen !== null && this.#modelChangedGen !== meta.gen) {
        this.#modelChangedGen = null;
      }
    }
    if (this.#modelChangedGen === meta.gen) {
      this.#knownModelOn = false;
      this.#clearTimer();
      this.#setState("model_changed");
      return "stop";
    }

    const now = this.#now();
    if (now < this.#breakerUntilMs) {
      this.#scheduleNextIdle(now, meta.gen, this.#breakerUntilMs);
      return "stop";
    }

    const baseEndpoint = this.#endpoint();
    if (baseEndpoint === null) {
      this.#lastErrorKind = "invalid_endpoint";
      this.#lastErrorStatus = null;
      this.#setState("unavailable");
      return "stop";
    }

    // Optional startup/new-gen probe_vec cosine drift check (unreachable never bumps gen).
    if (this.probeOnStart && this.#probeCheckedForGen !== meta.gen) {
      const probe = await checkProbeVec(baseEndpoint, meta.model, {
        timeoutMs: this.embedTimeoutMs,
        signal,
      });
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (probe.status === "model_changed") {
        this.#enterModelChanged(meta.gen, probe.reason);
        return "stop";
      }
      if (probe.status === "unreachable") {
        const waitMs = this.#tripBreaker(probe.error, this.#now());
        this.#scheduleNextIdle(this.#now(), meta.gen, this.#now() + waitMs);
        return "stop";
      }
      this.#probeCheckedForGen = meta.gen;
    }

    // Drain any old-generation rows (bounded <= 2,000 rows/tx).
    if (meta.gen > 0 && this.#drainedUpToGen < meta.gen) {
      const drain = await this.kernel.vecDrainOldGen(meta.gen, this.drainBatchSize);
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (drain.more) {
        const ok = await sleepAbortable(this.backfillRestMs, signal);
        return ok ? "continue" : "stop";
      }
      this.#drainedUpToGen = meta.gen;
    }

    // Priority 1: run queue-filling backfill to completion first (fast batch writes, seconds even
    // for 100k notes) so Settings only reports `y = ready + rows in vec_queue` once filled.
    // Fresh saves still embed ahead of older backfilled notes via `updated_at DESC, atom_id ASC`.
    if (meta.fillAfter !== null) {
      this.#fillAfterActive = true;
      this.#setState("preparing");
      const bf = await this.kernel.vecAdvanceBackfill(this.backfillBatchSize);
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      this.#fillAfterActive = !bf.done;
      if (!bf.done) {
        const ok = await sleepAbortable(this.backfillRestMs, signal);
        return ok ? "continue" : "stop";
      }
      // Fall through to claim queued notes now that backfill cursor finished.
    } else {
      this.#fillAfterActive = false;
    }

    // Priority 2: fresh saves and due retries from `vec_queue`.
    const claimed = await this.kernel.vecClaimQueue({
      nowMs: this.#now(),
      quietMs: this.quietMs,
      leaseMs: this.leaseMs,
      limit: this.claimBatchSize,
    });
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

    if (claimed.length > 0) {
      this.#setState("preparing");
      // Authoritative eligibility + live `gen`/`enabled` check in ONE read before any text leaves the kernel.
      const eligible = await this.kernel.vecReadEligible(claimed.map(c => c.atomId));
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (!eligible.enabled) {
        this.#knownModelOn = false;
        this.#fillAfterActive = false;
        this.sync.clear();
        this.#clearTimer();
        this.#setState("off");
        return "stop";
      }
      if (eligible.gen !== meta.gen) {
        return "continue";
      }

      const resolved = resolveModelSpec(meta.model.model_id);
      const endpoint: EmbedderEndpoint = {
        ...baseEndpoint,
        model: meta.model.model_id,
        expectedDim: meta.model.dim,
      };
      const expectedBytes = meta.model.dim + 4;

      const eligibleIds = [...eligible.atoms.keys()];
      const existingByAtom =
        eligibleIds.length > 0 ? await this.kernel.vecReadAtomRows(eligibleIds, meta.gen) : new Map<Id, VecRowRecord[]>();
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

      for (let i = 0; i < claimed.length; i++) {
        if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
        const item = claimed[i]!;
        const atom = eligible.atoms.get(item.atomId);

        if (atom === undefined) {
          // Kept-out / deleted / non-searchable: clean stale vectors + queue entry without touching the embedder.
          await this.kernel.vecWriteAtom({ atomId: item.atomId, gen: meta.gen, token: item.token, rows: [] });
          continue;
        }

        const outcome = await this.#processAtom(
          item.atomId,
          item.token,
          atom,
          existingByAtom.get(item.atomId) ?? [],
          meta.gen,
          expectedBytes,
          resolved,
          endpoint,
          signal,
        );

        if (outcome === "stop_off") {
          this.#knownModelOn = false;
          this.#fillAfterActive = false;
          this.sync.clear();
          this.#clearTimer();
          this.#setState("off");
          return "stop";
        }
        if (outcome === "stop_gen") {
          return "continue";
        }
        if (outcome === "stop_model_changed") {
          this.#enterModelChanged(meta.gen, "dim_mismatch");
          return "stop";
        }
        if (outcome === "breaker") {
          const retryAt = this.#breakerUntilMs;
          // Release remaining claimed items back to the queue with zero strikes.
          for (let j = i + 1; j < claimed.length; j++) {
            const rest = claimed[j]!;
            await this.kernel.vecFailQueue(rest.atomId, rest.token, retryAt);
          }
          this.#scheduleNextIdle(this.#now(), meta.gen, retryAt);
          return "stop";
        }
        if (outcome === "aborted") {
          return "stop";
        }

        // Rest between notes so interactive traffic on the same machine stays responsive.
        const restMs = this.queue.waitingCount > 0 ? this.noteRestBusyMs : this.noteRestMs;
        if (restMs > 0) {
          const ok = await sleepAbortable(restMs, signal);
          if (!ok) return "stop";
        }
      }

      // Immediately check for more due queue work.
      return "continue";
    }

    // Queue has no due work and backfill is finished: keep RAM index caught up (bounded retries).
    const syncRes = await this.sync.sync();
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
    if (!syncRes.ok) {
      if (syncRes.state === "model_changed") {
        this.#enterModelChanged(meta.gen, "probe_mismatch");
        return "stop";
      }
      if (syncRes.state === "oom") {
        this.#ramExceeded = true;
        this.#clearTimer();
        this.#setState("oom");
        return "stop";
      }
      if (syncRes.state === "unavailable") {
        this.#setState("unavailable");
        this.#scheduleNextIdle(this.#now(), meta.gen, syncRes.retryAtMs);
        return "stop";
      }
    }

    const afterNow = this.#now();
    const nextWake = await this.kernel.vecNextWakeAt(afterNow, this.quietMs);
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

    if (nextWake === null) {
      this.#lastErrorKind = null;
      this.#lastErrorStatus = null;
      this.#setState("on");
    } else {
      this.#setState("preparing");
    }

    // On SQLite with nextWake === null: ZERO timers armed (DI14).
    // On PG while model is known set: ONE slow look timer (~60 s with jitter).
    this.#scheduleNextIdle(afterNow, meta.gen, nextWake);
    return "stop";
  }

  #scheduleNextIdle(now: number, _gen: number, candidateAt: number | null): void {
    const slowAt = this.#pgSlowPollTarget(now);
    let target: number | null = candidateAt;
    if (slowAt !== null && (target === null || slowAt < target)) {
      target = slowAt;
    }
    if (target !== null) {
      this.#scheduleAt(target);
    } else {
      this.#clearTimer();
    }
  }

  async #processAtom(
    atomId: Id,
    token: string,
    atom: VecEligibleAtom,
    existingRows: readonly VecRowRecord[],
    gen: number,
    expectedBytes: number,
    resolved: ResolvedModel,
    endpoint: EmbedderEndpoint,
    signal: AbortSignal,
  ): Promise<"ok" | "stop_off" | "stop_gen" | "stop_model_changed" | "breaker" | "aborted"> {
    const candidates = extractAtomChunks(atom, resolved);
    const { reused, missing } = assignChunkNosAndReuse(candidates, existingRows, gen, expectedBytes);

    const readyRows: VecRowInput[] = reused.slice();
    let hasUnquarantinedRefusal = false;

    const toEmbed = missing.filter(m => (this.#strikes.get(m.inputKey) ?? 0) < this.maxStrikes);

    for (let offset = 0; offset < toEmbed.length; offset += this.embedBatchSize) {
      if (signal.aborted || this.#closed || this.#ramExceeded) return "aborted";
      const batch = toEmbed.slice(offset, offset + this.embedBatchSize);
      const texts = batch.map(b => b.embeddedInput);

      let batchRes;
      try {
        batchRes = await this.queue.enqueue(
          { ownerId: "filler", lane: "filler", timeoutMs: this.embedTimeoutMs, signal },
          (remainingMs, qSignal) =>
            embedBatchBisected(endpoint, texts, { timeoutMs: remainingMs, signal: qSignal }),
        );
      } catch (err) {
        if (signal.aborted || this.#closed || this.#ramExceeded) return "aborted";
        if (err instanceof EmbedQueueError && err.kind === "aborted") return "aborted";
        const retryWait = this.#tripBreaker({ kind: "timeout" }, this.#now());
        await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
        return "breaker";
      }
      if (signal.aborted || this.#closed || this.#ramExceeded) return "aborted";

      if (!batchRes.ok) {
        if (batchRes.error.kind === "aborted") return "aborted";
        if (batchRes.error.kind === "dim_mismatch") return "stop_model_changed";
        const retryWait = this.#tripBreaker(batchRes.error, this.#now());
        await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
        return "breaker";
      }

      if (batchRes.dim !== endpoint.expectedDim) {
        return "stop_model_changed";
      }

      const refusedSet = new Set(batchRes.refusedIndices);
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i]!;
        if (refusedSet.has(i)) {
          const strikes = this.#recordStrike(item.inputKey);
          if (strikes < this.maxStrikes) {
            hasUnquarantinedRefusal = true;
          }
          continue;
        }
        const vec = batchRes.vectors[i];
        if (vec === null || vec === undefined) continue;
        const packed = packQuantizedVec(quantizeInt8(vec));
        readyRows.push({
          chunkNo: item.chunkNo,
          kind: item.kind,
          pathKey: item.pathKey,
          startU16: item.startU16,
          endU16: item.endU16,
          headingU16: item.headingU16,
          vec: packed,
          contentHash: item.contentHash,
          inputHash: item.inputHash,
        });
      }

      if (batchRes.serverFault !== null) {
        if (batchRes.serverFault.kind === "dim_mismatch") return "stop_model_changed";
        const retryWait = this.#tripBreaker(batchRes.serverFault, this.#now());
        await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
        return "breaker";
      }
    }

    // If any refused passage still has strikes left, keep the row in `vec_queue` to retry it.
    if (hasUnquarantinedRefusal) {
      await this.kernel.vecFailQueue(atomId, token, this.#now() + this.refusalRetryMs);
      return "ok";
    }

    // All passages refused/quarantined (nothing valid to write): park in `vec_queue` for 24 h.
    // A new save resets `attempts = 0, retry_at = 0` automatically.
    if (candidates.length > 0 && readyRows.length === 0) {
      await this.kernel.vecFailQueue(atomId, token, this.#now() + this.parkMs);
      return "ok";
    }

    // Successful embed path resets the circuit breaker and clears transient error state.
    this.#breakerStreak = 0;
    this.#breakerUntilMs = 0;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;

    const written = await this.kernel.vecWriteAtom({
      atomId,
      gen,
      token,
      rows: readyRows,
    });
    if (!written.ok) {
      if (written.reason === "off") return "stop_off";
      if (written.reason === "gen_mismatch") return "stop_gen";
      if (written.reason === "dim_mismatch") return "stop_model_changed";
      // "stale_token" or "ineligible": discard cleanly with 0 strikes.
      return "ok";
    }
    this.#cachedCountsAt = -Infinity;
    return "ok";
  }
}

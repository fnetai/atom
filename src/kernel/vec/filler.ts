// SM6, SM7, SM8b, SM8c, SM9, SM10, SM12, DI14: background vector filler worker.
//
// - Event-driven via `kernel.onVecQueued()` (never fires while meaning is off; zero `onCommit`
//   or `onTypeChange` listeners attached). When `quietMs > 0`, saves only ensure a single timer at
//   `now + quietMs` (keeping an earlier one) with zero `vecMeta`/`vecClaimQueue`/`vecNextWakeAt`
//   queries per save.
// - Zero polling timers when idle on SQLite (`DI14`). PostgreSQL keeps one slow look per ~60 s
//   (with jitter) ONLY while a model is known to be set, to pick up dead-replica leases and notice
//   `vec_gen`/off changes made by another replica.
// - Claims ONE note at a time and checks `kernel.vecReadEligible([atomId])` right before EACH
//   embedder request (returns live `gen`, `enabled`, and eligibility in one read so deletes,
//   kept-out moves, or off on another replica halt further sends immediately). Long multi-batch
//   notes renew their claim lease mid-way via `vecFailQueue`; failed renewal means saved anew.
// - Reuses existing same-`gen` vectors by `(kind, input_hash)` before calling the embedder, and
//   keeps `chunk_no` stable as a name (not an order), assigning the lowest free integer to new
//   passages so inserting a paragraph at the top embeds 1 passage and writes 1 row.
// - Loads/syncs the RAM `VectorIndex` BEFORE probing (so questions answer even when the embedder
//   is down) and syncs periodically during the fill so `ready` grows while `total` stays put.
// - Bad notes vs embedder down: `PROBE_SENTENCE`-gated bisection; server/transport/5xx/timeout
//   trips a global exponential backoff breaker with 0 text strikes and triggers re-probe on
//   recovery (also re-probing every ~1 h); `dim`/`probe_vec` mismatch stops in `"model_changed"`
//   (no backoff loop, no `gen` bump); partial refusal caches valid vectors across retries so only
//   refused passages retry; all-refused note clears its strikes and parks in `vec_queue`
//   (`retry_at = now + 24 h`, retried cleanly after 24 h or reset on next save).
// - Queue-filling backfill runs to completion first (`"preparing"` with no numbers while
//   `fillAfter !== null`), then `status()` reports `total = max(ready, ready + pending)` + `parked`
//   from `vecQueueCounts()` cached for `statsCacheMs` (default 5 s). Once a generation's first
//   fill finishes, `"on"` stays latched across single quiet saves.

import type { Id } from "../../../contract/model";
import type { Kernel } from "../kernel";
import { cutPassages, formatBodyMetaLine, PASSAGE_TEXT_BYTES_MAX, projectFallbackFieldsText, type PassageKind } from "../passages";
import { cutUtf8, isMarkdownAtomType, type SearchPath } from "../text";
import {
  bytesToHex,
  VEC_BACKFILL_BATCH,
  VEC_CHUNK_NO_MAX,
  VEC_CLAIM_LEASE_MS,
  VEC_DRAIN_LIMIT,
  VEC_PARK_MS,
  VEC_QUIET_MS,
  type VecConfigState,
  type VecEligibleAtom,
  type VecModelState,
  type VecQueueCounts,
  type VecRowInput,
  type VecRowRecord,
} from "../vec-store";
import { embedBatchBisected } from "./bisect";
import { calibrateEndpointModel } from "./calibration";
import { embedOnce, FILLER_TIMEOUT_MS, type EmbedderEndpoint, type EmbedderError } from "./embedder";
import { EmbedQueueError, FairEmbedQueue } from "./embed-queue";
import { PROBE_SENTENCE, resolveModelSpec, type ResolvedModel } from "./models";
import { isProbeMatch, packQuantizedVec, PROBE_MIN_COSINE, quantizeInt8 } from "./quantize";
import { VecSync, type VecSyncState } from "./sync";

export type VecFillerState = "off" | "preparing" | "on" | "unavailable" | "model_changed" | "needs_consent" | "oom";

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
  /** Optional gen-pinned endpoint resolver used before probing/sending so replicas never keep an old address. */
  readonly ensureEndpoint?: (gen: number) => Promise<EmbedderEndpoint | null>;
  readonly sync?: VecSync;
  readonly queue?: FairEmbedQueue;
  readonly quietMs?: number;
  readonly leaseMs?: number;
  readonly embedBatchSize?: number;
  readonly embedTimeoutMs?: number;
  readonly backfillBatchSize?: number;
  readonly drainBatchSize?: number;
  /** Optional fixed rest between notes (when omitted, rests proportionally to embed duration). */
  readonly noteRestMs?: number;
  readonly noteRestRatio?: number;
  readonly noteRestBusyRatio?: number;
  readonly maxNoteRestMs?: number;
  readonly backfillRestMs?: number;
  /** Interval for syncing the RAM index during a fill so `ready` grows steadily (default `3_000 ms`). */
  readonly syncDuringFillIntervalMs?: number;
  /** PostgreSQL-only slow look period in ms (default `60_000`; ignored on SQLite). */
  readonly pgSlowPollMs?: number;
  readonly pgSlowPollJitter?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Outage duration after which retry backoff expands from `maxBackoffMs` (60 s) to `longBackoffMs` (5 min). */
  readonly longBackoffAfterMs?: number;
  /** Maximum retry interval during prolonged outages when notes are waiting (default `5 min`). */
  readonly longBackoffMs?: number;
  readonly parkMs?: number;
  readonly maxStrikes?: number;
  readonly refusalRetryMs?: number;
  readonly statsCacheMs?: number;
  readonly probeOnStart?: boolean;
  /** Maximum age of a successful `probe_vec` check before re-probing (default `3_600_000 ms` = 1 h). */
  readonly probeMaxAgeMs?: number;
  /** Optional hook invoked right before `checkProbeVec` (e.g. local Ollama `/api/show` remote check). Fails closed on `{ ok: false }`. */
  readonly onBeforeProbe?: (
    meta: VecConfigState,
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "needs_consent" }
    | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
  >;
  /** Optional hook invoked right before sending each note batch (e.g. 60 s `/api/show` TTL check). Fails closed on `{ ok: false }`. */
  readonly onBeforeBatch?: (
    meta: VecConfigState,
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "needs_consent" }
    | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
  >;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onStatusChange?: (status: VecFillerStatus) => void;
}

const MAX_STRIKE_ENTRIES = 10_000;
const MAX_RETRY_VEC_ENTRIES = 1_000;
const DEFAULT_EMBED_BATCH = 16;
const DEFAULT_NOTE_REST_RATIO = 0.25;
const DEFAULT_NOTE_REST_BUSY_RATIO = 0.5;
const DEFAULT_MAX_NOTE_REST_MS = 2_000;
const DEFAULT_BACKFILL_REST_MS = 20;
const DEFAULT_SYNC_DURING_FILL_MS = 3_000;
const DEFAULT_PG_SLOW_POLL_MS = 60_000;
const DEFAULT_PG_SLOW_POLL_JITTER = 0.15;
const DEFAULT_BASE_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_LONG_BACKOFF_AFTER_MS = 10 * 60_000;
const DEFAULT_LONG_BACKOFF_MS = 5 * 60_000;
const DEFAULT_MAX_STRIKES = 3;
const ETA_MIN_NOTES = 5;
const DEFAULT_STATS_CACHE_MS = 5_000;
const DEFAULT_PROBE_MAX_AGE_MS = 60 * 60 * 1_000;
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
  readonly metaLine?: string;
  readonly text: string;
  readonly docPrefix: string;
}): string {
  const sections: string[] = [];
  if (parts.atomName.length > 0) sections.push(parts.atomName);
  if (parts.heading.length > 0) sections.push(parts.heading);
  if (parts.metaLine !== undefined && parts.metaLine.length > 0) sections.push(parts.metaLine);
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
  const isMarkdown = isMarkdownAtomType(atom.type);
  const metaLine = isMarkdown ? formatBodyMetaLine(atom.doc) : "";
  let remainingBytes = PASSAGE_TEXT_BYTES_MAX;
  let hasBodyPassage = false;
  let fieldsPath: SearchPath | null = null;

  for (const path of atom.paths) {
    if (remainingBytes <= 0 || out.length > VEC_CHUNK_NO_MAX) break;
    // SM13: never emit raw frontmatter `fields` passages on notes with body text; remember path
    // in case a properties-only Markdown note has zero body passages and needs the fallback.
    if (path.kind === "fields") {
      fieldsPath ??= path;
      continue;
    }
    const rawValue = readFieldValue(atom.doc as Record<string, unknown>, path.parts);
    if (rawValue === undefined) continue;

    let fieldText = "";
    if (path.kind === "string") {
      if (typeof rawValue === "string" && rawValue.length > 0) fieldText = rawValue;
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
        metaLine,
        text: p.text,
        docPrefix: resolved.docPrefix,
      });
      const inputHash = sha256Bytes(embeddedInput);
      const inputKey = `passage:${bytesToHex(inputHash)}`;
      if (seenKeys.has(inputKey)) continue;
      seenKeys.add(inputKey);
      hasBodyPassage = true;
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

  // SM13: properties-only Markdown notes (no body passage) fall back to `doc.fields` excluding
  // `tags` and `queries` only (keeping `summary` and other properties as real text).
  if (isMarkdown && !hasBodyPassage && fieldsPath !== null && out.length <= VEC_CHUNK_NO_MAX) {
    const fallbackText = projectFallbackFieldsText(atom.doc);
    if (fallbackText.length > 0) {
      const bounded = cutUtf8(fallbackText, PASSAGE_TEXT_BYTES_MAX);
      if (bounded.length > 0) {
        const cut = cutPassages(bounded, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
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
            pathKey: fieldsPath.name,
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
  readonly embedBatchSize: number;
  readonly embedTimeoutMs: number;
  readonly backfillBatchSize: number;
  readonly drainBatchSize: number;
  readonly noteRestRatio: number;
  readonly noteRestBusyRatio: number;
  readonly maxNoteRestMs: number;
  readonly backfillRestMs: number;
  readonly syncDuringFillIntervalMs: number;
  readonly pgSlowPollMs: number;
  readonly pgSlowPollJitter: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly longBackoffAfterMs: number;
  readonly longBackoffMs: number;
  readonly parkMs: number;
  readonly maxStrikes: number;
  readonly refusalRetryMs: number;
  readonly statsCacheMs: number;
  readonly probeOnStart: boolean;
  readonly probeMaxAgeMs: number;

  readonly #noteRestMsOverride: number | undefined;
  readonly #endpoint: () => EmbedderEndpoint | null;
  readonly #ensureEndpoint: ((gen: number) => Promise<EmbedderEndpoint | null>) | undefined;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onStatusChange?: (status: VecFillerStatus) => void;
  readonly #onBeforeProbe?: (
    meta: VecConfigState,
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "needs_consent" }
    | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
  >;
  readonly #onBeforeBatch?: (
    meta: VecConfigState,
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "needs_consent" }
    | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
  >;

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
  #lastProbeAtMs: number | null = null;
  #drainedUpToGen = -1;
  #firstFillDoneForGen = -1;
  #fillAfterActive = false;
  #fillTotal: number | null = null;
  #lastFillSyncAtMs = -Infinity;

  #state: VecFillerState = "off";
  #ramExceeded = false;
  #modelChangedGen: number | null = null;
  #needsConsentGen: number | null = null;
  #lastErrorKind: VecFillerStatus["lastErrorKind"] = null;
  #lastErrorStatus: number | null = null;
  #lastFailureAtMs: number | null = null;

  #breakerStreak = 0;
  #breakerUntilMs = 0;
  #outageStartedAtMs: number | null = null;
  #fillCompletedNotes = 0;
  #fillStartedAtMs: number | null = null;
  /** Atoms written since the last completed RAM sync (prevents total off-by-one while filling). */
  readonly #writtenSinceLastSync = new Set<Id>();
  #writeEpoch = 0;

  // Bounded strike map keyed by `${kind}:${inputHashHex}` — zero raw text retained.
  readonly #strikes = new Map<string, number>();
  // Bounded cache of good vectors across refusal retries for one `(atomId, token)` — zero raw text retained.
  readonly #retryVecs = new Map<string, VecRowInput>();

  #cachedCounts: VecQueueCounts = { pending: 0, parked: 0, unindexed: 0 };
  #cachedCountsAt = -Infinity;

  constructor(options: VecFillerOptions) {
    this.kernel = options.kernel;
    const ep = options.endpoint;
    this.#endpoint = typeof ep === "function" ? ep : () => ep;
    this.#ensureEndpoint = options.ensureEndpoint;
    this.sync = options.sync ?? new VecSync({ kernel: options.kernel, now: options.now });
    this.queue = options.queue ?? new FairEmbedQueue({ now: options.now });
    this.quietMs = Math.max(0, Math.floor(options.quietMs ?? VEC_QUIET_MS));
    this.leaseMs = Math.max(1, Math.floor(options.leaseMs ?? VEC_CLAIM_LEASE_MS));
    this.embedBatchSize = Math.max(1, options.embedBatchSize ?? DEFAULT_EMBED_BATCH);
    this.embedTimeoutMs = Math.max(1, options.embedTimeoutMs ?? FILLER_TIMEOUT_MS);
    this.backfillBatchSize = Math.min(Math.max(1, options.backfillBatchSize ?? VEC_BACKFILL_BATCH), VEC_BACKFILL_BATCH);
    this.drainBatchSize = Math.min(Math.max(1, options.drainBatchSize ?? VEC_DRAIN_LIMIT), VEC_DRAIN_LIMIT);
    this.#noteRestMsOverride = options.noteRestMs === undefined ? undefined : Math.max(0, options.noteRestMs);
    this.noteRestRatio = Math.max(0, options.noteRestRatio ?? DEFAULT_NOTE_REST_RATIO);
    this.noteRestBusyRatio = Math.max(0, options.noteRestBusyRatio ?? DEFAULT_NOTE_REST_BUSY_RATIO);
    this.maxNoteRestMs = Math.max(0, options.maxNoteRestMs ?? DEFAULT_MAX_NOTE_REST_MS);
    this.backfillRestMs = Math.max(0, options.backfillRestMs ?? DEFAULT_BACKFILL_REST_MS);
    this.syncDuringFillIntervalMs = Math.max(0, options.syncDuringFillIntervalMs ?? DEFAULT_SYNC_DURING_FILL_MS);
    this.pgSlowPollMs = Math.max(0, options.pgSlowPollMs ?? DEFAULT_PG_SLOW_POLL_MS);
    this.pgSlowPollJitter = Math.max(0, Math.min(0.5, options.pgSlowPollJitter ?? DEFAULT_PG_SLOW_POLL_JITTER));
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.longBackoffAfterMs = Math.max(0, options.longBackoffAfterMs ?? DEFAULT_LONG_BACKOFF_AFTER_MS);
    this.longBackoffMs = Math.max(this.maxBackoffMs, options.longBackoffMs ?? DEFAULT_LONG_BACKOFF_MS);
    this.parkMs = Math.max(1, options.parkMs ?? VEC_PARK_MS);
    this.maxStrikes = Math.max(1, options.maxStrikes ?? DEFAULT_MAX_STRIKES);
    this.refusalRetryMs = Math.max(0, options.refusalRetryMs ?? this.baseBackoffMs);
    this.statsCacheMs = Math.max(0, options.statsCacheMs ?? DEFAULT_STATS_CACHE_MS);
    this.probeOnStart = options.probeOnStart ?? true;
    this.probeMaxAgeMs = Math.max(1, options.probeMaxAgeMs ?? DEFAULT_PROBE_MAX_AGE_MS);
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#onStatusChange = options.onStatusChange;
    this.#onBeforeProbe = options.onBeforeProbe;
    this.#onBeforeBatch = options.onBeforeBatch;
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

  get activeGen(): number | null {
    return this.#activeGen;
  }

  get lastProbeAtMs(): number | null {
    return this.#lastProbeAtMs;
  }

  get probeCheckedForGen(): number | null {
    return this.#probeCheckedForGen;
  }

  get breakerUntilMs(): number {
    return this.#breakerUntilMs;
  }

  get lastFailureAtMs(): number | null {
    return this.#lastFailureAtMs;
  }

  get lastError(): { readonly kind: NonNullable<VecFillerStatus["lastErrorKind"]>; readonly status: number | null } | null {
    return this.#lastErrorKind === null ? null : { kind: this.#lastErrorKind, status: this.#lastErrorStatus };
  }

  /** Measured rolling ETA in seconds once `>= 5` notes have been embedded in the current fill; else `null`. */
  etaSeconds(pending: number | null, nowMs = this.#now()): number | null {
    if (pending === null || pending <= 0) return null;
    if (this.#fillStartedAtMs === null || this.#fillCompletedNotes < ETA_MIN_NOTES) return null;
    const elapsedSec = (nowMs - this.#fillStartedAtMs) / 1_000;
    if (elapsedSec <= 0) return null;
    const notesPerSec = this.#fillCompletedNotes / elapsedSec;
    if (!Number.isFinite(notesPerSec) || notesPerSec <= 0) return null;
    return Math.ceil(pending / notesPerSec);
  }

  /** Immediately clears outage backoff and `needs_consent` latch and wakes the filler (used by admin "Check again"). */
  retryNow(): void {
    if (this.#closed || this.#ramExceeded) return;
    this.#breakerUntilMs = 0;
    this.#needsConsentGen = null;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;
    if (this.#running) this.wake();
  }

  /** Records a successful interactive `probe_vec` check so filler and questions share one probe. */
  noteExternalProbeOk(gen: number, nowMs = this.#now()): void {
    if (this.#closed || this.#ramExceeded) return;
    if (this.#activeGen !== null && this.#activeGen !== gen) return;
    const wasUnavailable = this.#state === "unavailable";
    this.#probeCheckedForGen = gen;
    this.#lastProbeAtMs = nowMs;
    this.#breakerStreak = 0;
    this.#breakerUntilMs = 0;
    this.#outageStartedAtMs = null;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;
    if (wasUnavailable) {
      // Reset ETA window after an outage so downtime does not skew remaining estimate.
      this.#fillStartedAtMs = null;
      this.#fillCompletedNotes = 0;
      if (this.#running) this.wake();
    }
  }

  /** Records an unreachable/server error seen by an interactive question probe or request. */
  noteExternalProbeUnavailable(err: EmbedderError, nowMs = this.#now()): void {
    if (this.#closed || this.#ramExceeded) return;
    this.#tripBreaker(err, nowMs);
  }

  /** Latches `model_changed` across both filler and interactive questions without bumping `vec_gen`. */
  noteExternalModelChanged(gen: number, reason: "dim_mismatch" | "probe_mismatch"): void {
    if (this.#closed) return;
    this.#enterModelChanged(gen, reason);
  }

  /** SM11: latches `needs_consent` (local default began sending outside) with 0 timers and no `vec_gen` bump. */
  noteExternalNeedsConsent(gen: number): void {
    if (this.#closed) return;
    this.#enterNeedsConsent(gen);
  }

  /** Subscribes to `kernel.onVecQueued()` (fires only when meaning is on) and performs one startup check. */
  start(): void {
    if (this.#closed || this.#running) return;
    this.#running = true;
    this.#unsubQueued = this.kernel.onVecQueued(() => this.#onQueued());
    this.wake();
  }

  /**
   * Handles post-commit `onVecQueued`: when `quietMs > 0`, ONLY ensures a single timer exists at
   * `<= now + quietMs` (keeping an earlier timer) with zero store queries per save. When
   * `quietMs === 0`, wakes immediately so zero-quiet callers/tests process due work right away.
   */
  #onQueued(): void {
    if (this.#closed || !this.#running || this.#ramExceeded) return;
    if (this.#modelChangedGen !== null && this.#modelChangedGen === this.#activeGen) return;
    if (this.#needsConsentGen !== null && this.#needsConsentGen === this.#activeGen) return;
    if (this.quietMs === 0) {
      this.wake();
      return;
    }
    this.#scheduleAt(this.#now() + this.quietMs);
  }

  /** Immediately runs (or re-runs) the worker loop (used on start, model change, and timer fire). */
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
   * Called after `vecSetModel(model)` (or external config change). Resets `#ramExceeded` so a
   * smaller model can recover after `"oom"`. Turning off aborts in-flight HTTP immediately, clears
   * RAM, clears any timer, and drains old generations in bounded batches.
   */
  notifyModelChanged(model: VecModelState | null): void {
    if (this.#closed) return;
    this.#ramExceeded = false;
    this.#cachedCountsAt = -Infinity;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;
    this.#breakerStreak = 0;
    this.#breakerUntilMs = 0;
    this.#outageStartedAtMs = null;
    this.#fillCompletedNotes = 0;
    this.#fillStartedAtMs = null;
    this.#writtenSinceLastSync.clear();
    this.#writeEpoch++;
    this.#modelChangedGen = null;
    this.#needsConsentGen = null;
    this.#probeCheckedForGen = null;
    this.#lastProbeAtMs = null;
    this.#firstFillDoneForGen = -1;
    this.#fillTotal = null;
    this.#lastFillSyncAtMs = -Infinity;
    this.#strikes.clear();
    this.#retryVecs.clear();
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
      this.#retryVecs.clear();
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
    this.#retryVecs.clear();
    while (this.#loopPromise !== null) {
      await this.#loopPromise;
    }
  }

  /**
   * Settings snapshot without full-table `COUNT(*)`:
   * - While `fillAfter !== null`: `"preparing"` with `ready: null, total: null` (no estimates).
   * - Once `fillAfter === null`: reads `vecQueueCounts()` at most once per `statsCacheMs` (default 5 s)
   *   and returns `total = max(ready, ready + pending)` plus `parked`.
   * - Once the generation's first fill finishes, `"on"` stays latched across single quiet saves.
   */
  async status(nowMs = this.#now()): Promise<VecFillerStatus> {
    const syncStatus = this.sync.status();
    const gen = this.#activeGen ?? syncStatus.gen;
    const base = {
      gen,
      byteSize: syncStatus.byteSize,
      maxBytes: syncStatus.maxBytes,
      lastErrorKind: this.#lastErrorKind,
      lastErrorStatus: this.#lastErrorStatus,
      hasTimer: this.#wakeTimer !== null,
    };

    if (
      this.#state === "off" ||
      this.#state === "model_changed" ||
      this.#state === "needs_consent" ||
      this.#state === "oom" ||
      this.#state === "unavailable"
    ) {
      return { state: this.#state, ready: null, total: null, parked: 0, ...base };
    }
    if (this.#fillAfterActive) {
      return { state: "preparing", ready: null, total: null, parked: 0, ...base };
    }
    let ready = syncStatus.internedAtoms;
    let unwrittenCount = this.#unindexedWrittenCount();
    if (nowMs - this.#cachedCountsAt >= this.statsCacheMs) {
      // Snapshot ready/unwritten/pending consistently across the async `vecQueueCounts` read so a
      // note completing mid-await is never double-counted in both `pending` and `unwrittenCount`.
      for (let attempt = 0; attempt < 3; attempt++) {
        const beforeEpoch = this.#writeEpoch;
        const beforeReady = this.sync.status().internedAtoms;
        const beforeUnwritten = this.#unindexedWrittenCount();
        const counts = await this.kernel.vecQueueCounts(nowMs);
        const afterEpoch = this.#writeEpoch;
        const afterReady = this.sync.status().internedAtoms;
        ready = afterReady;
        unwrittenCount = this.#unindexedWrittenCount();
        this.#cachedCounts = counts;
        this.#cachedCountsAt = nowMs;
        if (beforeEpoch === afterEpoch && beforeReady === afterReady && beforeUnwritten === unwrittenCount) {
          break;
        }
      }
    }
    const isFirstFill = this.#firstFillDoneForGen !== gen;
    let total: number;
    if (isFirstFill) {
      this.#fillTotal = Math.max(this.#fillTotal ?? 0, ready + unwrittenCount + this.#cachedCounts.unindexed);
      total = Math.max(ready, this.#fillTotal);
    } else {
      total = Math.max(ready, ready + unwrittenCount + this.#cachedCounts.unindexed);
    }
    const derived: VecFillerState = isFirstFill ? (this.#cachedCounts.pending + unwrittenCount > 0 ? "preparing" : "on") : "on";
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

  #unindexedWrittenCount(): number {
    if (this.#writtenSinceLastSync.size === 0) return 0;
    let count = 0;
    for (const id of this.#writtenSinceLastSync) {
      if (!this.sync.hasAtom(id)) count++;
    }
    return count;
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

  #saveRetryVec(atomId: Id, token: string, inputKey: string, row: VecRowInput): void {
    const key = `${atomId}:${token}:${inputKey}`;
    if (!this.#retryVecs.has(key) && this.#retryVecs.size >= MAX_RETRY_VEC_ENTRIES) {
      const oldest = this.#retryVecs.keys().next().value;
      if (oldest !== undefined) this.#retryVecs.delete(oldest);
    }
    this.#retryVecs.set(key, row);
  }

  #clearRetryVecsFor(atomId: Id, token: string): void {
    const prefix = `${atomId}:${token}:`;
    for (const key of this.#retryVecs.keys()) {
      if (key.startsWith(prefix)) this.#retryVecs.delete(key);
    }
  }

  #tripBreaker(err: EmbedderError, now: number): number {
    this.#lastErrorKind = err.kind;
    this.#lastErrorStatus = err.status ?? null;
    this.#lastFailureAtMs = now;
    // Always re-probe after an outage before embedding again (catches silently updated models).
    this.#probeCheckedForGen = null;
    this.#outageStartedAtMs ??= now;
    const capMs =
      now - this.#outageStartedAtMs >= this.longBackoffAfterMs ? this.longBackoffMs : this.maxBackoffMs;
    const exp = Math.min(capMs, this.baseBackoffMs * 2 ** Math.min(this.#breakerStreak, 10));
    this.#breakerStreak++;
    const waitMs = err.retryAfterMs !== undefined ? Math.max(exp, err.retryAfterMs) : exp;
    const cappedWait = Math.min(capMs, waitMs);
    this.#breakerUntilMs = Math.max(this.#breakerUntilMs, now + cappedWait);
    this.#setState("unavailable");
    return cappedWait;
  }

  /**
   * During an outage: with nothing waiting (`fillAfter === null` and no non-parked queue row),
   * schedule NO timer at all so an idle instance never wakes every minute for days. The next save
   * or question wakes it immediately.
   */
  async #scheduleOutageWake(now: number, gen: number, hasFillCursor: boolean, retryAtMs: number): Promise<void> {
    let hasWaitingWork = hasFillCursor;
    if (!hasWaitingWork) {
      hasWaitingWork = (await this.kernel.vecNextWakeAt(now, 0)) !== null;
    }
    if (this.#closed || !this.#running || this.#ramExceeded) return;
    if (hasWaitingWork) {
      this.#scheduleNextIdle(now, gen, retryAtMs);
    } else {
      this.#scheduleNextIdle(now, gen, null);
    }
  }

  #enterModelChanged(gen: number, reason: "dim_mismatch" | "probe_mismatch"): void {
    this.#modelChangedGen = gen;
    this.#knownModelOn = false;
    this.#fillAfterActive = false;
    this.#lastErrorKind = reason;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;
    this.#clearTimer();
    this.#abortInFlight();
    this.#retryVecs.clear();
    this.#writtenSinceLastSync.clear();
    this.#writeEpoch++;
    this.sync.markModelChanged(gen);
    this.#setState("model_changed");
  }

  #enterNeedsConsent(gen: number): void {
    this.#needsConsentGen = gen;
    this.#knownModelOn = false;
    this.#fillAfterActive = false;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;
    this.#clearTimer();
    this.#abortInFlight();
    this.#retryVecs.clear();
    this.#writtenSinceLastSync.clear();
    this.#writeEpoch++;
    this.sync.clear();
    this.#setState("needs_consent");
  }

  async #maybeSyncDuringFill(now: number, force = false): Promise<"ok" | "stop_oom" | "stop_model_changed" | "stop_off" | "unavailable"> {
    if (!force && now - this.#lastFillSyncAtMs < this.syncDuringFillIntervalMs) return "ok";
    const res = await this.sync.sync();
    this.#lastFillSyncAtMs = this.#now();
    if (res.ok) {
      if (res.state === "off") {
        this.#writtenSinceLastSync.clear();
        this.#writeEpoch++;
        return "stop_off";
      }
      this.#writtenSinceLastSync.clear();
      this.#writeEpoch++;
      return "ok";
    }
    if (res.state === "oom") return "stop_oom";
    if (res.state === "model_changed") return "stop_model_changed";
    return "unavailable";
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
      this.#retryVecs.clear();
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
      this.#lastProbeAtMs = null;
      this.#firstFillDoneForGen = -1;
      this.#fillTotal = null;
      this.#lastFillSyncAtMs = -Infinity;
      this.#breakerStreak = 0;
      this.#breakerUntilMs = 0;
      this.#outageStartedAtMs = null;
      this.#fillCompletedNotes = 0;
      this.#fillStartedAtMs = null;
      this.#writtenSinceLastSync.clear();
      this.#writeEpoch++;
      this.#retryVecs.clear();
      if (this.#modelChangedGen !== null && this.#modelChangedGen !== meta.gen) {
        this.#modelChangedGen = null;
      }
      if (this.#needsConsentGen !== null && this.#needsConsentGen !== meta.gen) {
        this.#needsConsentGen = null;
      }
    }
    if (this.#modelChangedGen === meta.gen) {
      this.#knownModelOn = false;
      this.#clearTimer();
      this.#setState("model_changed");
      return "stop";
    }
    if (this.#needsConsentGen === meta.gen) {
      this.#knownModelOn = false;
      this.#clearTimer();
      this.#setState("needs_consent");
      return "stop";
    }

    // Load / sync RAM index BEFORE probing so questions answer even if the embedder is down.
    if (this.sync.index === null || this.sync.index.gen !== meta.gen || this.sync.index.dim !== meta.model.dim) {
      const preSync = await this.#maybeSyncDuringFill(this.#now(), true);
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (preSync === "stop_off") {
        this.#knownModelOn = false;
        this.#fillAfterActive = false;
        this.#clearTimer();
        this.#setState("off");
        return "stop";
      }
      if (preSync === "stop_oom") {
        this.#ramExceeded = true;
        this.#clearTimer();
        this.#setState("oom");
        return "stop";
      }
      if (preSync === "stop_model_changed") {
        this.#enterModelChanged(meta.gen, "probe_mismatch");
        return "stop";
      }
      if (preSync === "unavailable") {
        this.#setState("unavailable");
        this.#scheduleNextIdle(this.#now(), meta.gen, this.sync.retryAtMs);
        return "stop";
      }
    }

    // SM13/SM15: uncalibrated beta.14 stores omitting `door_mid` record `null`/`null` + `recheck:`
    // immediately with zero model or network calls so legacy `fields` rows still drop.
    if (!meta.model.calibrated && meta.model.door_mid === undefined) {
      await this.kernel.vecPatchDoorCalibration(meta.gen, null, null);
      return "continue";
    }

    const needsDoorUpgrade = meta.model.calibrated && meta.model.door_mid === undefined;
    const now = this.#now();
    if (now < this.#breakerUntilMs) {
      await this.#scheduleOutageWake(now, meta.gen, meta.fillAfter !== null || needsDoorUpgrade, this.#breakerUntilMs);
      return "stop";
    }

    const baseEndpoint = this.#ensureEndpoint !== undefined ? await this.#ensureEndpoint(meta.gen) : this.#endpoint();
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
    if (baseEndpoint === null) {
      // If another replica bumped vec_gen or turned meaning off while refreshing, take another turn instead of sticking in unavailable.
      const nowMeta = await this.kernel.vecMeta();
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (nowMeta.model === null) {
        this.#setState("off");
        return "stop";
      }
      if (nowMeta.gen !== meta.gen) {
        return "continue";
      }
      this.#lastErrorKind = "invalid_endpoint";
      this.#lastErrorStatus = null;
      this.#setState("unavailable");
      return "stop";
    }

    // Probe at start, after outage breaker reset, and when older than `probeMaxAgeMs` (~1 h).
    const probeStale = this.#lastProbeAtMs === null || this.#now() - this.#lastProbeAtMs >= this.probeMaxAgeMs;
    if (this.probeOnStart && (this.#probeCheckedForGen !== meta.gen || probeStale)) {
      if (this.#onBeforeProbe !== undefined) {
        const pre = await this.#onBeforeProbe(meta, signal);
        if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
        if (!pre.ok) {
          if (pre.reason === "needs_consent") {
            this.#enterNeedsConsent(meta.gen);
            return "stop";
          }
          if (pre.error.kind === "aborted") return "stop";
          const waitMs = this.#tripBreaker(pre.error, this.#now());
          await this.#scheduleOutageWake(this.#now(), meta.gen, meta.fillAfter !== null || needsDoorUpgrade, this.#now() + waitMs);
          return "stop";
        }
      }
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
        await this.#scheduleOutageWake(this.#now(), meta.gen, meta.fillAfter !== null || needsDoorUpgrade, this.#now() + waitMs);
        return "stop";
      }
      const wasUnavailable = this.#state === "unavailable";
      this.#probeCheckedForGen = meta.gen;
      this.#lastProbeAtMs = this.#now();
      this.#breakerStreak = 0;
      this.#breakerUntilMs = 0;
      this.#outageStartedAtMs = null;
      this.#lastErrorKind = null;
      this.#lastErrorStatus = null;
      this.#lastFailureAtMs = null;
      if (wasUnavailable) {
        this.#fillStartedAtMs = null;
        this.#fillCompletedNotes = 0;
      }
    }

    // SM13: upgrade already-running calibrated beta.14 stores (missing `door_mid` key, NOT `null`)
    // once without changing `vec_gen`, then trigger a same-`gen` `recheck:` backfill so `fields`
    // rows vanish and body rows gain `date`/`from`/`state` (`input_hash` reuses unchanged rows).
    if (needsDoorUpgrade) {
      const resolved = resolveModelSpec(meta.model.model_id);
      if (resolved.calibrated && resolved.doorMid !== null && resolved.doorSpread !== null) {
        await this.kernel.vecPatchDoorCalibration(meta.gen, resolved.doorMid, resolved.doorSpread);
        return "continue";
      }
      if (this.#onBeforeBatch !== undefined) {
        const pre = await this.#onBeforeBatch(meta, signal);
        if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
        if (!pre.ok) {
          if (pre.reason === "needs_consent") {
            this.#enterNeedsConsent(meta.gen);
            return "stop";
          }
          if (pre.error.kind === "aborted") return "stop";
          const waitMs = this.#tripBreaker(pre.error, this.#now());
          await this.#scheduleOutageWake(this.#now(), meta.gen, true, this.#now() + waitMs);
          return "stop";
        }
      }
      const latest = await this.kernel.vecMeta();
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (latest.gen !== meta.gen || latest.model === null || !latest.model.calibrated || latest.model.door_mid !== undefined) {
        return "continue";
      }
      const cal = await calibrateEndpointModel(baseEndpoint, meta.model.model_id, {
        timeoutMs: this.embedTimeoutMs,
        signal,
        expectedDim: meta.model.dim,
      });
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (!cal.ok) {
        if (cal.error.kind === "dim_mismatch") {
          this.#enterModelChanged(meta.gen, "dim_mismatch");
          return "stop";
        }
        if (cal.error.kind === "aborted") return "stop";
        const waitMs = this.#tripBreaker(cal.error, this.#now());
        await this.#scheduleOutageWake(this.#now(), meta.gen, true, this.#now() + waitMs);
        return "stop";
      }
      await this.kernel.vecPatchDoorCalibration(meta.gen, cal.levels.doorMid ?? null, cal.levels.doorSpread ?? null);
      return "continue";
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
      if (this.#firstFillDoneForGen !== meta.gen) this.#setState("preparing");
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

    // Priority 2: claim ONE note at a time so deletes / kept-out moves / off on another replica
    // never leave additional claimed notes headed to the embedder.
    const claimed = await this.kernel.vecClaimQueue({
      nowMs: this.#now(),
      quietMs: this.quietMs,
      leaseMs: this.leaseMs,
      limit: 1,
    });
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

    if (claimed.length > 0) {
      const item = claimed[0]!;
      if (this.#firstFillDoneForGen !== meta.gen) this.#setState("preparing");

      const resolved = resolveModelSpec(meta.model.model_id);
      const endpoint: EmbedderEndpoint = {
        ...baseEndpoint,
        model: meta.model.model_id,
        expectedDim: meta.model.dim,
      };
      const expectedBytes = meta.model.dim + 4;

      const embedStart = this.#now();
      const outcome = await this.#processAtom(
        item.atomId,
        item.token,
        item.retryAt,
        meta,
        expectedBytes,
        resolved,
        endpoint,
        signal,
      );
      const embedElapsed = Math.max(0, this.#now() - embedStart);

      if (outcome === "stop_off") {
        this.#knownModelOn = false;
        this.#fillAfterActive = false;
        this.#clearTimer();
        this.#retryVecs.clear();
        this.#writtenSinceLastSync.clear();
        this.#writeEpoch++;
        this.sync.clear();
        this.#setState("off");
        return "stop";
      }
      if (outcome === "stop_needs_consent") {
        this.#enterNeedsConsent(meta.gen);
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
        await this.#scheduleOutageWake(this.#now(), meta.gen, meta.fillAfter !== null, this.#breakerUntilMs);
        return "stop";
      }
      if (outcome === "aborted") {
        return "stop";
      }

      // Periodically sync the RAM index during fill so `ready` grows steadily and search works live.
      const midSync = await this.#maybeSyncDuringFill(this.#now(), false);
      if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      if (midSync === "stop_oom") {
        this.#ramExceeded = true;
        this.#clearTimer();
        this.#setState("oom");
        return "stop";
      }
      if (midSync === "stop_model_changed") {
        this.#enterModelChanged(meta.gen, "probe_mismatch");
        return "stop";
      }
      if (midSync === "stop_off") {
        this.#knownModelOn = false;
        this.#fillAfterActive = false;
        this.#clearTimer();
        this.sync.clear();
        this.#setState("off");
        return "stop";
      }

      // Proportional rest based on total work time (store + embed), and ALWAYS yield a macrotask
      // (`setImmediate`) between notes so zero-embed reuse runs never starve the event loop.
      const restMs =
        this.#noteRestMsOverride !== undefined
          ? this.#noteRestMsOverride
          : Math.min(
              this.maxNoteRestMs,
              Math.round(embedElapsed * (this.queue.waitingCount > 0 ? this.noteRestBusyRatio : this.noteRestRatio)),
            );
      if (restMs > 0) {
        const ok = await sleepAbortable(restMs, signal);
        if (!ok) return "stop";
      } else {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
      }

      return "continue";
    }

    // Queue has no due work and backfill cursor is finished: latch first fill done (even if
    // parked notes or a fresh quiet save remain) and run final RAM index sync.
    this.#firstFillDoneForGen = meta.gen;
    this.#fillTotal = null;
    const finalSync = await this.#maybeSyncDuringFill(this.#now(), true);
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";
    if (finalSync === "stop_model_changed") {
      this.#enterModelChanged(meta.gen, "probe_mismatch");
      return "stop";
    }
    if (finalSync === "stop_oom") {
      this.#ramExceeded = true;
      this.#clearTimer();
      this.#setState("oom");
      return "stop";
    }
    if (finalSync === "stop_off") {
      this.#knownModelOn = false;
      this.#fillAfterActive = false;
      this.#clearTimer();
      this.sync.clear();
      this.#setState("off");
      return "stop";
    }
    if (finalSync === "unavailable") {
      this.#setState("unavailable");
      this.#scheduleNextIdle(this.#now(), meta.gen, this.sync.retryAtMs);
      return "stop";
    }

    const afterNow = this.#now();
    const nextWake = await this.kernel.vecNextWakeAt(afterNow, this.quietMs);
    if (signal.aborted || this.#closed || this.#ramExceeded) return "stop";

    if (nextWake === null) {
      this.#firstFillDoneForGen = meta.gen;
      this.#lastErrorKind = null;
      this.#lastErrorStatus = null;
      this.#setState("on");
    } else if (this.#firstFillDoneForGen === meta.gen) {
      // Keep "on" latched across single quiet saves once this generation's first fill finished.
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
    initialRetryAt: number,
    meta: VecConfigState,
    expectedBytes: number,
    resolved: ResolvedModel,
    endpoint: EmbedderEndpoint,
    signal: AbortSignal,
  ): Promise<"ok" | "stop_off" | "stop_gen" | "stop_model_changed" | "stop_needs_consent" | "breaker" | "aborted"> {
    const gen = meta.gen;
    const releaseForConsent = async (): Promise<void> => {
      this.#clearRetryVecsFor(atomId, token);
      if (!this.#closed) {
        // Release the 60 s claim lease immediately so "Check again" embeds the note right away.
        await this.kernel.vecFailQueue(atomId, token, 0).catch(() => {});
      }
    };
    const abortOutcome = async (): Promise<"stop_needs_consent" | "aborted"> => {
      if (this.#needsConsentGen === gen) {
        await releaseForConsent();
        return "stop_needs_consent";
      }
      return "aborted";
    };
    // Authoritative eligibility + live `gen`/`enabled` check BEFORE extracting or sending any text.
    const initialCheck = await this.kernel.vecReadEligible([atomId]);
    if (signal.aborted || this.#closed || this.#ramExceeded) return abortOutcome();
    if (!initialCheck.enabled) return "stop_off";
    if (initialCheck.gen !== gen) return "stop_gen";
    const atom = initialCheck.atoms.get(atomId);
    if (atom === undefined) {
      this.#clearRetryVecsFor(atomId, token);
      await this.kernel.vecWriteAtom({ atomId, gen, token, rows: [] });
      return "ok";
    }

    const existingByAtom = await this.kernel.vecReadAtomRows([atomId], gen);
    if (signal.aborted || this.#closed || this.#ramExceeded) return abortOutcome();
    const candidates = extractAtomChunks(atom, resolved);
    const { reused, missing } = assignChunkNosAndReuse(candidates, existingByAtom.get(atomId) ?? [], gen, expectedBytes);

    const readyRows: VecRowInput[] = reused.slice();
    const toEmbed: (ChunkCandidate & { readonly chunkNo: number })[] = [];
    for (const m of missing) {
      const cached = this.#retryVecs.get(`${atomId}:${token}:${m.inputKey}`);
      if (cached !== undefined && cached.vec.byteLength === expectedBytes) {
        readyRows.push({
          ...cached,
          chunkNo: m.chunkNo,
          startU16: m.startU16,
          endU16: m.endU16,
          headingU16: m.headingU16,
        });
        continue;
      }
      if ((this.#strikes.get(m.inputKey) ?? 0) < this.maxStrikes) {
        toEmbed.push(m);
      }
    }

    let hasUnquarantinedRefusal = false;
    let claimRetryAt = initialRetryAt;
    let guardStop: "stop_off" | "stop_gen" | "stop_needs_consent" | "ineligible" | "lost_lease" | "breaker" | null = null;
    let guardError: EmbedderError | null = null;

    // Single authoritative guard run inside `embedBatchBisected` right before EVERY note-text
    // request (initial batch AND every bisection split, AFTER waiting in FairEmbedQueue).
    const beforeSend = async (): Promise<boolean> => {
      if (signal.aborted || this.#closed || this.#ramExceeded) return false;
      if (this.#onBeforeBatch !== undefined) {
        const consent = await this.#onBeforeBatch(meta, signal);
        if (!consent.ok && consent.reason === "needs_consent") {
          guardStop = "stop_needs_consent";
          return false;
        }
        if (this.#needsConsentGen === gen) {
          guardStop = "stop_needs_consent";
          return false;
        }
        if (signal.aborted || this.#closed || this.#ramExceeded) return false;
        if (!consent.ok) {
          if (consent.error.kind === "aborted") return false;
          guardStop = "breaker";
          guardError = consent.error;
          return false;
        }
      }
      const check = await this.kernel.vecReadEligible([atomId]);
      if (signal.aborted || this.#closed || this.#ramExceeded) return false;
      if (!check.enabled) {
        guardStop = "stop_off";
        return false;
      }
      if (check.gen !== gen) {
        guardStop = "stop_gen";
        return false;
      }
      if (!check.atoms.has(atomId)) {
        guardStop = "ineligible";
        return false;
      }
      const now = this.#now();
      if (now >= claimRetryAt - Math.floor(this.leaseMs / 2)) {
        const nextRetryAt = now + this.leaseMs;
        const renewed = await this.kernel.vecFailQueue(atomId, token, nextRetryAt);
        if (signal.aborted || this.#closed || this.#ramExceeded) return false;
        if (!renewed) {
          guardStop = "lost_lease";
          return false;
        }
        claimRetryAt = nextRetryAt;
      }
      return true;
    };

    for (let offset = 0; offset < toEmbed.length; offset += this.embedBatchSize) {
      if (signal.aborted || this.#closed || this.#ramExceeded) return abortOutcome();

      const batch = toEmbed.slice(offset, offset + this.embedBatchSize);
      const texts = batch.map(b => b.embeddedInput);

      let batchRes;
      try {
        batchRes = await this.queue.enqueue(
          { ownerId: "filler", lane: "filler", timeoutMs: this.embedTimeoutMs, signal },
          (remainingMs, qSignal) =>
            embedBatchBisected(endpoint, texts, { timeoutMs: remainingMs, signal: qSignal, beforeSend }),
        );
      } catch (err) {
        if (signal.aborted || this.#closed || this.#ramExceeded) return abortOutcome();
        if (err instanceof EmbedQueueError && err.kind === "aborted") return abortOutcome();
        const retryWait = this.#tripBreaker({ kind: "timeout" }, this.#now());
        await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
        return "breaker";
      }
      if (guardStop !== null) {
        const stop: "stop_off" | "stop_gen" | "stop_needs_consent" | "ineligible" | "lost_lease" | "breaker" = guardStop;
        if (stop === "stop_off") return "stop_off";
        if (stop === "stop_gen") return "stop_gen";
        if (stop === "stop_needs_consent") {
          await releaseForConsent();
          return "stop_needs_consent";
        }
        if (stop === "breaker") {
          const retryWait = this.#tripBreaker(guardError ?? { kind: "unreachable" }, this.#now());
          await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
          return "breaker";
        }
        this.#clearRetryVecsFor(atomId, token);
        if (stop === "ineligible") {
          await this.kernel.vecWriteAtom({ atomId, gen, token, rows: [] });
        }
        return "ok";
      }
      if (signal.aborted || this.#closed || this.#ramExceeded) return abortOutcome();

      if (!batchRes.ok) {
        if (batchRes.error.kind === "aborted") return abortOutcome();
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
        const row: VecRowInput = {
          chunkNo: item.chunkNo,
          kind: item.kind,
          pathKey: item.pathKey,
          startU16: item.startU16,
          endU16: item.endU16,
          headingU16: item.headingU16,
          vec: packed,
          contentHash: item.contentHash,
          inputHash: item.inputHash,
        };
        readyRows.push(row);
        // Cache good vectors across partial-refusal retries so only refused passages are re-sent.
        this.#saveRetryVec(atomId, token, item.inputKey, row);
      }

      if (batchRes.serverFault !== null) {
        if (batchRes.serverFault.kind === "dim_mismatch") return "stop_model_changed";
        const retryWait = this.#tripBreaker(batchRes.serverFault, this.#now());
        await this.kernel.vecFailQueue(atomId, token, this.#now() + retryWait);
        return "breaker";
      }
    }

    // If any refused passage still has strikes left, keep the row in `vec_queue` to retry only it.
    if (hasUnquarantinedRefusal) {
      await this.kernel.vecFailQueue(atomId, token, this.#now() + this.refusalRetryMs);
      return "ok";
    }

    // All passages refused/quarantined (nothing valid to write): clear strikes so the note gets a
    // fresh try after 24 h (or on the next save), and park it in `vec_queue`.
    if (candidates.length > 0 && readyRows.length === 0) {
      for (const c of candidates) this.#strikes.delete(c.inputKey);
      this.#clearRetryVecsFor(atomId, token);
      await this.kernel.vecFailQueue(atomId, token, this.#now() + this.parkMs);
      return "ok";
    }

    // Successful embed path resets the circuit breaker and clears transient error state.
    this.#breakerStreak = 0;
    this.#breakerUntilMs = 0;
    this.#outageStartedAtMs = null;
    this.#lastErrorKind = null;
    this.#lastErrorStatus = null;
    this.#lastFailureAtMs = null;

    const written = await this.kernel.vecWriteAtom({
      atomId,
      gen,
      token,
      rows: readyRows,
    });
    this.#clearRetryVecsFor(atomId, token);
    if (!written.ok) {
      if (written.reason === "off") return "stop_off";
      if (written.reason === "gen_mismatch") return "stop_gen";
      if (written.reason === "dim_mismatch") return "stop_model_changed";
      // "stale_token" or "ineligible": discard cleanly with 0 strikes.
      return "ok";
    }
    if (written.rows > 0) {
      this.#writtenSinceLastSync.add(atomId);
      this.#writeEpoch++;
    }
    this.#fillStartedAtMs ??= this.#now();
    this.#fillCompletedNotes++;
    this.#cachedCountsAt = -Infinity;
    return "ok";
  }
}

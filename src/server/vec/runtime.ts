// SM1, SM3, SM6, SM8b, SM8c, SM9, SM10, SM11, SM12, DI14: server runtime wiring
// `VecFiller`, `VecSync`, lazy native `vec-scan` (`bun:ffi` + TS fallback), and the interactive
// question path into the running server. No HTTP/MCP `query` routes or Settings UI live here yet.

import type { Kernel } from "../../kernel/kernel";
import {
  QUERY_TIMEOUT_MS,
  checkOllamaModelLocal,
  embedOnce,
  type EmbedderEndpoint,
  type EmbedderError,
  type EmbedderErrorKind,
} from "../../kernel/vec/embedder";
import { EmbedQueueError, FairEmbedQueue } from "../../kernel/vec/embed-queue";
import { checkProbeVec, VecFiller, type VecFillerOptions, type VecFillerState } from "../../kernel/vec/filler";
import type { VectorHit } from "../../kernel/vec/index";
import { resolveModelSpec } from "../../kernel/vec/models";
import { quantizeInt8 } from "../../kernel/vec/quantize";
import { VecSync } from "../../kernel/vec/sync";
import {
  createVecScanner,
  VEC_BACKEND_AVX2,
  VEC_BACKEND_NEON,
  VEC_BACKEND_SCALAR,
  VEC_BACKEND_TS,
  vecScanTs,
  type VecScanFn,
  type VecScanner,
  type VecScannerOptions,
} from "../../kernel/vec-scan";
import type { VecConfigState, VecModelState } from "../../kernel/vec-store";
import type { Log } from "../serve";

export type VecDisclosure = "off" | "local_ollama" | "local_other" | "outside" | "stopped_needs_consent";
export type VecEndpointKind = "ollama_local" | "typed";
export type VecMeaningState = "on" | "off" | "catching_up" | "unavailable";
export type VecBackendName = "native" | "TypeScript";
export type VecBackendDetail = "scalar" | "neon" | "avx2" | "TypeScript";

export interface VecEndpointConfig {
  readonly kind: VecEndpointKind;
  readonly endpoint: EmbedderEndpoint;
  /** True when configured via `A47` start settings (cannot be changed by requests). */
  readonly lockedByStartSetting?: boolean;
  /** True when an endpoint on loopback is not Ollama (cannot report `remote_host`/`remote_model`). */
  readonly isLocalOther?: boolean;
  /** True when the configured endpoint is already known to leave the machine (e.g. remote HTTPS or private HTTP). */
  readonly leavesMachine?: boolean;
}

export interface VecPublicStatus {
  readonly enabled: boolean;
  readonly disclosure: VecDisclosure;
}

export interface VecAdminStatus {
  readonly state: VecFillerState;
  readonly disclosure: VecDisclosure;
  readonly calibrated: boolean;
  readonly leavesMachine: boolean;
  readonly gen: number;
  readonly ready: number | null;
  readonly total: number | null;
  readonly parked: number;
  readonly memoryBytes: number;
  readonly memoryCapBytes: number | null;
  readonly nearlyFull: boolean;
  readonly memoryNeededBytes: number | null;
  readonly diskBytes: number;
  readonly etaSeconds: number | null;
  readonly endpointKind: VecEndpointKind | null;
  readonly endpointProtocol: "ollama" | "openai" | null;
  readonly modelId: string | null;
  /** Sanitized URL without userinfo/query/hash for `typed` endpoints only; `null` for local Ollama or off. */
  readonly displayUrl: string | null;
  readonly lockedByStartSetting: boolean;
  readonly lastError: { readonly kind: EmbedderErrorKind | "dim_mismatch" | "probe_mismatch"; readonly status: number | null } | null;
  readonly vectorScan: VecBackendName | null;
  readonly vectorScanDetail: VecBackendDetail | null;
}

export interface VecQuestionRequest {
  readonly question: string;
  readonly ownerId: string;
  readonly lane: "person" | "agent";
  readonly limit?: number;
  readonly allowedAtomIds?: ReadonlySet<string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type VecEmbedQuestionResult =
  | {
      readonly ok: true;
      readonly gen: number;
      readonly modelId: string;
      readonly calibrated: boolean;
      readonly sureHigh: number | null;
      readonly sureMid: number | null;
      readonly sureMarginFloor: number | null;
      readonly sureMarginGap: number | null;
      readonly doorMid: number | null;
      readonly doorSpread: number | null;
      readonly qVec: { readonly values: Int8Array; readonly scale: number };
      readonly vectorScan: VecBackendName;
    }
  | {
      readonly ok: false;
      readonly meaning: "off" | "unavailable";
      readonly gen: number;
    };

export type VecSyncAndScanResult =
  | {
      readonly ok: true;
      readonly gen: number;
      readonly hits: readonly VectorHit[];
      readonly lastSeq: number;
    }
  | {
      readonly ok: false;
      readonly meaning: "off" | "unavailable";
      readonly gen: number;
    };

export type VecMeaningSearchResult =
  | {
      readonly ok: true;
      readonly meaning: "on" | "catching_up";
      readonly gen: number;
      readonly modelId: string;
      readonly calibrated: boolean;
      readonly sureHigh: number | null;
      readonly sureMid: number | null;
      readonly sureMarginFloor: number | null;
      readonly sureMarginGap: number | null;
      readonly hits: readonly VectorHit[];
      readonly vectorScan: VecBackendName;
    }
  | {
      readonly ok: false;
      readonly meaning: "off" | "unavailable";
      readonly gen: number;
    };

export interface VecRuntimeOptions {
  readonly kernel: Kernel;
  readonly log: Log;
  readonly dataDirPath: string;
  /** Optional endpoint resolver (`null` = unconfigured; updated dynamically on model change). */
  readonly endpoint?: VecEndpointConfig | (() => VecEndpointConfig | null) | null;
  /** Optional gen-pinned endpoint resolver ensuring multi-replica reads/writes never reuse a stale address. */
  readonly ensureEndpointForGen?: (gen: number) => Promise<VecEndpointConfig | null>;
  /** Optional override for `VectorIndex` RAM cap in bytes (default: `computeRamCapBytes()`). */
  readonly maxBytes?: number | null;
  /** Optional `createVecScanner` overrides (for tests). */
  readonly scannerOptions?: Omit<VecScannerOptions, "dataDirPath" | "warn">;
  /** Optional filler timing overrides (for tests). */
  readonly filler?: Partial<
    Pick<
      VecFillerOptions,
      | "quietMs"
      | "leaseMs"
      | "embedBatchSize"
      | "embedTimeoutMs"
      | "backfillBatchSize"
      | "drainBatchSize"
      | "noteRestMs"
      | "backfillRestMs"
      | "syncDuringFillIntervalMs"
      | "pgSlowPollMs"
      | "baseBackoffMs"
      | "maxBackoffMs"
      | "longBackoffAfterMs"
      | "longBackoffMs"
      | "parkMs"
      | "maxStrikes"
      | "refusalRetryMs"
      | "statsCacheMs"
      | "probeOnStart"
      | "probeMaxAgeMs"
    >
  >;
  /** Fail-fast cooldown for interactive questions after a failed probe/embed during an outage (default `5_000 ms`). */
  readonly outageAskCooldownMs?: number;
  /** Max age of a successful local Ollama `/api/show` check before re-checking (default `60_000 ms`). */
  readonly showMaxAgeMs?: number;
  /** Cache TTL for `vecDiskBytes()` in `adminStatus()` (default `60_000 ms`). */
  readonly diskStatsCacheMs?: number;
  /** Outage age after which `adminStatus()` triggers one recovery check (default `30_000 ms`). */
  readonly adminRecoveryCheckAfterMs?: number;
  readonly statsCacheMs?: number;
  readonly queue?: FairEmbedQueue;
  readonly now?: () => number;
  readonly random?: () => number;
}

export interface VecRuntime {
  readonly filler: VecFiller;
  readonly sync: VecSync;
  readonly queue: FairEmbedQueue;
  /** Starts the runtime without blocking server startup on probes or RAM loading. */
  start(): void;
  /** Called after `kernel.vecSetModel(model)` or config changes (aborts in-flight questions on off). */
  notifyModelChanged(model: VecModelState | null): void;
  /** Clears outage backoff and wakes the filler immediately (admin "Check again"). */
  retryNow(): void;
  /** Non-admin Settings one-liner: `{ enabled, disclosure }` only. */
  publicStatus(): Promise<VecPublicStatus>;
  /** Admin Settings status snapshot (rate-limited for queue counts and disk bytes). */
  adminStatus(nowMs?: number): Promise<VecAdminStatus>;
  /** Embeds a question outside any DB lock/tx (`SM6`). */
  embedQuestion(req: VecQuestionRequest): Promise<VecEmbedQuestionResult>;
  /** Catches up `VecSync` and scans `VectorIndex` with 3-point `gen` verification (`SM9`, `SM10`). */
  syncAndScan(
    qVec: { readonly values: Int8Array; readonly scale: number },
    expectedGen: number,
    limit: number,
    allowedAtomIds?: ReadonlySet<string>,
  ): Promise<VecSyncAndScanResult>;
  /** Interactive question path (embed -> quantize -> scan); holds zero DB locks across network waits. */
  searchMeaning(req: VecQuestionRequest): Promise<VecMeaningSearchResult>;
  /** Active scanner backend after lazy load, or `null` while off (never triggers `dlopen`). */
  scannerBackend(): { readonly backend: VecBackendName; readonly detail: VecBackendDetail } | null;
  /** Clean shutdown strictly before `kernel.close()`. */
  stop(): Promise<void>;
}

const DEFAULT_OUTAGE_ASK_COOLDOWN_MS = 5_000;
const DEFAULT_SHOW_MAX_AGE_MS = 60_000;
const DEFAULT_DISK_STATS_CACHE_MS = 60_000;
const DEFAULT_ADMIN_RECOVERY_AFTER_MS = 30_000;
const DEFAULT_ADMIN_RECOVERY_WAIT_MS = 2_000;
const DEFAULT_STATS_CACHE_MS = 5_000;
const DEFAULT_QUERY_LIMIT = 20;
const MAX_QUERY_LIMIT = 200;
const MAX_SCAN_LIMIT = 1_000;
const NEARLY_FULL_RATIO = 0.8;

function backendDetailOf(id: number): VecBackendDetail {
  if (id === VEC_BACKEND_AVX2) return "avx2";
  if (id === VEC_BACKEND_NEON) return "neon";
  if (id === VEC_BACKEND_SCALAR) return "scalar";
  return "TypeScript";
}

function sanitizeDisplayUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function localOllamaBaseUrl(endpoint: EmbedderEndpoint): string {
  try {
    const u = new URL(endpoint.url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "http://127.0.0.1:11434";
  }
}

/**
 * Step `f` guard: validates interactive meaning hits against the `kernel.reading` snapshot's live
 * `vecMeta()`. If meaning was turned off or `vec_gen` changed between scan and answer, drops all
 * hits and reports `"off"` so the caller answers from words only.
 */
export function acceptMeaningHitsForSnapshot(
  result: VecMeaningSearchResult,
  snapshotMeta: Pick<VecConfigState, "gen" | "model">,
): { readonly meaning: VecMeaningState; readonly hits: readonly VectorHit[] } {
  if (snapshotMeta.model === null) {
    return { meaning: "off", hits: [] };
  }
  if (!result.ok) {
    return { meaning: result.meaning, hits: [] };
  }
  if (snapshotMeta.gen !== result.gen) {
    return { meaning: "off", hits: [] };
  }
  return { meaning: result.meaning, hits: result.hits };
}

function createLinkedController(timeoutMs: number, callerSignal?: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let isTimedOut = false;
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) {
    controller.abort();
  } else if (callerSignal !== undefined) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    isTimedOut = true;
    controller.abort();
  }, Math.min(2_147_483_647, Math.max(1, timeoutMs)));
  if (typeof timer.unref === "function") timer.unref();
  return {
    controller,
    timedOut: () => isTimedOut,
    dispose: () => {
      clearTimeout(timer);
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

export function openVecRuntime(options: VecRuntimeOptions): VecRuntime {
  const { kernel, log, dataDirPath } = options;
  const now = options.now ?? Date.now;
  const statsCacheMs = Math.max(0, options.statsCacheMs ?? options.filler?.statsCacheMs ?? DEFAULT_STATS_CACHE_MS);
  const diskStatsCacheMs = Math.max(0, options.diskStatsCacheMs ?? DEFAULT_DISK_STATS_CACHE_MS);
  const showMaxAgeMs = Math.max(0, options.showMaxAgeMs ?? DEFAULT_SHOW_MAX_AGE_MS);
  const adminRecoveryCheckAfterMs = Math.max(0, options.adminRecoveryCheckAfterMs ?? DEFAULT_ADMIN_RECOVERY_AFTER_MS);
  const outageAskCooldownMs = Math.max(0, options.outageAskCooldownMs ?? DEFAULT_OUTAGE_ASK_COOLDOWN_MS);
  const probeMaxAgeMs = Math.max(1, options.filler?.probeMaxAgeMs ?? 60 * 60 * 1_000);
  const getConfig = (): VecEndpointConfig | null => {
    if (options.endpoint === undefined || options.endpoint === null) return null;
    return typeof options.endpoint === "function" ? options.endpoint() : options.endpoint;
  };
  const resolveConfigForGen = async (gen: number): Promise<VecEndpointConfig | null> => {
    if (options.ensureEndpointForGen !== undefined) {
      return await options.ensureEndpointForGen(gen);
    }
    return getConfig();
  };

  let stopped = false;
  let configEpoch = 0;
  let scanner: VecScanner | null = null;
  let activeScannerInfo: { readonly backend: VecBackendName; readonly detail: VecBackendDetail } | null = null;
  let lastQuestionFailAtMs = -Infinity;
  let lastAdminRetryAtMs = -Infinity;
  let cachedDiskBytes = 0;
  let cachedDiskBytesAtMs = -Infinity;
  let lastShowOk: { readonly gen: number; readonly epoch: number; readonly atMs: number } | null = null;
  let ollamaRemoteStopped: { readonly gen: number; readonly epoch: number } | null = null;
  let activeShow: {
    readonly gen: number;
    readonly epoch: number;
    readonly controller: AbortController;
    readonly promise: Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly reason: "needs_consent" }
      | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
    >;
  } | null = null;
  let activeProbe: {
    readonly gen: number;
    readonly epoch: number;
    readonly controller: AbortController;
    readonly promise: Promise<
      | { readonly status: "ok" }
      | { readonly status: "model_changed"; readonly reason: "dim_mismatch" | "probe_mismatch" }
      | { readonly status: "unavailable"; readonly error: EmbedderError }
    >;
  } | null = null;
  const activeQuestionControllers = new Set<AbortController>();

  const releaseScanner = () => {
    activeScannerInfo = null;
    if (scanner !== null) {
      scanner.close();
      scanner = null;
    }
    sync.resetScan();
  };

  const abortAllQuestions = () => {
    for (const c of activeQuestionControllers) c.abort();
    activeQuestionControllers.clear();
    if (activeShow !== null) {
      activeShow.controller.abort();
      activeShow = null;
    }
    if (activeProbe !== null) {
      activeProbe.controller.abort();
      activeProbe = null;
    }
  };

  // Lazy scanner resolution: NEVER touches `dlopen` or `<dataDir>/native/` while meaning is off.
  const resolveScan = (): VecScanFn => {
    if (scanner === null) {
      scanner = createVecScanner({
        ...options.scannerOptions,
        dataDirPath,
        warn: msg => log.info(msg),
      });
    }
    const id = scanner.backend();
    const detail = backendDetailOf(id);
    if (id === VEC_BACKEND_TS) {
      // Pass `vecScanTs` directly (not the wrapper closure) so `VectorIndex` enables `shareScanTurns = true`.
      activeScannerInfo = { backend: "TypeScript", detail: "TypeScript" };
      scanner.close();
      scanner = null;
      log.info("vector scan: TypeScript (TypeScript)");
      return vecScanTs;
    }
    activeScannerInfo = { backend: "native", detail };
    log.info(`vector scan: native (${detail})`);
    return scanner.scan;
  };

  const raceWithCaller = <T>(
    promise: Promise<T>,
    signal: AbortSignal,
    timeoutMs: number,
    onAbort: () => T,
  ): Promise<T> => {
    if (signal.aborted) return Promise.resolve(onAbort());
    return new Promise<T>(resolve => {
      let settled = false;
      const finish = (val: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", handleAbort);
        resolve(val);
      };
      const handleAbort = () => finish(onAbort());
      const timer = setTimeout(() => finish(onAbort()), Math.min(2_147_483_647, Math.max(1, timeoutMs)));
      if (typeof timer.unref === "function") timer.unref();
      signal.addEventListener("abort", handleAbort, { once: true });
      promise.then(finish, () => finish(onAbort()));
    });
  };

  /**
   * SM11: verifies local default Ollama is still local (`remote_host`/`remote_model` absent/empty)
   * at least every `showMaxAgeMs` (60 s) before sending any probe, note batch, or question.
   * Stops immediately in `needs_consent` (0 texts, 0 probes, 0 timers) if it flips remote;
   * fails closed (`unavailable`) if `/api/show` errors. Outside endpoints are untouched.
   */
  const checkLocalConsent = (
    cfg: VecEndpointConfig,
    meta: VecConfigState,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "needs_consent" }
    | { readonly ok: false; readonly reason: "unavailable"; readonly error: EmbedderError }
  > => {
    if (cfg.kind !== "ollama_local" || meta.model === null) {
      return Promise.resolve({ ok: true });
    }
    const startEpoch = configEpoch;
    const t0 = now();
    if (
      lastShowOk !== null &&
      lastShowOk.gen === meta.gen &&
      lastShowOk.epoch === startEpoch &&
      t0 - lastShowOk.atMs < showMaxAgeMs
    ) {
      return Promise.resolve({ ok: true });
    }
    let entry = activeShow;
    if (entry === null || entry.gen !== meta.gen || entry.epoch !== startEpoch) {
      if (entry !== null && entry.epoch !== startEpoch) {
        entry.controller.abort();
      }
      const showController = new AbortController();
      const showTimeoutMs = Math.max(QUERY_TIMEOUT_MS, timeoutMs);
      const promise = (async () => {
        const show = await checkOllamaModelLocal({
          url: localOllamaBaseUrl(cfg.endpoint),
          model: meta.model!.model_id,
          timeoutMs: showTimeoutMs,
          signal: showController.signal,
        });
        if (showController.signal.aborted || configEpoch !== startEpoch) {
          return { ok: false as const, reason: "unavailable" as const, error: { kind: "aborted" as const } };
        }
        if (!show.ok) {
          return { ok: false as const, reason: "unavailable" as const, error: show.error };
        }
        if (show.remote) {
          lastShowOk = null;
          ollamaRemoteStopped = { gen: meta.gen, epoch: startEpoch };
          filler.noteExternalNeedsConsent(meta.gen);
          for (const c of activeQuestionControllers) c.abort();
          activeQuestionControllers.clear();
          if (activeProbe !== null) {
            activeProbe.controller.abort();
            activeProbe = null;
          }
          return { ok: false as const, reason: "needs_consent" as const };
        }
        lastShowOk = { gen: meta.gen, epoch: startEpoch, atMs: now() };
        ollamaRemoteStopped = null;
        return { ok: true as const };
      })().finally(() => {
        if (activeShow?.promise === promise) activeShow = null;
      });
      entry = { gen: meta.gen, epoch: startEpoch, controller: showController, promise };
      activeShow = entry;
    }
    return raceWithCaller(entry.promise, signal, timeoutMs, () => ({
      ok: false as const,
      reason: "unavailable" as const,
      error: { kind: "aborted" as const },
    }));
  };

  const queue = options.queue ?? new FairEmbedQueue({ now });
  const sync = new VecSync({
    kernel,
    maxBytes: options.maxBytes,
    resolveScan,
    now,
  });
  const checkConsentForFiller = async (meta: VecConfigState, signal: AbortSignal) => {
    const cfg = await resolveConfigForGen(meta.gen);
    if (cfg === null) {
      return { ok: false as const, reason: "unavailable" as const, error: { kind: "invalid_endpoint" as const } };
    }
    if (cfg.kind !== "ollama_local" || meta.model === null) {
      return { ok: true as const };
    }
    return await checkLocalConsent(cfg, meta, signal, options.filler?.embedTimeoutMs ?? QUERY_TIMEOUT_MS);
  };
  const filler = new VecFiller({
    kernel,
    endpoint: () => getConfig()?.endpoint ?? null,
    ensureEndpoint: options.ensureEndpointForGen !== undefined
      ? async gen => (await options.ensureEndpointForGen!(gen))?.endpoint ?? null
      : undefined,
    sync,
    queue,
    now,
    random: options.random,
    onBeforeProbe: checkConsentForFiller,
    onBeforeBatch: checkConsentForFiller,
    ...options.filler,
  });

  const disclosureOf = (meta: VecConfigState, cfg: VecEndpointConfig | null): VecDisclosure => {
    if (meta.model === null || cfg === null) return "off";
    if (cfg.kind === "ollama_local") {
      if (
        filler.state === "needs_consent" ||
        (ollamaRemoteStopped !== null && ollamaRemoteStopped.gen === meta.gen && ollamaRemoteStopped.epoch === configEpoch)
      ) {
        return "stopped_needs_consent";
      }
      return "local_ollama";
    }
    if (cfg.leavesMachine) return "outside";
    if (cfg.isLocalOther) return "local_other";
    try {
      const u = new URL(cfg.endpoint.url);
      if (u.protocol === "unix:") return "local_other";
      const h = u.hostname.toLowerCase();
      if (h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost") {
        return "local_other";
      }
    } catch {
      return "outside";
    }
    return "outside";
  };

  const ensureInteractiveProbe = (
    cfg: VecEndpointConfig,
    meta: VecConfigState,
    signal: AbortSignal,
    remainingMs: number,
  ): Promise<
    | { readonly status: "ok" }
    | { readonly status: "model_changed"; readonly reason: "dim_mismatch" | "probe_mismatch" }
    | { readonly status: "unavailable"; readonly error: EmbedderError }
  > => {
    const startEpoch = configEpoch;
    let entry = activeProbe;
    if (entry === null || entry.gen !== meta.gen || entry.epoch !== startEpoch) {
      if (entry !== null && entry.epoch !== startEpoch) {
        entry.controller.abort();
      }
      const probeController = new AbortController();
      const probeTimeoutMs = Math.max(QUERY_TIMEOUT_MS, remainingMs);
      const promise = (async () => {
        const model = meta.model!;
        if (cfg.kind === "ollama_local") {
          const consent = await checkLocalConsent(cfg, meta, probeController.signal, probeTimeoutMs);
          if (!consent.ok) {
            if (consent.reason === "needs_consent") {
              return { status: "unavailable" as const, error: { kind: "policy_denied" as const } };
            }
            if (consent.error.kind === "aborted" || probeController.signal.aborted || configEpoch !== startEpoch) {
              return { status: "unavailable" as const, error: { kind: "aborted" as const } };
            }
            filler.noteExternalProbeUnavailable(consent.error, now());
            lastQuestionFailAtMs = now();
            return { status: "unavailable" as const, error: consent.error };
          }
        }
        const probe = await checkProbeVec(cfg.endpoint, model, {
          timeoutMs: probeTimeoutMs,
          signal: probeController.signal,
        });
        if (probeController.signal.aborted || configEpoch !== startEpoch) {
          return { status: "unavailable" as const, error: { kind: "aborted" as const } };
        }
        if (probe.status === "model_changed") {
          filler.noteExternalModelChanged(meta.gen, probe.reason);
          return probe;
        }
        if (probe.status === "unreachable") {
          if (probe.error.kind !== "aborted") {
            filler.noteExternalProbeUnavailable(probe.error, now());
            lastQuestionFailAtMs = now();
          }
          return { status: "unavailable" as const, error: probe.error };
        }
        filler.noteExternalProbeOk(meta.gen, now());
        return { status: "ok" as const };
      })().finally(() => {
        if (activeProbe?.promise === promise) activeProbe = null;
      });
      entry = { gen: meta.gen, epoch: startEpoch, controller: probeController, promise };
      activeProbe = entry;
    }
    return raceWithCaller(entry.promise, signal, remainingMs, () => ({
      status: "unavailable" as const,
      error: { kind: "aborted" as const },
    }));
  };

  return {
    filler,
    sync,
    queue,
    start() {
      if (stopped) return;
      filler.start();
    },
    notifyModelChanged(model: VecModelState | null) {
      configEpoch++;
      lastShowOk = null;
      ollamaRemoteStopped = null;
      cachedDiskBytesAtMs = -Infinity;
      lastQuestionFailAtMs = -Infinity;
      lastAdminRetryAtMs = -Infinity;
      abortAllQuestions();
      if (model === null) {
        cachedDiskBytes = 0;
        releaseScanner();
      }
      filler.notifyModelChanged(model);
    },
    retryNow() {
      configEpoch++;
      lastShowOk = null;
      ollamaRemoteStopped = null;
      lastQuestionFailAtMs = -Infinity;
      lastAdminRetryAtMs = -Infinity;
      if (activeShow !== null) {
        activeShow.controller.abort();
        activeShow = null;
      }
      if (activeProbe !== null) {
        activeProbe.controller.abort();
        activeProbe = null;
      }
      filler.retryNow();
    },
    scannerBackend() {
      return filler.state === "off" ? null : activeScannerInfo;
    },
    async publicStatus(): Promise<VecPublicStatus> {
      const meta = await kernel.vecMeta();
      const cfg = await resolveConfigForGen(meta.gen);
      const disclosure = disclosureOf(meta, cfg);
      const enabled = meta.model !== null && disclosure !== "stopped_needs_consent";
      return { enabled, disclosure };
    },
    async adminStatus(nowMs = now()): Promise<VecAdminStatus> {
      const meta = await kernel.vecMeta();
      if (meta.model === null && activeScannerInfo !== null) {
        releaseScanner();
      }
      // Change #4: if Settings is opened after an outage with no background timer (empty queue),
      // trigger one bounded recovery attempt when the last failure is older than ~30 s.
      if (
        meta.model !== null &&
        filler.state === "unavailable" &&
        filler.lastFailureAtMs !== null &&
        nowMs - filler.lastFailureAtMs >= adminRecoveryCheckAfterMs &&
        nowMs - lastAdminRetryAtMs >= adminRecoveryCheckAfterMs
      ) {
        lastAdminRetryAtMs = nowMs;
        lastQuestionFailAtMs = -Infinity;
        lastShowOk = null;
        filler.retryNow();
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, DEFAULT_ADMIN_RECOVERY_WAIT_MS);
          if (typeof timer.unref === "function") timer.unref();
          filler.idle().finally(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      } else if (
        meta.model !== null &&
        filler.state === "needs_consent" &&
        nowMs - lastAdminRetryAtMs >= adminRecoveryCheckAfterMs
      ) {
        // SM11: opening Settings when stopped in `needs_consent` performs one bounded `/api/show`
        // check on 127.0.0.1 (at most once per 30 s) — zero text and zero probe unless local again.
        const localCfg = await resolveConfigForGen(meta.gen);
        if (localCfg !== null && localCfg.kind === "ollama_local") {
          const startEpoch = configEpoch;
          lastAdminRetryAtMs = nowMs;
          lastShowOk = null;
          const showCtrl = new AbortController();
          let showRes: Awaited<ReturnType<typeof checkLocalConsent>>;
          try {
            showRes = await checkLocalConsent(localCfg, meta, showCtrl.signal, DEFAULT_ADMIN_RECOVERY_WAIT_MS);
          } finally {
            showCtrl.abort();
          }
          if (showRes.ok && !stopped && configEpoch === startEpoch && filler.state === "needs_consent") {
            lastQuestionFailAtMs = -Infinity;
            filler.retryNow();
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, DEFAULT_ADMIN_RECOVERY_WAIT_MS);
              if (typeof timer.unref === "function") timer.unref();
              filler.idle().finally(() => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        }
      }
      const fs = await filler.status(nowMs);
      const syncStatus = sync.status();
      const cfg = await resolveConfigForGen(meta.gen);
      if (meta.model === null) {
        cachedDiskBytes = 0;
        cachedDiskBytesAtMs = nowMs;
      } else if (nowMs - cachedDiskBytesAtMs >= diskStatsCacheMs) {
        cachedDiskBytes = await kernel.vecDiskBytes();
        cachedDiskBytesAtMs = nowMs;
      }
      const isOff = meta.model === null || cfg === null || fs.state === "off";
      const pending = fs.ready !== null && fs.total !== null ? Math.max(0, fs.total - fs.ready) : null;
      const memoryCapBytes = syncStatus.maxBytes;
      const nearlyFull = memoryCapBytes !== null && memoryCapBytes > 0 && syncStatus.byteSize >= memoryCapBytes * NEARLY_FULL_RATIO;
      const disclosure = disclosureOf(meta, cfg);
      return {
        state: isOff ? "off" : fs.state,
        disclosure,
        calibrated: meta.model?.calibrated === true,
        leavesMachine: disclosure === "outside",
        gen: fs.gen,
        ready: fs.ready,
        total: fs.total,
        parked: fs.parked,
        memoryBytes: syncStatus.byteSize,
        memoryCapBytes,
        nearlyFull,
        memoryNeededBytes: fs.state === "oom" ? syncStatus.oomWantedBytes : null,
        diskBytes: meta.model === null ? 0 : cachedDiskBytes,
        etaSeconds: fs.state === "preparing" ? filler.etaSeconds(pending, nowMs) : null,
        endpointKind: isOff || cfg === null ? null : cfg.kind,
        endpointProtocol: isOff || cfg === null ? null : cfg.endpoint.protocol,
        modelId: meta.model?.model_id ?? null,
        displayUrl: !isOff && cfg?.kind === "typed" ? sanitizeDisplayUrl(cfg.endpoint.url) : null,
        lockedByStartSetting: cfg?.lockedByStartSetting === true,
        lastError: fs.lastErrorKind === null ? null : { kind: fs.lastErrorKind, status: fs.lastErrorStatus },
        vectorScan: isOff ? null : (activeScannerInfo?.backend ?? null),
        vectorScanDetail: isOff ? null : (activeScannerInfo?.detail ?? null),
      };
    },
    async embedQuestion(req: VecQuestionRequest): Promise<VecEmbedQuestionResult> {
      const currentGen = filler.activeGen ?? sync.status().gen;
      if (stopped) return { ok: false, meaning: "unavailable", gen: currentGen };
      const state = filler.state;
      if (state === "off") {
        // Re-check store once in case another replica turned a model on.
        const metaCheck = await kernel.vecMeta();
        if (metaCheck.model === null) return { ok: false, meaning: "off", gen: metaCheck.gen };
      } else if (state === "oom" || state === "model_changed" || state === "needs_consent") {
        return { ok: false, meaning: "unavailable", gen: currentGen };
      }

      const meta = await kernel.vecMeta();
      if (meta.model === null) return { ok: false, meaning: "off", gen: meta.gen };
      if (stopped) return { ok: false, meaning: "unavailable", gen: meta.gen };
      const cfg = await resolveConfigForGen(meta.gen);
      if (cfg === null) return { ok: false, meaning: "unavailable", gen: meta.gen };

      const t0 = now();
      if (filler.state === "unavailable" && t0 - lastQuestionFailAtMs < outageAskCooldownMs) {
        return { ok: false, meaning: "unavailable", gen: meta.gen };
      }

      const timeoutMs = Math.max(1, req.timeoutMs ?? QUERY_TIMEOUT_MS);
      const deadlineAt = t0 + timeoutMs;
      const linked = createLinkedController(timeoutMs, req.signal);
      activeQuestionControllers.add(linked.controller);
      try {
        // SM11: check local Ollama `/api/show` (60 s TTL) BEFORE any probe or question text leaves.
        if (cfg.kind === "ollama_local") {
          const remConsent = deadlineAt - now();
          if (remConsent <= 0) return { ok: false, meaning: "unavailable", gen: meta.gen };
          const consent = await checkLocalConsent(cfg, meta, linked.controller.signal, remConsent);
          if (!consent.ok) {
            if (consent.reason === "unavailable" && consent.error.kind !== "aborted") {
              filler.noteExternalProbeUnavailable(consent.error, now());
              lastQuestionFailAtMs = now();
            }
            return { ok: false, meaning: "unavailable", gen: meta.gen };
          }
        }
        const probeStale =
          filler.probeCheckedForGen !== meta.gen ||
          filler.lastProbeAtMs === null ||
          t0 - filler.lastProbeAtMs >= probeMaxAgeMs ||
          filler.state === "unavailable";
        if (probeStale && options.filler?.probeOnStart !== false) {
          const rem = deadlineAt - now();
          if (rem <= 0) return { ok: false, meaning: "unavailable", gen: meta.gen };
          const probe = await ensureInteractiveProbe(cfg, meta, linked.controller.signal, rem);
          if (stopped || linked.controller.signal.aborted) {
            const afterMeta = await kernel.vecMeta().catch(() => null);
            return {
              ok: false,
              meaning: afterMeta?.model === null ? "off" : "unavailable",
              gen: afterMeta?.gen ?? meta.gen,
            };
          }
          if (probe.status !== "ok") {
            return { ok: false, meaning: "unavailable", gen: meta.gen };
          }
        }

        const resolved = resolveModelSpec(meta.model.model_id);
        const queryText = resolved.queryPrefix.length > 0 ? `${resolved.queryPrefix}${req.question}` : req.question;
        const embedEndpoint: EmbedderEndpoint = {
          ...cfg.endpoint,
          model: meta.model.model_id,
          expectedDim: meta.model.dim,
        };

        const remainingBeforeQueue = deadlineAt - now();
        if (remainingBeforeQueue <= 0) return { ok: false, meaning: "unavailable", gen: meta.gen };

        let embedRes;
        try {
          embedRes = await queue.enqueue(
            {
              ownerId: req.ownerId,
              lane: req.lane,
              timeoutMs: remainingBeforeQueue,
              signal: linked.controller.signal,
            },
            (remainingMs, qSignal) =>
              (async () => {
                // Re-check 60 s `/api/show` TTL AFTER waiting in FairEmbedQueue right before sending.
                if (cfg.kind === "ollama_local") {
                  const isStoppedForConsent = () => filler.state === "needs_consent";
                  if (qSignal?.aborted || isStoppedForConsent()) {
                    return { ok: false as const, error: { kind: "aborted" as const } };
                  }
                  const consent = await checkLocalConsent(cfg, meta, qSignal ?? linked.controller.signal, remainingMs);
                  if (!consent.ok) {
                    if (consent.reason === "needs_consent") {
                      return { ok: false as const, error: { kind: "aborted" as const } };
                    }
                    return { ok: false as const, error: consent.error };
                  }
                  if (qSignal?.aborted || isStoppedForConsent()) {
                    return { ok: false as const, error: { kind: "aborted" as const } };
                  }
                }
                return embedOnce(embedEndpoint, [queryText], {
                  timeoutMs: remainingMs,
                  signal: qSignal,
                });
              })(),
          );
        } catch (err) {
          if (stopped || linked.controller.signal.aborted) {
            const afterMeta = await kernel.vecMeta().catch(() => null);
            return {
              ok: false,
              meaning: afterMeta?.model === null ? "off" : "unavailable",
              gen: afterMeta?.gen ?? meta.gen,
            };
          }
          if (err instanceof EmbedQueueError) {
            // Busy queue timeouts/fullness are local contention, not an unreachable embedder.
            return { ok: false, meaning: "unavailable", gen: meta.gen };
          }
          filler.noteExternalProbeUnavailable({ kind: "timeout" }, now());
          lastQuestionFailAtMs = now();
          return { ok: false, meaning: "unavailable", gen: meta.gen };
        }

        if (stopped || linked.controller.signal.aborted) {
          const afterMeta = await kernel.vecMeta().catch(() => null);
          return {
            ok: false,
            meaning: afterMeta?.model === null ? "off" : "unavailable",
            gen: afterMeta?.gen ?? meta.gen,
          };
        }
        if (!embedRes.ok) {
          if (embedRes.error.kind === "dim_mismatch") {
            filler.noteExternalModelChanged(meta.gen, "dim_mismatch");
          } else if (embedRes.error.kind !== "aborted") {
            filler.noteExternalProbeUnavailable(embedRes.error, now());
            lastQuestionFailAtMs = now();
          }
          return { ok: false, meaning: "unavailable", gen: meta.gen };
        }
        if (embedRes.dim !== meta.model.dim) {
          filler.noteExternalModelChanged(meta.gen, "dim_mismatch");
          return { ok: false, meaning: "unavailable", gen: meta.gen };
        }

        // Question succeeded — clear any stale failure cooldown.
        lastQuestionFailAtMs = -Infinity;
        const marginFallback = meta.model.calibrated ? resolveModelSpec(meta.model.model_id) : null;
        const sureMarginFloor =
          meta.model.sure_margin_floor !== undefined
            ? meta.model.sure_margin_floor
            : (marginFallback?.sureMarginFloor ?? null);
        const sureMarginGap =
          meta.model.sure_margin_gap !== undefined
            ? meta.model.sure_margin_gap
            : (marginFallback?.sureMarginGap ?? null);
        const doorMid =
          meta.model.door_mid !== undefined
            ? meta.model.door_mid
            : (marginFallback?.doorMid ?? null);
        const doorSpread =
          meta.model.door_spread !== undefined
            ? meta.model.door_spread
            : (marginFallback?.doorSpread ?? null);

        return {
          ok: true,
          gen: meta.gen,
          modelId: meta.model.model_id,
          calibrated: meta.model.calibrated,
          sureHigh: meta.model.sure_high,
          sureMid: meta.model.sure_mid,
          sureMarginFloor,
          sureMarginGap,
          doorMid,
          doorSpread,
          qVec: quantizeInt8(embedRes.vectors[0]!),
          vectorScan: activeScannerInfo?.backend ?? "TypeScript",
        };
      } finally {
        activeQuestionControllers.delete(linked.controller);
        linked.dispose();
        void linked.timedOut;
      }
    },
    async syncAndScan(
      qVec: { readonly values: Int8Array; readonly scale: number },
      expectedGen: number,
      limit: number,
      allowedAtomIds?: ReadonlySet<string>,
    ): Promise<VecSyncAndScanResult> {
      if (stopped) return { ok: false, meaning: "unavailable", gen: expectedGen };
      const syncRes = await sync.sync();
      if (stopped) {
        const afterMeta = await kernel.vecMeta().catch(() => null);
        return {
          ok: false,
          meaning: afterMeta?.model === null ? "off" : "unavailable",
          gen: afterMeta?.gen ?? expectedGen,
        };
      }
      if (!syncRes.ok) {
        return { ok: false, meaning: "unavailable", gen: expectedGen };
      }
      if (syncRes.state === "off" || syncRes.index === null) {
        return { ok: false, meaning: "off", gen: expectedGen };
      }
      // Never search a newer generation's index with a query embedded for an older generation.
      if (syncRes.index.gen !== expectedGen) {
        return { ok: false, meaning: "unavailable", gen: syncRes.index.gen };
      }

      const clampedLimit = Math.min(Math.max(1, Math.floor(limit)), MAX_SCAN_LIMIT);
      const scanned = await syncRes.index.searchAsync(qVec.values, qVec.scale, clampedLimit, allowedAtomIds);
      if (!scanned.ok) {
        return { ok: false, meaning: "unavailable", gen: syncRes.index.gen };
      }
      if (syncRes.index.gen !== expectedGen) {
        return { ok: false, meaning: "unavailable", gen: syncRes.index.gen };
      }
      return {
        ok: true,
        gen: syncRes.index.gen,
        hits: scanned.hits,
        lastSeq: syncRes.index.stats().lastSeq,
      };
    },
    async searchMeaning(req: VecQuestionRequest): Promise<VecMeaningSearchResult> {
      const emb = await this.embedQuestion(req);
      if (!emb.ok) return emb;
      const limit = Math.min(Math.max(1, Math.floor(req.limit ?? DEFAULT_QUERY_LIMIT)), MAX_QUERY_LIMIT);
      const scanRes = await this.syncAndScan(emb.qVec, emb.gen, limit, req.allowedAtomIds);
      if (!scanRes.ok) return scanRes;
      const meaning: "on" | "catching_up" = filler.state === "preparing" ? "catching_up" : "on";
      return {
        ok: true,
        meaning,
        gen: scanRes.gen,
        modelId: emb.modelId,
        calibrated: emb.calibrated,
        sureHigh: emb.sureHigh,
        sureMid: emb.sureMid,
        sureMarginFloor: emb.sureMarginFloor,
        sureMarginGap: emb.sureMarginGap,
        hits: scanRes.hits,
        vectorScan: emb.vectorScan,
      };
    },
    async stop() {
      stopped = true;
      abortAllQuestions();
      await filler.close();
      sync.clear();
      releaseScanner();
    },
  };
}

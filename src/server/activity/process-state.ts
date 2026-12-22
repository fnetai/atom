// CL10 (AC5, AC6, DI14): PostgreSQL `process_state` synchronization and strict allowlist validation.
// Publishes this replica's sanitized flow process and cooldown snapshot strictly on lifecycle
// transitions (coalesced to <= 1/s), refreshes a 45 s TTL every 15 s ONLY while at least one
// process or cooldown is active, and deletes the row immediately when empty or on shutdown.

import { randomBytes } from "node:crypto";
import type { Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import {
  isArchiveRelativeFile,
  MAX_ENDED_RECORDS,
  MAX_RECORD_NAMES,
  PROCESS_UUID_RE,
  sanitizeDescendantNames,
  type ProcessEndReason,
  type ProcessFirstAsker,
  type ProcessKind,
} from "../../process/records";
import type {
  Flows,
  PoolEndedProcessSnapshot,
  PoolHeldSnapshot,
  PoolProcessSnapshot,
  PoolSnapshot,
} from "../flows/pool";
import type { Log } from "../serve";

/** CL10: row TTL in milliseconds (45 s). */
export const PROCESS_STATE_TTL_MS = 45_000;
/** CL10: active-only TTL refresh interval in milliseconds (15 s). */
export const PROCESS_STATE_REFRESH_MS = 15_000;
/** CL10: minimum interval between upserts per replica (<= 1/s). */
export const PROCESS_STATE_MIN_INTERVAL_MS = 1_000;
/** CL10: maximum combined entries (`processes` + `held`) accepted in one snapshot. */
export const PROCESS_STATE_MAX_ENTRIES = 256;
/** CL10: maximum UTF-8 JSON payload size accepted in `process_state` (64 KiB). */
export const PROCESS_STATE_MAX_BYTES = 64 * 1024;

const SAFE_REPLICA_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_SIGNAL_RE = /^SIG[A-Z0-9_]{1,16}$/;
const END_REASONS = new Set<ProcessEndReason>([
  "idle",
  "revoked",
  "evicted",
  "timeout",
  "self",
  "unloadable",
  "stopping",
  "person",
  "limit",
]);
const FIRST_KINDS = new Set<ProcessFirstAsker["kind"]>(["address", "trigger", "run"]);
const PROCESS_KINDS = new Set<ProcessKind>(["flow", "service"]);
const MAX_FIRST_ID_LEN = 128;

export interface SanitizedProcessState {
  limits: {
    processes: number;
    runsPerProcess: number;
    changeRunsPerProcess: number;
    idleSeconds: number;
    runSeconds: number;
  };
  processes: PoolProcessSnapshot[];
  held: PoolHeldSnapshot[];
}

export interface ProcessStateSyncOptions {
  kernel: Kernel;
  flows: Flows;
  replicaId?: string | null;
  now?: () => number;
  log?: Log;
  /** Test overrides for deterministic timing. */
  ttlMs?: number;
  refreshMs?: number;
  minIntervalMs?: number;
}

export interface ProcessStateSync {
  readonly replicaId: string;
  /** Number of `process_state` upserts performed (for DI14 zero-idle-writes tests). */
  readonly writeCount: number;
  /** Number of currently active timers (for DI14 zero-idle-timers tests). */
  readonly timerCount: number;
  /** Immediately flushes the current snapshot (for tests). */
  flushNow(): Promise<void>;
  /** Stops syncing, clears timers, and removes this replica's row from `process_state`. */
  stop(): Promise<void>;
}

/** Generates a safe opaque ASCII replica label when `AVIOOS_REPLICA_ID` is unset. */
export function defaultReplicaId(): string {
  return `replica-${randomBytes(6).toString("hex")}`;
}

export function isValidReplicaId(value: string): boolean {
  return SAFE_REPLICA_RE.test(value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Maximum JS Date epoch timestamp (`±8.64e15` ms) so `new Date(ms).toISOString()` can never throw RangeError. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;

function isPosNum(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= MAX_EPOCH_MS;
}

function isSafeText(v: unknown, maxLen: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= maxLen && !v.includes("\0");
}

function sanitizeSources(raw: unknown): Array<{ entry: Id; version: string }> | null {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const out: Array<{ entry: Id; version: string }> = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (!isSafeText(item.entry, 255) || !isSafeText(item.version, 128)) return null;
    // CL10/CL12: unconditionally strip runner-supplied `allowedBy` — Atom server is authoritative.
    out.push({ entry: item.entry, version: item.version });
  }
  return out;
}

// Reject C0/C1 control chars, DEL, BiDi overrides/isolates, and Unicode line separators in opaque IDs.
const FIRST_ID_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function sanitizeFirst(raw: unknown): ProcessFirstAsker | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.kind !== "string" || !FIRST_KINDS.has(raw.kind as ProcessFirstAsker["kind"])) return null;
  if (!isSafeText(raw.id, MAX_FIRST_ID_LEN) || FIRST_ID_UNSAFE_RE.test(raw.id)) return null;
  return { kind: raw.kind as ProcessFirstAsker["kind"], id: raw.id };
}

function sanitizeDescendants(raw: unknown): { count: number; names: string[] } | null {
  if (!isPlainObject(raw)) return null;
  if (!isNonNegInt(raw.count) || !Array.isArray(raw.names) || raw.names.length > MAX_RECORD_NAMES) return null;
  const rawNames: string[] = [];
  for (const name of raw.names) {
    if (typeof name !== "string" || name.length > 256) return null;
    rawNames.push(name);
  }
  return { count: raw.count, names: sanitizeDescendantNames(rawNames) };
}

function sanitizeMemoryBytes(raw: unknown): number | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isNonNegInt(raw)) return undefined;
  return raw;
}

/**
 * CL10 / AC5 / PT7: strictly validates and strips a live process snapshot against AC5's allowlist
 * schema. Drops unknown fields (never allowing OS PIDs, `p_uniqueid`, paths, env, output, or
 * runner-supplied `allowedBy`/`endedBy`), caps entries to 256, and ensures serialized UTF-8 size
 * fits within 64 KiB. Strictly carries live `processes[]` and `held[]` only (never `ended[]`).
 */
export function sanitizeProcessSnapshot(raw: unknown): SanitizedProcessState | null {
  if (!isPlainObject(raw)) return null;
  if (!isPlainObject(raw.limits)) return null;
  const lim = raw.limits;
  if (
    !isNonNegInt(lim.processes) ||
    !isNonNegInt(lim.runsPerProcess) ||
    !isNonNegInt(lim.changeRunsPerProcess) ||
    !isNonNegInt(lim.idleSeconds) ||
    !isNonNegInt(lim.runSeconds)
  ) {
    return null;
  }
  if (!Array.isArray(raw.processes) || !Array.isArray(raw.held)) return null;
  if (raw.processes.length + raw.held.length > PROCESS_STATE_MAX_ENTRIES) return null;

  const seenIds = new Set<string>();
  const processes: PoolProcessSnapshot[] = [];
  for (const p of raw.processes) {
    if (!isPlainObject(p)) return null;
    if (typeof p.id !== "string" || !PROCESS_UUID_RE.test(p.id) || seenIds.has(p.id)) return null;
    seenIds.add(p.id);
    const kind: ProcessKind =
      p.kind === undefined ? "flow" : typeof p.kind === "string" && PROCESS_KINDS.has(p.kind as ProcessKind) ? (p.kind as ProcessKind) : (null as never);
    if (kind === null) return null;
    if (p.state !== "loading" && p.state !== "ready" && p.state !== "ending") return null;
    const sources = sanitizeSources(p.sources);
    if (sources === null) return null;
    if (!isSafeText(p.file, 512) || !isArchiveRelativeFile(p.file)) return null;
    const first = p.first === undefined ? { kind: "run" as const, id: "unknown" } : sanitizeFirst(p.first);
    if (first === null) return null;
    if (!isNonNegInt(p.running) || !isNonNegInt(p.waiting) || !isNonNegInt(p.byChange)) return null;
    if (!isPosNum(p.started) || !isPosNum(p.asked)) return null;
    if (p.idleEnds !== undefined && !isPosNum(p.idleEnds)) return null;
    const descendants = p.descendants === undefined ? { count: 0, names: [] } : sanitizeDescendants(p.descendants);
    if (descendants === null) return null;
    const memoryBytes = sanitizeMemoryBytes(p.memoryBytes);
    if (memoryBytes === undefined) return null;
    processes.push({
      id: p.id,
      kind,
      state: p.state,
      sources,
      file: p.file,
      first,
      running: p.state === "ending" ? 0 : p.running,
      waiting: p.state === "ending" ? 0 : p.waiting,
      byChange: p.state === "ending" ? 0 : p.byChange,
      started: p.started,
      asked: p.asked,
      ...(p.state === "ready" && p.idleEnds !== undefined ? { idleEnds: p.idleEnds } : {}),
      descendants,
      memoryBytes,
    });
  }

  const held: PoolHeldSnapshot[] = [];
  for (const h of raw.held) {
    if (!isPlainObject(h)) return null;
    const sources = sanitizeSources(h.sources);
    if (sources === null) return null;
    if (!isSafeText(h.file, 512) || !isArchiveRelativeFile(h.file) || !isPosNum(h.until)) return null;
    held.push({ sources, file: h.file, until: h.until });
  }

  const clean: SanitizedProcessState = {
    limits: {
      processes: lim.processes,
      runsPerProcess: lim.runsPerProcess,
      changeRunsPerProcess: lim.changeRunsPerProcess,
      idleSeconds: lim.idleSeconds,
      runSeconds: lim.runSeconds,
    },
    processes,
    held,
  };
  if (Buffer.byteLength(JSON.stringify(clean), "utf8") > PROCESS_STATE_MAX_BYTES) return null;
  return clean;
}

/**
 * CL12 / PT7: validates runner-reported `ended[]` summaries carried in a separate bounded field
 * beside `snapshot` (`<= 100` entries/frame), completely independent of `CL10` `sanitizeProcessSnapshot`'s
 * 64 KiB live check so `ended[]` can never blind live `processes[]`/`held[]`. Unconditionally strips
 * runner-supplied `allowedBy`, `endedBy`, `output`, `outputReads`, OS PIDs, and paths.
 */
export function sanitizeRunnerEnded(raw: unknown): PoolEndedProcessSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: PoolEndedProcessSnapshot[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_ENDED_RECORDS)) {
    if (!isPlainObject(item)) continue;
    if (typeof item.id !== "string" || !PROCESS_UUID_RE.test(item.id) || seen.has(item.id)) continue;
    const kind = typeof item.kind === "string" && PROCESS_KINDS.has(item.kind as ProcessKind) ? (item.kind as ProcessKind) : null;
    if (kind === null) continue;
    const sources = sanitizeSources(item.sources);
    if (sources === null) continue;
    if (!isSafeText(item.file, 512) || !isArchiveRelativeFile(item.file)) continue;
    const first = sanitizeFirst(item.first);
    if (first === null) continue;
    if (!isPosNum(item.started) || !isPosNum(item.ended)) continue;
    if (typeof item.why !== "string" || !END_REASONS.has(item.why as ProcessEndReason)) continue;
    const descendants = sanitizeDescendants(item.descendants);
    if (descendants === null) continue;
    const stray = item.stray === undefined ? 0 : isNonNegInt(item.stray) ? item.stray : null;
    if (stray === null) continue;
    let exitCode: number | null | undefined;
    let signal: string | null | undefined;
    if (item.why === "self") {
      if (item.exitCode === null || (typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode) && item.exitCode >= 0 && item.exitCode <= 255)) {
        exitCode = item.exitCode;
      }
      if (item.signal === null || (typeof item.signal === "string" && SAFE_SIGNAL_RE.test(item.signal))) {
        signal = item.signal;
      }
    }
    seen.add(item.id);
    out.push({
      id: item.id,
      kind,
      sources,
      file: item.file,
      first,
      started: item.started,
      ended: item.ended,
      why: item.why as ProcessEndReason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      descendants,
      stray,
      output: "remote",
    });
  }
  return out;
}

/** Parses and validates a JSON payload read back from PostgreSQL `process_state`. */
export function parseProcessStatePayload(payload: string): SanitizedProcessState | null {
  if (Buffer.byteLength(payload, "utf8") > PROCESS_STATE_MAX_BYTES) return null;
  try {
    return sanitizeProcessSnapshot(JSON.parse(payload));
  } catch {
    return null;
  }
}

/**
 * CL10: synchronizes local flow process/cooldown lifecycle transitions into PostgreSQL `process_state`.
 * No-op on SQLite (`kernel.processState === null`). Holds zero timers and performs zero writes at idle (`DI14`).
 */
export function openProcessStateSync(options: ProcessStateSyncOptions): ProcessStateSync {
  const { kernel, flows, log } = options;
  const configuredReplicaId =
    options.replicaId && isValidReplicaId(options.replicaId) ? options.replicaId : defaultReplicaId();
  const resolveRowId = (): string | null => {
    if (flows.runnerReplicaId !== undefined) {
      const rid = flows.runnerReplicaId();
      return rid !== null && isValidReplicaId(rid) ? rid : null;
    }
    return configuredReplicaId;
  };
  const backend = kernel.processState;
  if (backend === null) {
    return {
      replicaId: configuredReplicaId,
      writeCount: 0,
      timerCount: 0,
      async flushNow() {},
      async stop() {},
    };
  }

  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? PROCESS_STATE_TTL_MS;
  const refreshMs = options.refreshMs ?? PROCESS_STATE_REFRESH_MS;
  const minIntervalMs = options.minIntervalMs ?? PROCESS_STATE_MIN_INTERVAL_MS;

  let stopped = false;
  let activeRowId: string | null = null;
  let writeCount = 0;
  let lastWriteAt = 0;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let syncing: Promise<void> | null = null;
  let syncAgain = false;

  function clearRefresh(): void {
    if (refreshTimer !== null) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function clearCoalesce(): void {
    if (coalesceTimer !== null) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  }

  function ensureRefresh(): void {
    if (stopped || refreshTimer !== null) return;
    refreshTimer = setInterval(() => {
      void runSync();
    }, refreshMs);
    refreshTimer.unref();
  }

  async function doSync(): Promise<void> {
    if (stopped) return;
    const snap: PoolSnapshot = flows.snapshot();
    const targetRowId = resolveRowId();
    const active = targetRowId !== null && (snap.processes.length > 0 || snap.held.length > 0);
    if (!active) {
      clearRefresh();
      if (activeRowId !== null) {
        try {
          await backend!.remove(activeRowId);
          activeRowId = null;
        } catch (error) {
          log?.error(`process_state remove failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return;
    }

    const sanitized = sanitizeProcessSnapshot(snap);
    if (sanitized === null) {
      log?.error("process_state snapshot exceeded bounds and was skipped");
      return;
    }
    if (activeRowId !== null && activeRowId !== targetRowId) {
      try {
        await backend!.remove(activeRowId);
        activeRowId = null;
      } catch {
        // Best-effort cleanup of previous runner row.
      }
    }
    const t = now();
    try {
      await backend!.upsert(targetRowId, t, t + ttlMs, JSON.stringify(sanitized));
      activeRowId = targetRowId;
      lastWriteAt = t;
      writeCount++;
      if (!stopped) ensureRefresh();
    } catch (error) {
      log?.error(`process_state upsert failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function runSync(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (syncing !== null) {
      syncAgain = true;
      return syncing;
    }
    const run = (async () => {
      do {
        syncAgain = false;
        await doSync();
      } while (syncAgain && !stopped);
    })().finally(() => {
      syncing = null;
    });
    syncing = run;
    return run;
  }

  function scheduleSync(): void {
    if (stopped) return;
    const elapsed = now() - lastWriteAt;
    if (lastWriteAt === 0 || elapsed >= minIntervalMs) {
      clearCoalesce();
      void runSync();
      return;
    }
    if (coalesceTimer !== null) return;
    const delay = Math.max(1, minIntervalMs - elapsed);
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      void runSync();
    }, delay);
    coalesceTimer.unref();
  }

  const unsubscribe = flows.onLifecycle(() => {
    scheduleSync();
  });

  return {
    get replicaId() {
      return resolveRowId() ?? configuredReplicaId;
    },
    get writeCount() {
      return writeCount;
    },
    get timerCount() {
      return (coalesceTimer !== null ? 1 : 0) + (refreshTimer !== null ? 1 : 0);
    },
    async flushNow() {
      clearCoalesce();
      await runSync();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clearCoalesce();
      clearRefresh();
      if (syncing !== null) {
        await syncing.catch(() => {});
      }
      if (activeRowId !== null) {
        try {
          await backend.remove(activeRowId);
          activeRowId = null;
        } catch {
          // Best-effort cleanup on shutdown.
        }
      }
    },
  };
}

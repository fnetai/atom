// CL11, CL12, CL14, CL15: isolated `avioos runner` service — runs user flows in its own
// container/process space with zero database, installation-key, or storage credentials.
// Serves Host-exempt `/health/live` and `/health/ready` probes and a mutually-authenticated
// bidirectional WebSocket channel (`/runner`) with SHA-256-verified on-miss bundle caching,
// <= 20 s heartbeats, F5–F12/VT6/AC3 child-process enforcement, and sanitized AC5 snapshots.

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Id } from "../../../contract/model";
import {
  answerOf,
  BY_CHANGE_AT_ONCE,
  ENDS,
  ENDS_MS,
  IDLE_MS,
  LEFT_MS,
  LOOK_MS,
  READY_MS,
  RUNS_AT_ONCE,
  STOP_MS,
  type Call,
  type PoolEndedProcessSnapshot,
  type PoolHeldSnapshot,
  type PoolLifecycleEvent,
  type PoolProcessSnapshot,
  type PoolSnapshot,
} from "../flows/pool";
import { endings, removeFlowDir, startProcess, type Process, type ProcessExitInfo } from "../flows/process";
import {
  openCrashRecordStore,
  sweepCrashLeftovers,
  touchNoFollow,
  type CrashProcessRef,
  type CrashRecordStore,
} from "../../process/crash";
import { endProcessTree } from "../../process/end";
import { openLinuxReaper, type LinuxReaper } from "../../process/linux-reaper";
import {
  isArchiveRelativeFile,
  openProcessLedger,
  PROCESS_UUID_RE,
  type ProcessEndReason,
  type ProcessFirstAsker,
  type ProcessLedger,
} from "../../process/records";
import { openTreeFollower, type TreeFollower } from "../../process/tree";
import type { Log } from "../serve";
import { DECLARED_NAME, READS_AT_MOST } from "../vault/places";
import {
  AUTH_WINDOW_MS,
  BUNDLE_HEADER_BYTES,
  decodeBundleFrame,
  FILE_HASH_RE,
  MAX_BUNDLE_BYTES,
  MAX_CONTROL_BYTES,
  RUNNER_HEARTBEAT_MS,
  RUNNER_PROTOCOL_VERSION,
  sha256Hex,
  signServerAuth,
  verifyClientAuth,
  type AtomToRunnerMessage,
  type RunnerProcessMeta,
  type RunnerToAtomMessage,
} from "./protocol";
import type { RunnerSettings } from "./settings";

const MAX_CACHED_BUNDLES = 256;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_SEEN_NONCES = 10_000;
const BASE_PROBE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export interface RunnerOptions {
  now?: () => number;
  readyMs?: number;
  /** F6: how long a process told to end has to do so in order. */
  graceMs?: number;
  lookMs?: number;
  heartbeatMs?: number;
  idleMs?: number;
}

export interface StartedRunner {
  readonly port: number;
  readonly urls: string[];
  readonly wsUrl: string;
  readonly runnerId: string;
  readonly openChannels: number;
  readonly timerCount: number;
  readonly pingCount: number;
  readonly processCount: number;
  readonly cachedBundleCount: number;
  /** PT1: runner-local process records (omits server-only `allowedBy`, CL11). */
  readonly processLedger: ProcessLedger;
  /** PT2, DI14: runner-local OS tree follower (0 timers at idle). */
  readonly treeFollower: TreeFollower;
  snapshot(): PoolSnapshot;
  stop(drainMs?: number): Promise<void>;
}

interface ChannelData {
  readonly id: string;
  readonly ts: number;
  readonly clientNonce: string;
  readonly serverNonce: string;
  readonly serverProof: string;
  ws: ServerWebSocket<ChannelData> | null;
  closed: boolean;
}

interface RunnerActiveRun {
  readonly reqId: string;
  readonly channel: ChannelData;
  readonly legToken: string;
  readonly byChange: boolean;
  releasedByChange: boolean;
  settled: boolean;
  reads: number;
  stopTimer: ReturnType<typeof setTimeout> | null;
  clearLate: () => void;
}

interface RunnerProcess {
  /** PT1, PT7: single opaque UUID assigned once at `"loading"` and kept through `"ready"`, `"ending"`, and `"ended"`. */
  readonly id: string;
  readonly key: string;
  readonly digest: string;
  readonly fileHash: string;
  readonly file: string;
  readonly isolated: boolean;
  readonly entry: Id | null;
  readonly version: string | null;
  process: Process | null;
  loaded: Promise<"ready" | "unloadable" | "failed">;
  said: boolean;
  waiting: number;
  runs: Map<number, RunnerActiveRun>;
  started: number;
  asked: number;
  sources: Map<string, { entry: Id; version: string }>;
  first: ProcessFirstAsker;
  recordId: string | null;
  folderUuid: string | null;
  rootCrashRef: CrashProcessRef | null;
  crashRemoved: boolean;
  endReason: ProcessEndReason | null;
  byAtom: boolean;
  ended: boolean;
  afterExitDone: boolean;
  wakeLoad: (() => void) | null;
  notifiedEnding: boolean;
  notifiedExit: boolean;
  ids: number;
  byChange: number;
}

interface HeldRecord {
  until: number;
  file: string;
  sources: Map<string, { entry: Id; version: string }>;
}

interface PendingSecretCallback {
  readonly one: RunnerProcess;
  readonly ipcId: number;
  readonly active: RunnerActiveRun;
  readonly channel: ChannelData;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function probeAnswer(body: unknown, status: number, head: boolean): Response {
  return new Response(head ? null : JSON.stringify(body), { status, headers: BASE_PROBE_HEADERS });
}

function sendJson(ws: ServerWebSocket<ChannelData> | null, msg: RunnerToAtomMessage): void {
  if (ws === null) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Channel closed concurrently.
  }
}

/** Ensures a cache subdirectory is a real owner-only (0700) directory, never following a symlink. */
function ensurePrivateSubdir(dir: string, label: string): void {
  const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AtomError("settings.invalid", `AVIOOS_CACHE/${label} must be a real directory`);
    }
    if (euid !== null && st.uid !== euid) {
      throw new AtomError("settings.invalid", `AVIOOS_CACHE/${label} must be owned by the current user`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new AtomError("settings.invalid", `AVIOOS_CACHE/${label} must not be readable or writable by others (0700)`);
    }
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      return;
    }
    throw error;
  }
}

/** Starts the isolated `avioos runner` WebSocket & probe server (`CL11`, `CL12`, `CL14`, `CL15`). */
export async function startRunner(settings: RunnerSettings, log: Log, options: RunnerOptions = {}): Promise<StartedRunner> {
  const now = options.now ?? (() => Date.now());
  const readyMs = options.readyMs ?? READY_MS;
  const lookMs = options.lookMs ?? LOOK_MS;
  const heartbeatMs = options.heartbeatMs ?? RUNNER_HEARTBEAT_MS;
  const idleMs = options.idleMs ?? IDLE_MS;
  // PT1, PT2, PT14 (#272): opened strictly after cache validation and `Bun.serve` succeed so startup
  // failures never leak a `SIGCHLD` listener or mutate `PR_SET_CHILD_SUBREAPER`.
  const processLedger = openProcessLedger();
  let treeFollower: TreeFollower | null = null;
  let linuxReaper: LinuxReaper | null = null;
  let crashStore: CrashRecordStore | null = null;

  // Bounded 0700 cache root: `bundles/` (strictly keyed by hex SHA-256 `fileHash`) and `running/` (isolated child dirs).
  let tempCacheRoot: string | null = null;
  const cacheRoot =
    settings.cache !== null
      ? realpathSync(settings.cache)
      : (tempCacheRoot = realpathSync(mkdtempSync(join(tmpdir(), "avioos-runner-"))));
  const bundlesDir = join(cacheRoot, "bundles");
  const runningDir = join(cacheRoot, "running");
  ensurePrivateSubdir(bundlesDir, "bundles");
  ensurePrivateSubdir(runningDir, "running");

  // PT12: sweep dead-owner crash leftovers in persistent `AVIOOS_CACHE/running` strictly BEFORE F5's LEFT_MS sweep.
  if (settings.cache !== null) {
    await sweepCrashLeftovers(runningDir, { log });
  }

  // Sweep stale leftover `running/` dirs older than LEFT_MS (1 hour, F5).
  for (const name of readdirSync(runningDir)) {
    try {
      const full = join(runningDir, name);
      if (now() - lstatSync(full).mtimeMs > LEFT_MS) {
        removeFlowDir(full);
      }
    } catch {
      // Ignore concurrent removal.
    }
  }

  // Track cached bundles in LRU order (`fileHash -> byteSize`).
  const bundleCache = new Map<string, number>();
  let totalCacheBytes = 0;
  for (const name of readdirSync(bundlesDir)) {
    if (!name.endsWith(".js")) continue;
    const hash = name.slice(0, -3);
    if (!FILE_HASH_RE.test(hash)) continue;
    try {
      const st = lstatSync(join(bundlesDir, name));
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BUNDLE_BYTES || (st.mode & 0o077) !== 0) {
        rmSync(join(bundlesDir, name), { force: true });
        continue;
      }
      bundleCache.set(hash, st.size);
      totalCacheBytes += st.size;
    } catch {
      // Ignore unreadable leftover.
    }
  }

  function evictBundlesIfNeeded(incomingSize: number): void {
    while (
      bundleCache.size > 0 &&
      (bundleCache.size >= MAX_CACHED_BUNDLES || totalCacheBytes + incomingSize > MAX_CACHE_BYTES)
    ) {
      const oldest = bundleCache.keys().next().value;
      if (oldest === undefined) break;
      const sz = bundleCache.get(oldest) ?? 0;
      bundleCache.delete(oldest);
      totalCacheBytes = Math.max(0, totalCacheBytes - sz);
      try {
        rmSync(join(bundlesDir, `${oldest}.js`), { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  function storeBundle(fileHash: string, bytes: Uint8Array): void {
    if (!FILE_HASH_RE.test(fileHash)) throw new Error("invalid fileHash");
    const existing = bundleCache.get(fileHash);
    if (existing !== undefined) {
      bundleCache.delete(fileHash);
      bundleCache.set(fileHash, existing);
      return;
    }
    evictBundlesIfNeeded(bytes.byteLength);
    const tmpPath = join(bundlesDir, `.tmp-${fileHash}-${process.pid}-${randomBytes(4).toString("hex")}`);
    const dstPath = join(bundlesDir, `${fileHash}.js`);
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, dstPath);
    bundleCache.set(fileHash, bytes.byteLength);
    totalCacheBytes += bytes.byteLength;
  }

  function evictCorruptBundle(fileHash: string, size: number, path: string): void {
    bundleCache.delete(fileHash);
    totalCacheBytes = Math.max(0, totalCacheBytes - size);
    try {
      rmSync(path, { force: true });
    } catch {
      // Ignore unlink failure.
    }
  }

  function readCachedBundle(fileHash: string): Uint8Array | null {
    if (!FILE_HASH_RE.test(fileHash)) return null;
    const size = bundleCache.get(fileHash);
    if (size === undefined) return null;
    const p = join(bundlesDir, `${fileHash}.js`);
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
      fd = openSync(p, openFlags);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_BUNDLE_BYTES || (st.mode & 0o077) !== 0) {
        evictCorruptBundle(fileHash, size, p);
        return null;
      }
      const bytes = new Uint8Array(readFileSync(fd));
      if (sha256Hex(bytes) !== fileHash) {
        log.error(`runner evicted tampered cached bundle ${fileHash}`);
        evictCorruptBundle(fileHash, size, p);
        return null;
      }
      // Touch LRU position.
      bundleCache.delete(fileHash);
      bundleCache.set(fileHash, bytes.byteLength);
      return bytes;
    } catch {
      evictCorruptBundle(fileHash, size, p);
      return null;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  const channels = new Set<ChannelData>();
  const seenNonces = new Map<string, number>();
  const kept = new Map<string, RunnerProcess>();
  /** PT7: started runner processes currently running `F6` + `PT3` cleanup, visible as `state: "ending"` until `afterRootExit`. */
  const endingById = new Map<string, RunnerProcess>();
  /** F6: the processes told to end, whose places are given up already. */
  const leaving = endings(settings.flows);
  /** PT3: all started runner processes whose `ended` (including post-exit PT3 cleanup) has not settled yet. */
  const cleaning = new Set<Promise<void>>();
  const heldUntil = new Map<string, HeldRecord>();
  const ends = new Map<string, number[]>();
  const runsByReqId = new Map<string, { one: RunnerProcess; ipcId: number; active: RunnerActiveRun }>();
  const pendingSecrets = new Map<string, PendingSecretCallback>();
  const waitingAbortByReqId = new Map<string, { channel: ChannelData; abort: () => void }>();

  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lookTimer: ReturnType<typeof setInterval> | null = null;
  let pingCount = 0;
  let drainWaiter: (() => void) | null = null;

  function checkDrained(): void {
    if (stopping && runsByReqId.size === 0 && drainWaiter !== null) {
      const wake = drainWaiter;
      drainWaiter = null;
      wake();
    }
  }

  const limitsObj = (): PoolSnapshot["limits"] => ({
    processes: settings.flows,
    runsPerProcess: RUNS_AT_ONCE,
    changeRunsPerProcess: BY_CHANGE_AT_ONCE,
    idleSeconds: idleMs / 1000,
    runSeconds: settings.flowSeconds,
  });

  function pruneHeld(t: number): boolean {
    let pruned = false;
    for (const [k, rec] of heldUntil) {
      if (rec.until <= t) {
        heldUntil.delete(k);
        pruned = true;
      }
    }
    for (const [k, times] of ends) {
      const recent = times.filter(when => t - when < ENDS_MS);
      if (recent.length === 0) ends.delete(k);
      else if (recent.length !== times.length) ends.set(k, recent);
    }
    return pruned;
  }

  function toLiveSnapshot(one: RunnerProcess, state: "loading" | "ready" | "ending"): PoolProcessSnapshot {
    const rec = processLedger.get(one.id);
    const running = state === "ending" ? 0 : one.runs.size;
    const waiting = state === "ending" ? 0 : one.waiting;
    const byChange = state === "ending" ? 0 : one.byChange;
    return {
      id: one.id,
      kind: "flow",
      state,
      sources: [...one.sources.values()],
      file: one.file,
      first: rec !== undefined ? { kind: rec.first.kind, id: rec.first.id } : { kind: one.first.kind, id: one.first.id },
      running,
      waiting,
      byChange,
      started: one.started,
      asked: one.asked,
      ...(state === "ready" && running === 0 && waiting === 0 ? { idleEnds: one.asked + idleMs } : {}),
      descendants: rec !== undefined ? { count: rec.descendants.count, names: [...rec.descendants.names] } : { count: 0, names: [] },
      memoryBytes: rec !== undefined ? rec.memoryBytes : null,
    };
  }

  function snapshot(): PoolSnapshot {
    const t = now();
    pruneHeld(t);
    const processes: PoolProcessSnapshot[] = [];
    for (const one of kept.values()) {
      if (one.ended) continue;
      processes.push(toLiveSnapshot(one, one.said ? "ready" : "loading"));
    }
    for (const one of endingById.values()) {
      processes.push(toLiveSnapshot(one, "ending"));
    }
    const held: PoolHeldSnapshot[] = [];
    for (const rec of heldUntil.values()) {
      if (rec.until <= t) continue;
      held.push({ sources: [...rec.sources.values()], file: rec.file, until: rec.until });
    }
    return { limits: limitsObj(), processes, held };
  }

  function endedSummaries(): PoolEndedProcessSnapshot[] {
    const records = processLedger.ended();
    const out: PoolEndedProcessSnapshot[] = [];
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i]!;
      if (rec.ended === undefined || rec.why === undefined) continue;
      out.push({
        id: rec.id,
        kind: rec.kind,
        sources: rec.sources.map(s => ({ entry: s.entry, version: s.version })),
        file: rec.file,
        first: { kind: rec.first.kind, id: rec.first.id },
        started: rec.started,
        ended: rec.ended,
        why: rec.why,
        ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
        ...(rec.signal !== undefined ? { signal: rec.signal } : {}),
        descendants: { count: rec.descendants.count, names: [...rec.descendants.names] },
        stray: rec.stray ?? 0,
      });
    }
    return out;
  }

  function syncLookTimer(): void {
    const needed = !stopping && (kept.size > 0 || heldUntil.size > 0);
    if (needed && lookTimer === null) {
      lookTimer = setInterval(() => {
        runLook();
      }, lookMs);
      lookTimer.unref();
    } else if (!needed && lookTimer !== null) {
      clearInterval(lookTimer);
      lookTimer = null;
    }
  }

  function syncHeartbeatTimer(): void {
    const needed = !stopping && channels.size > 0;
    if (needed && heartbeatTimer === null) {
      heartbeatTimer = setInterval(() => {
        if (stopping || channels.size === 0) return;
        for (const ch of [...channels]) {
          if (ch.closed || ch.ws === null) continue;
          try {
            // CL15: Bun empty-payload `ws.ping()` returns 0 on success.
            ch.ws.ping();
            pingCount++;
          } catch {
            handleChannelClose(ch);
          }
        }
        if (channels.size === 0) syncHeartbeatTimer();
      }, heartbeatMs);
      heartbeatTimer.unref();
    } else if (!needed && heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function processMeta(): RunnerProcessMeta[] {
    const out: RunnerProcessMeta[] = [];
    for (const one of kept.values()) {
      if (one.ended) continue;
      out.push({
        key: one.key,
        digest: one.digest,
        file: one.file,
        isolated: one.isolated,
        sources: [...one.sources.values()],
      });
    }
    return out;
  }

  let metadataQueued = false;

  function broadcastSnapshot(event: PoolLifecycleEvent): void {
    syncLookTimer();
    if (channels.size === 0) return;
    const snap = snapshot();
    const meta = processMeta();
    const ended = endedSummaries();
    for (const ch of channels) {
      if (!ch.closed) sendJson(ch.ws, { kind: "snapshot", event, snapshot: snap, processMeta: meta, ended });
    }
  }

  /**
   * Coalesced metadata-only snapshot push (zero extra timers per DI14, omitted `event` so Atom's
   * AC6 `watch: { activity: true }` nudges never fire per request). Keeps Atom's live `running`,
   * `waiting`, `idle_ends`, `descendants`, and `memory_bytes` accurate for `AC5` and `PT7` End.
   * Strictly omits `ended` — ended summaries travel on lifecycle frames and after `ack` only, and
   * Atom retains its cached `ended[]` whenever `msg.ended === undefined`.
   */
  function broadcastMetadata(): void {
    if (stopping || channels.size === 0 || metadataQueued) return;
    metadataQueued = true;
    queueMicrotask(() => {
      metadataQueued = false;
      if (stopping || channels.size === 0) return;
      const snap = snapshot();
      const meta = processMeta();
      for (const ch of channels) {
        if (!ch.closed) sendJson(ch.ws, { kind: "snapshot", snapshot: snap, processMeta: meta });
      }
    });
  }

  function forget(one: RunnerProcess): void {
    if (kept.get(one.key) === one) kept.delete(one.key);
  }

  function notifyEnding(one: RunnerProcess): void {
    if (one.notifiedEnding || one.notifiedExit) return;
    one.notifiedEnding = true;
    broadcastSnapshot("ending");
  }

  function notifyExit(one: RunnerProcess): void {
    if (one.notifiedExit) return;
    one.notifiedExit = true;
    broadcastSnapshot("exited");
  }

  function failRunnerInFlightRuns(one: RunnerProcess): void {
    for (const [ipcId, active] of [...one.runs]) {
      if (active.settled) {
        active.clearLate();
      } else {
        settleRun(one, ipcId, active, { kind: "failed" });
      }
    }
    one.runs.clear();
  }

  function end(one: RunnerProcess, reason: ProcessEndReason): void {
    one.byAtom = true;
    one.ended = true;
    if (one.endReason === null) one.endReason = reason;
    if (one.recordId !== null) {
      const seen = treeFollower?.lookNow(one.recordId);
      if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
        crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
      }
    }
    forget(one);
    one.wakeLoad?.();
    failRunnerInFlightRuns(one);
    if (one.process !== null) {
      if (!one.afterExitDone) endingById.set(one.id, one);
      leaving.end(one.process);
      notifyEnding(one);
    } else {
      if (one.recordId === null && isArchiveRelativeFile(one.file)) {
        try {
          one.recordId = processLedger.start({
            id: one.id,
            kind: "flow",
            sources: [...one.sources.values()].map(s => ({ entry: s.entry, version: s.version })),
            file: one.file,
            first: one.first,
            started: one.started,
          });
          processLedger.end(one.recordId, { ended: now(), why: one.endReason ?? "unloadable", stray: 0 });
        } catch {
          // Best-effort pre-spawn ledger record.
        }
      }
      notifyExit(one);
    }
  }

  function finishRunEntry(one: RunnerProcess, ipcId: number, active: RunnerActiveRun): void {
    active.clearLate();
    one.runs.delete(ipcId);
    runsByReqId.delete(active.reqId);
    if (active.byChange && !active.releasedByChange) {
      active.releasedByChange = true;
      one.byChange = Math.max(0, one.byChange - 1);
    }
    for (const [cbId, pending] of pendingSecrets) {
      if (pending.active === active) pendingSecrets.delete(cbId);
    }
    if (!one.ended) broadcastMetadata();
    checkDrained();
  }

  function settleRun(
    one: RunnerProcess,
    ipcId: number,
    active: RunnerActiveRun,
    outcome: Record<string, unknown>,
    keepUntilReply = false,
  ): void {
    if (active.settled) return;
    active.settled = true;
    if (!keepUntilReply) {
      finishRunEntry(one, ipcId, active);
    } else {
      active.clearLate();
      runsByReqId.delete(active.reqId);
      if (active.byChange && !active.releasedByChange) {
        active.releasedByChange = true;
        one.byChange = Math.max(0, one.byChange - 1);
      }
      for (const [cbId, pending] of pendingSecrets) {
        if (pending.active === active) pendingSecrets.delete(cbId);
      }
      checkDrained();
    }
    if (!active.channel.closed) {
      sendJson(active.channel.ws, { kind: "result", reqId: active.reqId, outcome });
    }
    if (linuxReaper?.mode === "linux.pid1") linuxReaper.trigger();
  }

  function armStopKill(one: RunnerProcess, ipcId: number, active: RunnerActiveRun): void {
    if (active.stopTimer !== null) return;
    const stopTimer = setTimeout(() => {
      if (one.runs.has(ipcId) && !one.ended) {
        end(one, "timeout");
      }
    }, STOP_MS);
    stopTimer.unref();
    active.stopTimer = stopTimer;
  }

  function exited(one: RunnerProcess): void {
    one.ended = true;
    forget(one);
    failRunnerInFlightRuns(one);
    if (one.process !== null && !one.afterExitDone) {
      endingById.set(one.id, one);
      notifyEnding(one);
    } else {
      notifyExit(one);
    }
    if (one.byAtom || !one.said) return;
    const t = now();
    const recent = [...(ends.get(one.key) ?? []), t].filter(when => t - when < ENDS_MS);
    ends.set(one.key, recent);
    if (recent.length >= ENDS) {
      heldUntil.set(one.key, { until: t + ENDS_MS, file: one.file, sources: new Map(one.sources) });
      broadcastSnapshot("held");
    }
  }

  async function afterRootExit(one: RunnerProcess, exitInfo: ProcessExitInfo): Promise<void> {
    let stray: number | undefined;
    const recordId = one.recordId;
    one.recordId = null;
    try {
      if (recordId !== null && treeFollower !== null) {
        const res = await endProcessTree({ recordId, tree: treeFollower, log });
        stray = res.stray;
      }
    } finally {
      one.afterExitDone = true;
      endingById.delete(one.id);
      if (recordId !== null) {
        treeFollower?.untrack(recordId);
        // PT1: a child that exits before `{ ready: true }` without F12 malformed IPC is `"unloadable"`.
        const why = one.endReason ?? (!one.said ? "unloadable" : "self");
        processLedger.end(recordId, {
          ended: now(),
          why,
          ...(why === "self" ? { exitCode: exitInfo.exitCode, signal: exitInfo.signal } : {}),
          ...(stray !== undefined ? { stray } : {}),
        });
      }
      // PT12: remove `<uuid>.process.json` strictly AFTER `PT3` completes (before `removeFlowDir` / `ended`).
      one.crashRemoved = true;
      if (one.folderUuid !== null) crashStore?.remove(one.folderUuid);
      notifyExit(one);
      linuxReaper?.trigger();
    }
  }

  function runLook(): void {
    const t = now();
    if (pruneHeld(t)) broadcastSnapshot("cooldown_ended");
    for (const one of [...kept.values()]) {
      if (one.ended || one.process === null) continue;
      if (one.runs.size === 0 && one.waiting === 0 && t - one.asked >= idleMs) {
        end(one, "idle");
        continue;
      }
      // F5, PT12: touch both folder and `.process.json` without following symlinks.
      if (crashStore !== null && one.folderUuid !== null) {
        crashStore.touch(one.folderUuid, t);
      } else {
        touchNoFollow(one.process.folder, t);
      }
    }
    linuxReaper?.trigger();
    if (kept.size > 0) broadcastMetadata();
    syncLookTimer();
  }

  function heard(one: RunnerProcess, message: unknown): void {
    if (isObj(message) && message.kind === "secret") {
      const id = message.id;
      const name = message.name;
      if (
        !Number.isSafeInteger(id) ||
        typeof name !== "string" ||
        !DECLARED_NAME.test(name) ||
        Object.keys(message).sort().join(" ") !== "id kind name"
      ) {
        one.ended = true;
        if (one.endReason === null) one.endReason = "self";
        if (one.recordId !== null) {
          const seen = treeFollower?.lookNow(one.recordId);
          if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
            crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
          }
        }
        forget(one);
        if (one.process !== null && !one.afterExitDone) endingById.set(one.id, one);
        leaving.end(one.process);
        notifyEnding(one);
        return;
      }
      const ipcId = id as number;
      const active = one.runs.get(ipcId);
      if (active === undefined || active.settled || !one.isolated || active.channel.closed) {
        one.process?.send({ secret: ipcId });
        return;
      }
      active.reads++;
      if (active.reads > READS_AT_MOST + 1) {
        // Bound runaway unawaited `context.secret()` loops locally while letting Atom reject the 65th read authoritatively.
        one.process?.send({ secret: ipcId, failed: true });
        return;
      }
      const callbackId = randomBytes(12).toString("hex");
      pendingSecrets.set(callbackId, { one, ipcId, active, channel: active.channel });
      sendJson(active.channel.ws, {
        kind: "secret",
        callbackId,
        reqId: active.reqId,
        legToken: active.legToken,
        name,
      });
      return;
    }

    const answer = answerOf(message);
    if (answer === null) {
      one.ended = true;
      if (one.endReason === null) one.endReason = "self";
      if (one.recordId !== null) {
        const seen = treeFollower?.lookNow(one.recordId);
        if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
          crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
        }
      }
      forget(one);
      if (one.process !== null && !one.afterExitDone) endingById.set(one.id, one);
      leaving.end(one.process);
      notifyEnding(one);
      return;
    }
    const active = one.runs.get(answer.id);
    if (active === undefined) return;
    if (active.settled) {
      finishRunEntry(one, answer.id, active);
      return;
    }
    settleRun(one, answer.id, active, answer.outcome as unknown as Record<string, unknown>);
  }

  async function loadProcess(one: RunnerProcess, code: Uint8Array): Promise<"ready" | "unloadable" | "failed"> {
    if (one.ended) return "failed";
    if (!isArchiveRelativeFile(one.file)) {
      forget(one);
      one.ended = true;
      notifyExit(one);
      return "failed";
    }
    let say: (loaded: boolean) => void = () => {};
    const loaded = new Promise<boolean>(resolve => {
      say = resolve;
    });
    one.wakeLoad = () => say(false);
    const folderUuid = crypto.randomUUID();
    try {
      one.process = startProcess(join(runningDir, folderUuid), code, {
        message(message) {
          if (one.ended) return;
          if (one.said) heard(one, message);
          else if (isObj(message) && message.ready === true && Object.keys(message).length === 1) {
            one.said = true;
            say(true);
            broadcastSnapshot("ready");
          } else {
            heard(one, null);
          }
        },
        exit() {
          say(false);
          exited(one);
        },
        afterRootExit(info) {
          return afterRootExit(one, info);
        },
      }, options.graceMs);
      one.folderUuid = folderUuid;
      if (crashStore !== null && crashStore.enabled && !one.crashRemoved) {
        const rootRow = treeFollower?.readProcess(one.process.pid) ?? crashStore.readProcess(one.process.pid);
        if (rootRow !== null && !rootRow.zombie) {
          one.rootCrashRef = {
            pid: rootRow.pid,
            startTime: rootRow.startTime,
            ...(rootRow.uniqueId !== undefined ? { uniqueId: rootRow.uniqueId } : {}),
          };
          crashStore.write(folderUuid, one.rootCrashRef, []);
        }
      }
      const pending = one.process.ended;
      cleaning.add(pending);
      void pending.finally(() => cleaning.delete(pending));
    } catch (error) {
      forget(one);
      one.ended = true;
      notifyExit(one);
      log.error("runner failed to start flow process", error);
      return "failed";
    }
    // PT1, PT2, CL11: record started process locally (strictly omitting `allowedBy` in runner).
    try {
      const initialSources = [...one.sources.values()].map(s => ({ entry: s.entry, version: s.version }));
      one.recordId = processLedger.start({
        id: one.id,
        kind: "flow",
        sources: initialSources,
        file: one.file,
        first: one.first,
        started: one.started,
      });
      treeFollower?.track({
        recordId: one.recordId,
        rootPid: one.process.pid,
        folder: one.process.folder,
        onDescendantsChanged: descendants => {
          if (!one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null && crashStore !== null) {
            const res = crashStore.writeOutcome(one.folderUuid, one.rootCrashRef, descendants);
            if (res.status === "throttled") return res.retryAfterMs;
          }
        },
      });
    } catch (error) {
      forget(one);
      one.ended = true;
      leaving.end(one.process);
      notifyExit(one);
      log.error("runner failed to track flow process", error);
      return "failed";
    }
    const late = setTimeout(() => say(false), readyMs);
    late.unref();
    const ready = await loaded;
    clearTimeout(late);
    one.wakeLoad = null;
    if (ready) return "ready";
    if (one.byAtom || stopping) return "failed";
    heldUntil.set(one.key, { until: now() + ENDS_MS, file: one.file, sources: new Map(one.sources) });
    broadcastSnapshot("held");
    end(one, "unloadable");
    return "unloadable";
  }

  function handleRunRequest(ch: ChannelData, msg: Extract<AtomToRunnerMessage, { kind: "run" }>): void {
    const t = now();
    pruneHeld(t);
    if ((heldUntil.get(msg.key)?.until ?? 0) > t) {
      sendJson(ch.ws, { kind: "result", reqId: msg.reqId, outcome: { kind: "unloadable" } });
      return;
    }

    let one = kept.get(msg.key);
    if (one === undefined) {
      const bundle = readCachedBundle(msg.fileHash);
      if (bundle === null) {
        sendJson(ch.ws, { kind: "need_bundle", reqId: msg.reqId, fileHash: msg.fileHash });
        return;
      }
      if (kept.size >= settings.flows) {
        const idle = [...kept.values()]
          .filter(other => other.runs.size === 0 && other.waiting === 0)
          .sort((a, b) => a.asked - b.asked)[0];
        if (idle === undefined) {
          sendJson(ch.ws, { kind: "result", reqId: msg.reqId, outcome: { kind: "busy" } });
          return;
        }
        end(idle, "evicted");
      }
      const firstAsker: ProcessFirstAsker =
        isObj(msg.first) &&
        (msg.first.kind === "address" || msg.first.kind === "trigger" || msg.first.kind === "run") &&
        typeof msg.first.id === "string" &&
        msg.first.id.length > 0 &&
        msg.first.id.length <= 128
          ? { kind: msg.first.kind, id: msg.first.id }
          : msg.call.trigger !== undefined
            ? { kind: "trigger", id: msg.call.trigger.id }
            : { kind: "run", id: msg.call.run.id };
      one = {
        id: crypto.randomUUID(),
        key: msg.key,
        digest: msg.digest,
        fileHash: msg.fileHash,
        file: msg.file,
        isolated: msg.isolated,
        entry: msg.isolated ? msg.entry : null,
        version: msg.isolated ? msg.version : null,
        process: null,
        loaded: Promise.resolve("ready"),
        said: false,
        waiting: 0,
        runs: new Map(),
        started: t,
        asked: t,
        sources: new Map([[`${msg.entry} ${msg.version}`, { entry: msg.entry, version: msg.version }]]),
        first: firstAsker,
        recordId: null,
        folderUuid: null,
        rootCrashRef: null,
        crashRemoved: false,
        endReason: null,
        byAtom: false,
        ended: false,
        afterExitDone: false,
        wakeLoad: null,
        notifiedEnding: false,
        notifiedExit: false,
        ids: 0,
        byChange: 0,
      };
      kept.set(one.key, one);
      broadcastSnapshot("started");
      one.loaded = loadProcess(one, bundle);
      one.loaded.catch(() => {});
    }

    if (one.runs.size + one.waiting >= RUNS_AT_ONCE) {
      sendJson(ch.ws, { kind: "result", reqId: msg.reqId, outcome: { kind: "busy" } });
      return;
    }
    if (msg.byChange && one.byChange >= BY_CHANGE_AT_ONCE) {
      sendJson(ch.ws, { kind: "result", reqId: msg.reqId, outcome: { kind: "busy" } });
      return;
    }

    const proc = one;
    if (msg.byChange) proc.byChange++;
    proc.asked = t;
    proc.sources.set(`${msg.entry} ${msg.version}`, { entry: msg.entry, version: msg.version });
    if (proc.recordId !== null) {
      processLedger.addSource(proc.recordId, { entry: msg.entry, version: msg.version });
    }
    proc.waiting++;
    if (!proc.said) broadcastMetadata();

    void (async () => {
      let abortedWhileWaiting = false;
      const waitAbort = new Promise<"aborted">(resolve => {
        waitingAbortByReqId.set(msg.reqId, {
          channel: ch,
          abort: () => {
            abortedWhileWaiting = true;
            resolve("aborted");
          },
        });
      });
      let state: "ready" | "unloadable" | "failed" | "aborted";
      try {
        state = await Promise.race([proc.loaded, waitAbort]);
      } catch {
        state = "failed";
      } finally {
        waitingAbortByReqId.delete(msg.reqId);
        proc.waiting = Math.max(0, proc.waiting - 1);
      }
      if (state !== "ready" || abortedWhileWaiting || proc.ended || proc.process === null || ch.closed) {
        if (msg.byChange) proc.byChange = Math.max(0, proc.byChange - 1);
        if (!proc.ended) broadcastMetadata();
        if (!ch.closed) {
          sendJson(ch.ws, {
            kind: "result",
            reqId: msg.reqId,
            outcome: { kind: state === "unloadable" ? "unloadable" : "failed" },
          });
        }
        return;
      }

      const ipcId = ++proc.ids;
      const late = setTimeout(() => {
        const cur = proc.runs.get(ipcId);
        if (cur === undefined || cur.settled) return;
        settleRun(proc, ipcId, cur, { kind: "timeout" }, true);
        proc.process?.send({ stop: ipcId });
        armStopKill(proc, ipcId, cur);
      }, settings.flowSeconds * 1000);
      late.unref();

      const active: RunnerActiveRun = {
        reqId: msg.reqId,
        channel: ch,
        legToken: msg.legToken,
        byChange: msg.byChange,
        releasedByChange: false,
        settled: false,
        reads: 0,
        stopTimer: null,
        clearLate: () => {
          clearTimeout(late);
          if (active.stopTimer !== null) {
            clearTimeout(active.stopTimer);
            active.stopTimer = null;
          }
        },
      };
      proc.runs.set(ipcId, active);
      runsByReqId.set(msg.reqId, { one: proc, ipcId, active });
      if (proc.recordId !== null) treeFollower?.onRunStarted(proc.recordId);
      broadcastMetadata();
      const call = msg.call;
      proc.process.send({
        id: ipcId,
        flow: call.flow,
        params: call.params,
        ...(call.trigger === undefined ? { request: call.request } : { trigger: call.trigger }),
        run: call.run,
        ends: call.ends,
        ...(call.ask === undefined ? {} : { ask: call.ask }),
      });
    })();
  }

  function detachRunBeforeKill(one: RunnerProcess, active: RunnerActiveRun): void {
    active.settled = true;
    active.clearLate();
    runsByReqId.delete(active.reqId);
    if (active.byChange && !active.releasedByChange) {
      active.releasedByChange = true;
      one.byChange = Math.max(0, one.byChange - 1);
    }
    for (const [cbId, pending] of pendingSecrets) {
      if (pending.active === active) pendingSecrets.delete(cbId);
    }
    if (!one.ended) broadcastMetadata();
    checkDrained();
  }

  function handleStopRequest(ch: ChannelData, reqId: string, force = false): void {
    const waitingAbort = waitingAbortByReqId.get(reqId);
    if (waitingAbort !== undefined) {
      if (waitingAbort.channel === ch) waitingAbort.abort();
      return;
    }
    const found = runsByReqId.get(reqId);
    if (found === undefined || found.active.channel !== ch) return;
    if (force && !found.active.settled) {
      detachRunBeforeKill(found.one, found.active);
      if (!found.one.ended && found.one.process !== null) {
        found.one.process.send({ stop: found.ipcId });
        armStopKill(found.one, found.ipcId, found.active);
      }
      return;
    }
    // AC3: cooperative `{ stop }` to abort `context.signal` without killing the shared process.
    if (!found.one.ended && found.one.process !== null) {
      found.one.process.send({ stop: found.ipcId });
    }
  }

  function handleEvictRequest(keys: readonly string[]): void {
    for (const key of keys) {
      const one = kept.get(key);
      if (one !== undefined) end(one, "revoked");
    }
  }

  function handleEndProcessRequest(id: string): void {
    if (!PROCESS_UUID_RE.test(id)) return;
    for (const one of kept.values()) {
      if (one.id === id && !one.ended) {
        end(one, "person");
        return;
      }
    }
  }

  function handleSecretReply(ch: ChannelData, msg: Extract<AtomToRunnerMessage, { kind: "secret_reply" }>): void {
    const pending = pendingSecrets.get(msg.callbackId);
    if (pending === undefined || pending.channel !== ch) return;
    pendingSecrets.delete(msg.callbackId);
    if (pending.one.ended || pending.one.runs.get(pending.ipcId) !== pending.active) return;
    if (msg.failed) {
      if (!pending.active.settled) {
        detachRunBeforeKill(pending.one, pending.active);
      }
      pending.one.process?.send({ secret: pending.ipcId, failed: true });
      pending.one.process?.send({ stop: pending.ipcId });
      armStopKill(pending.one, pending.ipcId, pending.active);
      return;
    }
    if (pending.active.settled) {
      pending.one.process?.send({ secret: pending.ipcId });
      return;
    }
    if (typeof msg.value === "string") {
      pending.one.process?.send({ secret: pending.ipcId, value: msg.value });
    } else {
      pending.one.process?.send({ secret: pending.ipcId });
    }
  }

  function handleChannelClose(ch: ChannelData): void {
    if (ch.closed) return;
    ch.closed = true;
    channels.delete(ch);
    syncHeartbeatTimer();
    for (const [, waiting] of [...waitingAbortByReqId]) {
      if (waiting.channel === ch) waiting.abort();
    }
    for (const [cbId, pending] of [...pendingSecrets]) {
      if (pending.channel === ch) {
        pendingSecrets.delete(cbId);
        if (!pending.one.ended) pending.one.process?.send({ secret: pending.ipcId });
      }
    }
    for (const [, entry] of [...runsByReqId]) {
      if (entry.active.channel === ch) {
        if (!entry.active.settled) {
          detachRunBeforeKill(entry.one, entry.active);
        }
        if (!entry.one.ended && entry.one.process !== null) {
          entry.one.process.send({ stop: entry.ipcId });
          armStopKill(entry.one, entry.ipcId, entry.active);
        }
      }
    }
  }

  const websocket: WebSocketHandler<ChannelData> = {
    maxPayloadLength: BUNDLE_HEADER_BYTES + MAX_BUNDLE_BYTES,
    idleTimeout: 60,
    sendPings: true,
    open(ws) {
      const ch = ws.data;
      ch.ws = ws;
      if (stopping) {
        try {
          ws.close(1001, "going away");
        } catch {
          // Already closed.
        }
        return;
      }
      channels.add(ch);
      syncHeartbeatTimer();
      sendJson(ws, {
        kind: "hello",
        runnerId: settings.runnerId,
        serverNonce: ch.serverNonce,
        serverProof: ch.serverProof,
        limits: limitsObj(),
      });
    },
    message(ws, raw) {
      const ch = ws.data;
      if (ch.closed) return;
      if (typeof raw !== "string") {
        if (stopping) return;
        // CL12: Binary bundle push verified by SHA-256.
        const decoded = decodeBundleFrame(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
        if (decoded === null) {
          ws.close(1008, "invalid bundle frame or digest mismatch");
          return;
        }
        try {
          storeBundle(decoded.fileHash, decoded.bytes);
          sendJson(ws, { kind: "bundle_ok", fileHash: decoded.fileHash });
        } catch (error) {
          log.error("runner failed to cache flow bundle", error);
          sendJson(ws, { kind: "bundle_err", fileHash: decoded.fileHash, reason: "cache_write_failed" });
        }
        return;
      }
      // CL12: strict 2 MiB ceiling on control frames.
      if (Buffer.byteLength(raw, "utf8") > MAX_CONTROL_BYTES) {
        ws.close(1009, "control frame too large");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ws.close(1008, "invalid json");
        return;
      }
      if (!isObj(parsed) || typeof parsed.kind !== "string") {
        ws.close(1008, "invalid message");
        return;
      }
      const msg = parsed as AtomToRunnerMessage;
      switch (msg.kind) {
        case "ack":
          // Send initial snapshot if anything is active or recently ended so a reconnecting Atom sees current state.
          if (kept.size > 0 || endingById.size > 0 || heldUntil.size > 0 || processLedger.ended().length > 0) {
            sendJson(ws, {
              kind: "snapshot",
              event: "ready",
              snapshot: snapshot(),
              processMeta: processMeta(),
              ended: endedSummaries(),
            });
          }
          return;
        case "run":
          if (
            typeof msg.reqId !== "string" ||
            typeof msg.key !== "string" ||
            typeof msg.digest !== "string" ||
            typeof msg.fileHash !== "string" ||
            !FILE_HASH_RE.test(msg.fileHash) ||
            typeof msg.file !== "string" ||
            !isArchiveRelativeFile(msg.file) ||
            typeof msg.isolated !== "boolean" ||
            typeof msg.entry !== "string" ||
            typeof msg.version !== "string" ||
            typeof msg.byChange !== "boolean" ||
            typeof msg.legToken !== "string" ||
            !isObj(msg.call) ||
            !isObj(msg.call.run) ||
            typeof msg.call.run.id !== "string" ||
            (msg.call.trigger !== undefined && (!isObj(msg.call.trigger) || typeof msg.call.trigger.id !== "string"))
          ) {
            ws.close(1008, "invalid run request");
            return;
          }
          if (stopping) {
            sendJson(ws, { kind: "result", reqId: msg.reqId, outcome: { kind: "busy" } });
            return;
          }
          handleRunRequest(ch, msg);
          return;
        case "stop":
          if (typeof msg.reqId === "string") handleStopRequest(ch, msg.reqId, msg.force === true);
          return;
        case "evict":
          if (Array.isArray(msg.keys) && msg.keys.every(k => typeof k === "string")) {
            handleEvictRequest(msg.keys);
          }
          return;
        case "end_process":
          if (typeof msg.id === "string") handleEndProcessRequest(msg.id);
          return;
        case "secret_reply":
          if (typeof msg.callbackId === "string") handleSecretReply(ch, msg);
          return;
        default:
          ws.close(1008, "unknown message kind");
      }
    },
    close(ws) {
      handleChannelClose(ws.data);
    },
  };

  function pruneNonces(t: number): void {
    const cutoff = t - AUTH_WINDOW_MS * 2;
    for (const [n, ts] of seenNonces) {
      if (ts < cutoff) seenNonces.delete(n);
    }
    while (seenNonces.size >= MAX_SEEN_NONCES) {
      const oldest = seenNonces.keys().next().value;
      if (oldest === undefined) break;
      seenNonces.delete(oldest);
    }
  }

  const fetchHandler = (req: Request, server: Server<ChannelData>): Response | undefined => {
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return probeAnswer({ error: "input.invalid" }, 400, false);
    }
    // CL14: Host-exempt `/health/live` and `/health/ready` probes.
    if (pathname === "/health/live" || pathname === "/health/ready") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response(JSON.stringify({ error: "method.unknown" }), {
          status: 405,
          headers: { ...BASE_PROBE_HEADERS, Allow: "GET, HEAD" },
        });
      }
      const head = req.method === "HEAD";
      if (pathname === "/health/live") return probeAnswer({ up: true }, 200, head);
      return probeAnswer({ ready: !stopping }, stopping ? 503 : 200, head);
    }

    if (pathname !== "/runner") {
      return probeAnswer({ error: "path.unknown" }, 404, false);
    }
    if (stopping) {
      return probeAnswer({ error: "store.closed" }, 503, false);
    }
    if (
      req.method !== "GET" ||
      (req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket" ||
      req.headers.get("sec-websocket-key") === null ||
      req.headers.get("sec-websocket-version") !== "13"
    ) {
      return probeAnswer({ error: "input.invalid" }, 400, false);
    }

    // CL12: refuse unauthenticated upgrades BEFORE accepting the WebSocket or reading any frames.
    const ver = req.headers.get("x-runner-version") ?? "";
    const tsRaw = req.headers.get("x-runner-timestamp") ?? "";
    const clientNonce = req.headers.get("x-runner-nonce") ?? "";
    const clientProof = req.headers.get("x-runner-proof") ?? "";
    const ts = /^\d+$/.test(tsRaw) ? Number(tsRaw) : NaN;
    const t = now();
    if (ver !== RUNNER_PROTOCOL_VERSION || !verifyClientAuth(settings.secret, ts, clientNonce, clientProof, t)) {
      return probeAnswer({ error: "permission.denied" }, 401, false);
    }
    pruneNonces(t);
    if (seenNonces.has(clientNonce)) {
      return probeAnswer({ error: "permission.denied" }, 401, false);
    }
    seenNonces.set(clientNonce, t);

    const serverNonce = randomBytes(32).toString("hex");
    const serverProof = signServerAuth(settings.secret, ts, clientNonce, serverNonce, settings.runnerId);
    const data: ChannelData = {
      id: randomBytes(8).toString("hex"),
      ts,
      clientNonce,
      serverNonce,
      serverProof,
      ws: null,
      closed: false,
    };
    const upgraded = server.upgrade(req, { data });
    if (!upgraded) {
      return probeAnswer({ error: "input.invalid" }, 400, false);
    }
    return undefined;
  };

  const servers: Server<ChannelData>[] = [];
  let port = settings.port;
  try {
    for (const hostname of settings.listen) {
      try {
        const srv = Bun.serve<ChannelData>({
          hostname,
          port,
          fetch: fetchHandler,
          websocket,
        });
        if (port === 0 && srv.port !== undefined) port = srv.port;
        servers.push(srv);
      } catch (error) {
        if (settings.listenDefault && hostname === "::1" && servers.length > 0) continue;
        throw error;
      }
    }
  } catch (error) {
    for (const s of servers) s.stop(true);
    if (tempCacheRoot !== null) removeFlowDir(tempCacheRoot);
    throw error;
  }

  const activeTreeFollower = openTreeFollower({
    ledger: processLedger,
    log,
    onScan: () => {
      if (kept.size > 0) broadcastMetadata();
    },
  });
  treeFollower = activeTreeFollower;
  // PT12: write crash records ONLY when `AVIOOS_CACHE` is persistent (never ephemeral temp cache).
  if (settings.cache !== null) {
    crashStore = openCrashRecordStore(runningDir, { log });
  }
  linuxReaper = openLinuxReaper({
    log,
    now,
    isTrackedDescendant: pid => activeTreeFollower.isTrackedDescendant(pid),
  });

  const urls = servers.map(s => s.url.href);
  const firstHost = settings.listen[0]!.includes(":") ? `[${settings.listen[0]}]` : settings.listen[0]!;
  const wsUrl = `ws://${firstHost}:${port}/runner`;

  return {
    port,
    urls,
    wsUrl,
    runnerId: settings.runnerId,
    processLedger,
    treeFollower: activeTreeFollower,
    get openChannels() {
      return channels.size;
    },
    get timerCount() {
      return (heartbeatTimer !== null ? 1 : 0) + (lookTimer !== null ? 1 : 0) + activeTreeFollower.activeTimerCount();
    },
    get pingCount() {
      return pingCount;
    },
    get processCount() {
      return kept.size;
    },
    get cachedBundleCount() {
      return bundleCache.size;
    },
    snapshot,
    stop(drainMs = settings.shutdownSeconds * 1000) {
      if (stopPromise !== null) return stopPromise;
      // CL14: flip `/health/ready` to `503` immediately and drain in-flight runs up to `AVIOOS_SHUTDOWN_SECONDS`.
      stopping = true;
      stopPromise = (async () => {
        if (runsByReqId.size > 0 && drainMs > 0) {
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              if (drainWaiter === done) drainWaiter = null;
              resolve();
            }, drainMs);
            timer.unref();
            drainWaiter = done;
            if (runsByReqId.size === 0) {
              drainWaiter = null;
              done();
            }
          });
        }
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (lookTimer !== null) {
          clearInterval(lookTimer);
          lookTimer = null;
        }
        for (const ch of [...channels]) {
          ch.closed = true;
          try {
            ch.ws?.close(1001, "going away");
          } catch {
            // Ignore close errors.
          }
        }
        channels.clear();
        const all = [...kept.values()];
        for (const one of all) end(one, "stopping");
        // F6, PT3: wait for every ending process (and any self-exited process still running PT3).
        await leaving.gone();
        while (cleaning.size > 0) await Promise.all([...cleaning]);
        activeTreeFollower.stop();
        linuxReaper?.stop();
        await Promise.allSettled(servers.map(s => s.stop(true)));
        if (tempCacheRoot !== null) {
          try {
            removeFlowDir(tempCacheRoot);
          } catch {
            // Ignore temp cleanup error.
          }
          tempCacheRoot = null;
        }
      })();
      return stopPromise;
    },
  };
}

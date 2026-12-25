// LV1 to LV5, LV9, LV10 (the-live-updates.md): the live-updates WebSocket hub (`GET /api/v1/watch`).
// Holds one dedicated in-process follower of the record of changes (C7), independent of
// `triggers/follow.ts`, with zero store reads when no watcher is open, post-commit local nudges
// batched over 100 ms, 1-second ticks for cross-Atom writes and session/token lapse reaping,
// and strict per-user/global connection, rate, frame, backpressure, and permission budgets.

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { AtomError, NAME_LIMIT, type Change, type Id } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import type { Asker, Scope } from "../asker";
import { isActiveAdministrator } from "../activity/access";
import type { Flows } from "../flows/pool";
import { guardOf, same } from "../secrets";
import type { Log, WatchEndpoint } from "../serve";
import { sessionStandsByDigest } from "../store/sessions";
import { tokenStandsById } from "../store/tokens";
import { keptAs } from "../asker";
import { createActivityWatchTracker } from "./activity-watch";
import { CATCHUP_MAX, sealCursor, unsealCursor } from "./cursor";
import { createAskWatchTracker } from "./asks-watch";
import {
  emptyDirty,
  foldersOf,
  hasTargets,
  isDirty,
  matchChanges,
  newGlobalBudget,
  recordWatched,
  type Dirty,
  type WatcherTarget,
} from "./match";

/** LV10: server limits. */
export const MAX_CONNS_PER_USER = 16;
export const MAX_CONNS_TOTAL = 256;
export const MAX_UPGRADES_PER_USER = 30;
export const MAX_WATCH_PER_CONN = 20;
export const MAX_WATCH_PER_USER = 30;
export const RATE_WINDOW_MS = 10_000;
export const MAX_FRAME_BYTES = 4096;
export const MAX_ATOMS = 32;
export const MAX_SUBTREES = 4;
export const GUARD_TIMEOUT_MS = 5000;
export const BATCH_MS = 100;
/** AC6: minimum interval between `activity: true` notices per connection. */
export const ACTIVITY_THROTTLE_MS = 1000;
export const LOOK_MS = 1000;
/** CL15: protocol-level WebSocket ping interval (<= 20 s) to survive 30 s edge load-balancer idle timeouts. */
export const HEARTBEAT_MS = 20_000;
export const IDLE_TIMEOUT_SECONDS = 60;
export const BACKPRESSURE_BYTES = 64 * 1024;
export const STALL_CLOSE_MS = 5000;
export const FOLLOWED_AT_MOST = 10_000;
export const RETRY_AFTER_SECONDS = 5;
const CHANGES_PAGE = 1000;

/** WebSocket close codes (LV1, LV2, LV3, LV8, LV9, LV10). */
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_BAD_MESSAGE = 4400;
export const CLOSE_SESSION_ENDED = 4401;
export const CLOSE_GUARD_FAILED = 4403;
export const CLOSE_RATE_OR_SLOW = 4429;

export interface WatchOptions {
  kernel: Kernel;
  key: Uint8Array;
  origin: () => string;
  origins: readonly string[];
  /** LV2: read-only asker resolution (never writes `used`). */
  askerOf: (req: Request) => Asker | Promise<Asker>;
  log: Log;
  now?: () => number;
  /** AC6: optional flow process pool for local admin-only process lifecycle nudges. */
  flows?: Flows;
  /** For tests only: set when `StartOptions.askedBy` supplies synthetic sessions not stored in `sessions`. */
  syntheticSessions?: boolean;
  /** For tests: override timers/limits cleanly without touching production defaults. */
  lookMs?: number;
  heartbeatMs?: number;
  batchMs?: number;
  activityThrottleMs?: number;
  guardMs?: number;
  stallMs?: number;
  maxConnsPerUser?: number;
  maxConnsTotal?: number;
}

export interface WatchHub extends WatchEndpoint {
  /** Number of currently open sockets (for tests and metrics). */
  readonly openCount: number;
  /** Number of store follower reads performed so far (for LV9 zero-reads-at-idle tests). */
  readonly readCount: number;
  /** Number of completed `watch` handshakes processed so far (for deterministic live-test synchronization). */
  readonly watchCount: number;
  /** Number of currently active timers held by WatchHub (for DI14/CL15 zero-timers-at-idle tests). */
  readonly timerCount: number;
  /** Number of CL15 protocol-level WebSocket ping frames sent so far (for tests). */
  readonly pingCount: number;
  /** Immediately re-checks open sockets and closes any whose session/token ended (4401). */
  reap(): Promise<void>;
  /** Runs one follower pass immediately (for tests). */
  tickNow(): Promise<void>;
}

interface ConnData extends WatcherTarget {
  readonly how: "session" | "token";
  readonly sessionDigest: string | undefined;
  readonly syntheticSession: boolean;
  readonly tokenId: Id | undefined;
  authed: boolean;
  hasWatchedOnce: boolean;
  guardTimer: ReturnType<typeof setTimeout> | null;
  watchTimes: number[];
  pending: Dirty;
  pendingCursorNumber: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  /** AC6: separate >= 1,000 ms throttle slot for `activity: true` notices so `atoms`/`asks` are never delayed. */
  activityPending: boolean;
  activityFromStore: boolean;
  activityFromPool: boolean;
  activityCursorNumber: number;
  activityTimer: ReturnType<typeof setTimeout> | null;
  flushingActivity: boolean;
  lastActivitySent: number;
  stalledSince: number | null;
  reserved: boolean;
  closed: boolean;
  msgQueue: Promise<void>;
  ws: ServerWebSocket<ConnData> | null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Well-formed UTF-8 atom id of 1 to 255 bytes with no lone surrogates (LV3, matching kernel `text()`). */
function validId(v: unknown): v is Id {
  if (typeof v !== "string" || v.length === 0) return false;
  if (Buffer.byteLength(v, "utf8") > NAME_LIMIT) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = v.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function pruneWindow(times: number[], now: number): number[] {
  const cutoff = now - RATE_WINDOW_MS;
  let i = 0;
  while (i < times.length && times[i]! <= cutoff) i++;
  return i > 0 ? times.slice(i) : times;
}

function mergeDirty(dst: Dirty, src: Dirty): void {
  if (src.reset) {
    dst.reset = true;
    dst.atoms.clear();
    dst.subtrees.clear();
    dst.roots = false;
    dst.apps = false;
    dst.asks = false;
    dst.activity = false;
    return;
  }
  if (dst.reset) return;
  for (const id of src.atoms) dst.atoms.add(id);
  for (const id of src.subtrees) dst.subtrees.add(id);
  if (src.roots) dst.roots = true;
  if (src.apps) dst.apps = true;
  if (src.asks) dst.asks = true;
  // Note: `activity` is routed through each connection's separate throttle slot, not `conn.pending`.
}

function noticeJson(dirty: Dirty, cursor: string): string {
  if (dirty.reset) return JSON.stringify({ kind: "reset", cursor });
  const msg: Record<string, unknown> = { kind: "changed" };
  if (dirty.atoms.size > 0) msg.atoms = [...dirty.atoms];
  if (dirty.subtrees.size > 0) msg.subtrees = [...dirty.subtrees];
  if (dirty.roots) msg.roots = true;
  if (dirty.apps) msg.apps = true;
  if (dirty.asks) msg.asks = true;
  if (dirty.activity) msg.activity = true;
  msg.cursor = cursor;
  return JSON.stringify(msg);
}

/** Creates the live-updates WebSocket hub and its independent store follower (LV1–LV5, LV9, LV10). */
export function openWatch(options: WatchOptions): WatchHub {
  const { kernel, key, log } = options;
  const now = options.now ?? (() => Date.now());
  const lookMs = options.lookMs ?? LOOK_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const batchMs = options.batchMs ?? BATCH_MS;
  const activityThrottleMs = options.activityThrottleMs ?? ACTIVITY_THROTTLE_MS;
  const guardMs = options.guardMs ?? GUARD_TIMEOUT_MS;
  const stallMs = options.stallMs ?? STALL_CLOSE_MS;
  const maxPerUser = options.maxConnsPerUser ?? MAX_CONNS_PER_USER;
  const maxTotal = options.maxConnsTotal ?? MAX_CONNS_TOTAL;

  /** All open sockets (including pre-guard sockets, counted toward LV10 caps). */
  const allConns = new Set<ConnData>();
  /** Sockets that have completed guard + at least one `watch` (watched by the follower). */
  const activeWatchers = new Set<ConnData>();
  /** AS10: pre-change routing snapshot for active `asks: true` session watchers (seeded 0->1, cleared 1->0). */
  const askTracker = createAskWatchTracker();
  const hasAsksWatchers = (): boolean => {
    for (const w of activeWatchers) if (w.asks) return true;
    return false;
  };
  /** AC6: lightweight live-only activity tracker (enabled 0->1 with zero store reads, cleared 1->0). */
  const activityTracker = createActivityWatchTracker();
  const hasActivityWatchers = (): boolean => {
    for (const w of activeWatchers) if (w.activity) return true;
    return false;
  };
  /** Connection count per user (includes pre-guard sockets and reserved slots during upgrade). */
  const countByUser = new Map<Id, number>();
  /** Sliding-window timestamps per user for upgrades and `watch` frames (LV10). */
  const upgradeTimesByUser = new Map<Id, number[]>();
  const watchTimesByUser = new Map<Id, number[]>();

  let totalCount = 0;
  let position: number | null = null;
  let lookTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let failing: string | null = null;
  let readCount = 0;
  let watchCount = 0;
  let pingCount = 0;
  let ticking: Promise<void> | null = null;
  let tickQueued = false;
  let followerTail: Promise<void> = Promise.resolve();
  let reaping: Promise<void> | null = null;
  let reapQueued = false;

  /** Serializes follower passes (`runTickLocked`) and `handleWatch` state transitions so PG concurrent readings never observe half-swapped watcher state. */
  function withFollowerLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = followerTail;
    let release!: () => void;
    followerTail = new Promise<void>(r => {
      release = r;
    });
    return prev.then(fn).finally(release);
  }
  /** CL10: last observed `MAX(updated_at)` on PostgreSQL `process_state` (seeded/checked only while an active-admin `activity: true` watcher is open). */
  let lastProcessStateUpdatedAt: number | null | undefined = undefined;
  /** Cached folder ids for zero-query in-memory revocation detection in `onCommit`. */
  let authFolderIds: { sessions: Id | null; tokens: Id | null; users: Id | null } | null = null;

  async function refreshAuthFolderIds(tx: KernelReader): Promise<void> {
    authFolderIds = {
      sessions: (await tx.placeByUrn("sessions"))?.id ?? null,
      tokens: (await tx.placeByUrn("tokens"))?.id ?? null,
      users: (await tx.placeByUrn("users"))?.id ?? null,
    };
  }

  function pruneRateMaps(t: number): void {
    for (const [u, times] of upgradeTimesByUser) {
      const kept = pruneWindow(times, t);
      if (kept.length === 0) upgradeTimesByUser.delete(u);
      else upgradeTimesByUser.set(u, kept);
    }
    for (const [u, times] of watchTimesByUser) {
      const kept = pruneWindow(times, t);
      if (kept.length === 0) watchTimesByUser.delete(u);
      else watchTimesByUser.set(u, kept);
    }
  }

  /** Read-only liveness check inside an active `kernel.reading` (LV2). */
  async function stillLive(tx: KernelReader, conn: ConnData): Promise<boolean> {
    const t = now();
    if (conn.how === "session") {
      if (conn.syntheticSession) return (await tx.place(conn.user)) !== null;
      return conn.sessionDigest !== undefined && (await sessionStandsByDigest(tx, conn.sessionDigest, t));
    }
    return conn.tokenId !== undefined && (await tokenStandsById(tx, conn.tokenId, t, conn.agent?.revision));
  }

  function incUser(user: Id): void {
    totalCount++;
    countByUser.set(user, (countByUser.get(user) ?? 0) + 1);
  }

  function decUser(user: Id): void {
    totalCount = Math.max(0, totalCount - 1);
    const n = (countByUser.get(user) ?? 1) - 1;
    if (n <= 0) countByUser.delete(user);
    else countByUser.set(user, n);
  }

  function clearActivityPending(conn: ConnData): void {
    conn.activityPending = false;
    conn.activityFromStore = false;
    conn.activityFromPool = false;
    if (conn.activityTimer !== null) {
      clearTimeout(conn.activityTimer);
      conn.activityTimer = null;
    }
  }

  function clearTimers(conn: ConnData): void {
    if (conn.guardTimer !== null) {
      clearTimeout(conn.guardTimer);
      conn.guardTimer = null;
    }
    if (conn.flushTimer !== null) {
      clearTimeout(conn.flushTimer);
      conn.flushTimer = null;
    }
    clearActivityPending(conn);
  }

  function closeConn(conn: ConnData, code: number, reason = ""): void {
    if (conn.closed) return;
    conn.closed = true;
    clearTimers(conn);
    conn.pending = emptyDirty();
    try {
      conn.ws?.close(code, reason);
    } catch {
      // Socket may already be closed.
    }
    detach(conn);
  }

  function detach(conn: ConnData): void {
    allConns.delete(conn);
    activeWatchers.delete(conn);
    clearTimers(conn);
    if (conn.reserved) {
      conn.reserved = false;
      decUser(conn.user);
    }
    if (!countByUser.has(conn.user)) pruneRateMaps(now());
    // LV9, CL15, DI14: 1 -> 0 connections stops follower and heartbeat timers (zero timers and zero store reads when idle).
    if (allConns.size === 0) {
      if (lookTimer !== null) {
        clearInterval(lookTimer);
        lookTimer = null;
      }
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
    if (activeWatchers.size === 0) {
      position = null;
      if (nudgeTimer !== null) {
        clearTimeout(nudgeTimer);
        nudgeTimer = null;
      }
    }
    if (askTracker.active && !hasAsksWatchers()) askTracker.clear();
    if (activityTracker.active && !hasActivityWatchers()) {
      activityTracker.clear();
      lastProcessStateUpdatedAt = undefined;
    }
  }

  function ensureLookTimer(): void {
    if (stopped || lookTimer !== null || allConns.size === 0) return;
    lookTimer = setInterval(() => {
      void tick();
    }, lookMs);
    lookTimer.unref();
  }

  /** CL15: send protocol-level WebSocket ping frames to every open socket via one shared timer. */
  function sendHeartbeats(): void {
    if (stopped || allConns.size === 0) return;
    for (const conn of [...allConns]) {
      const ws = conn.ws;
      if (conn.closed || ws === null) continue;
      try {
        // CL15: Bun's empty-payload `ws.ping()` returns 0 on success (not > 0).
        ws.ping();
        pingCount++;
      } catch {
        closeConn(conn, CLOSE_NORMAL);
      }
    }
  }

  function ensureHeartbeatTimer(): void {
    if (stopped || heartbeatTimer !== null || allConns.size === 0) return;
    heartbeatTimer = setInterval(() => {
      sendHeartbeats();
    }, heartbeatMs);
    heartbeatTimer.unref();
  }

  function sendOrBackpressure(conn: ConnData, payload: string, isReset: boolean): void {
    const ws = conn.ws;
    if (conn.closed || ws === null) return;
    const buffered = ws.getBufferedAmount();
    if (buffered > BACKPRESSURE_BYTES) {
      // LV10: slow client collapses pending notices into a single reset; stall > 5 s closes 4429.
      conn.pending = emptyDirty();
      conn.pending.reset = true;
      const t = now();
      if (conn.stalledSince === null) conn.stalledSince = t;
      else if (t - conn.stalledSince >= stallMs) {
        closeConn(conn, CLOSE_RATE_OR_SLOW, "slow client");
      }
      return;
    }
    try {
      const sent = ws.send(payload);
      if (sent === -1 || ws.getBufferedAmount() > BACKPRESSURE_BYTES) {
        if (!isReset) conn.pending.reset = true;
        conn.stalledSince = conn.stalledSince ?? now();
      } else {
        conn.stalledSince = null;
      }
    } catch {
      closeConn(conn, CLOSE_NORMAL);
    }
  }

  const inFlightFlushes = new Set<Promise<void>>();
  function trackFlush(p: Promise<void>): Promise<void> {
    inFlightFlushes.add(p);
    p.finally(() => inFlightFlushes.delete(p));
    return p;
  }

  function flushConn(conn: ConnData): Promise<void> {
    return trackFlush(runFlushConn(conn));
  }

  async function runFlushConn(conn: ConnData): Promise<void> {
    conn.flushTimer = null;
    if (stopped || conn.closed || conn.flushing || !isDirty(conn.pending)) return;
    conn.flushing = true;
    try {
      // LV2: re-check session/token liveness immediately before flushing any queued notice.
      let live = false;
      try {
        live = await kernel.reading(tx => stillLive(tx, conn));
      } catch (error) {
        handleStoreError(error);
        // ST11: on transient store.busy, reschedule flush so `conn.pending` is never stranded.
        if (!stopped && !conn.closed && error instanceof AtomError && error.code === "store.busy" && conn.flushTimer === null) {
          conn.flushTimer = setTimeout(() => {
            void flushConn(conn);
          }, batchMs);
          conn.flushTimer.unref();
        }
        return;
      }
      if (stopped || conn.closed) return;
      if (!live) {
        closeConn(conn, CLOSE_SESSION_ENDED, "session ended");
        return;
      }
      if (!isDirty(conn.pending)) return;
      const dirty = conn.pending;
      conn.pending = emptyDirty();
      if (dirty.reset) clearActivityPending(conn);
      conn.pendingCursorNumber = Math.max(conn.pendingCursorNumber, conn.activityCursorNumber);
      const cursor = sealCursor(key, conn.user, conn.pendingCursorNumber);
      sendOrBackpressure(conn, noticeJson(dirty, cursor), dirty.reset);
    } finally {
      conn.flushing = false;
      if (!stopped && !conn.closed && isDirty(conn.pending) && conn.flushTimer === null) {
        conn.flushTimer = setTimeout(() => {
          void flushConn(conn);
        }, batchMs);
        conn.flushTimer.unref();
      }
    }
  }

  /** AC6: flushes a throttled `activity: true` notice on its own >= 1,000 ms timer, re-checking liveness and admin standing for pool nudges. */
  function flushActivity(conn: ConnData): Promise<void> {
    return trackFlush(runFlushActivity(conn));
  }

  async function runFlushActivity(conn: ConnData): Promise<void> {
    conn.activityTimer = null;
    if (stopped || conn.closed || conn.flushingActivity || !conn.activityPending || !conn.activity || conn.pending.reset) {
      if (!conn.flushingActivity) clearActivityPending(conn);
      return;
    }
    conn.flushingActivity = true;
    try {
      const fromStore = conn.activityFromStore;
      const fromPool = conn.activityFromPool;
      let live = false;
      let allowed = false;
      try {
        await kernel.reading(async tx => {
          live = await stillLive(tx, conn);
          if (!live) return;
          allowed = fromStore || (fromPool && (await isActiveAdministrator(tx, conn)));
        });
      } catch (error) {
        handleStoreError(error);
        if (!stopped && !conn.closed && error instanceof AtomError && error.code === "store.busy" && conn.activityTimer === null) {
          conn.activityTimer = setTimeout(() => {
            void flushActivity(conn);
          }, Math.min(batchMs, activityThrottleMs));
          conn.activityTimer.unref();
        }
        return;
      }
      if (stopped || conn.closed) return;
      if (!live) {
        closeConn(conn, CLOSE_SESSION_ENDED, "session ended");
        return;
      }
      clearActivityPending(conn);
      if (!allowed) return;
      const cursorNum = Math.max(conn.pendingCursorNumber, conn.activityCursorNumber);
      conn.pendingCursorNumber = cursorNum;
      conn.activityCursorNumber = cursorNum;
      conn.lastActivitySent = now();
      const cursor = sealCursor(key, conn.user, cursorNum);
      sendOrBackpressure(conn, JSON.stringify({ kind: "changed", activity: true, cursor }), false);
    } finally {
      conn.flushingActivity = false;
      if (!stopped && !conn.closed && conn.activityPending && conn.activity && !conn.pending.reset && conn.activityTimer === null) {
        scheduleActivityFlush(conn);
      }
    }
  }

  function scheduleActivityFlush(conn: ConnData): void {
    if (conn.closed || !conn.activity || conn.pending.reset || conn.activityTimer !== null) return;
    const t = now();
    const elapsed = t - conn.lastActivitySent;
    const wait = conn.lastActivitySent === 0 || elapsed >= activityThrottleMs ? Math.min(batchMs, activityThrottleMs) : Math.max(0, activityThrottleMs - elapsed);
    conn.activityTimer = setTimeout(() => {
      void flushActivity(conn);
    }, wait);
    conn.activityTimer.unref();
  }

  function queueDirty(conn: ConnData, dirty: Dirty, cursorNumber: number): void {
    if (conn.closed || !isDirty(dirty)) return;
    if (dirty.reset) {
      clearActivityPending(conn);
      mergeDirty(conn.pending, dirty);
      conn.pendingCursorNumber = Math.max(conn.pendingCursorNumber, conn.activityCursorNumber, cursorNumber);
      if (conn.flushTimer === null) {
        conn.flushTimer = setTimeout(() => {
          void flushConn(conn);
        }, batchMs);
        conn.flushTimer.unref();
      }
      return;
    }
    if (dirty.activity && conn.activity) {
      conn.activityPending = true;
      conn.activityFromStore = true;
      conn.activityCursorNumber = Math.max(conn.activityCursorNumber, conn.pendingCursorNumber, cursorNumber);
      scheduleActivityFlush(conn);
    }
    const rest: Dirty = { ...dirty, activity: false };
    if (!isDirty(rest)) return;
    mergeDirty(conn.pending, rest);
    conn.pendingCursorNumber = Math.max(conn.pendingCursorNumber, cursorNumber);
    if (conn.flushTimer === null) {
      conn.flushTimer = setTimeout(() => {
        void flushConn(conn);
      }, batchMs);
      conn.flushTimer.unref();
    }
  }

  function handleStoreError(error: unknown): void {
    if (error instanceof AtomError && error.code === "store.too_new") {
      stopped = true;
      log.error("live updates stopped: the store is of a newer Atom");
      for (const conn of [...allConns]) closeConn(conn, CLOSE_GOING_AWAY, "store too new");
      return;
    }
    if (error instanceof AtomError && (error.code === "store.busy" || error.code === "store.closed")) return;
    const line = error instanceof AtomError ? error.message : String(error);
    if (failing === line) return;
    failing = line;
    log.error(`live updates follower failed: ${JSON.stringify(line)}`, error);
  }

  /** LV2: immediately reap any open sockets whose session or token has ended. */
  async function runReap(): Promise<void> {
    if (stopped || allConns.size === 0) return;
    const dead: ConnData[] = [];
    try {
      await kernel.reading(async tx => {
        for (const conn of allConns) {
          if (!(await stillLive(tx, conn))) dead.push(conn);
        }
      });
    } catch (error) {
      handleStoreError(error);
      return;
    }
    if (stopped) return;
    for (const conn of dead) closeConn(conn, CLOSE_SESSION_ENDED, "session ended");
  }

  function reap(): Promise<void> {
    if (stopped || allConns.size === 0) return Promise.resolve();
    if (reaping !== null) {
      reapQueued = true;
      return reaping;
    }
    const run = (async () => {
      do {
        reapQueued = false;
        await runReap();
      } while (reapQueued && !stopped && allConns.size > 0);
    })().finally(() => {
      reaping = null;
    });
    reaping = run;
    return run;
  }

  /** LV9, LV10: one follower pass inside a single `kernel.reading`, before any socket writes. Must be called under `withFollowerLock`. */
  async function runTickLocked(): Promise<void> {
    if (stopped || allConns.size === 0) return;
    const dead: ConnData[] = [];
    const stalled: ConnData[] = [];
    const toNotify: Array<{ conn: ConnData; dirty: Dirty; last: number }> = [];
    const clusterActivityNudge: ConnData[] = [];
    const t = now();
    pruneRateMaps(t);

    for (const conn of allConns) {
      if (conn.stalledSince !== null && t - conn.stalledSince >= stallMs) stalled.push(conn);
    }
    for (const conn of stalled) closeConn(conn, CLOSE_RATE_OR_SLOW, "slow client");
    if (allConns.size === 0) return;

    try {
      await kernel.reading(async tx => {
        if (authFolderIds === null) await refreshAuthFolderIds(tx);
        // LV2: check session/token liveness on every tick even on a quiet store.
        for (const conn of allConns) {
          if (!(await stillLive(tx, conn))) dead.push(conn);
        }
        const liveWatchers = [...activeWatchers].filter(c => !dead.includes(c));
        if (liveWatchers.length === 0) return;

        // CL10 (AC6, DI14): on PostgreSQL, check `MAX(updated_at)` on `process_state` ONLY while
        // at least one active-administrator `activity: true` watcher is open (zero idle reads).
        if (kernel.processState !== null) {
          const activityWatchers = liveWatchers.filter(w => w.activity && !w.pending.reset);
          if (activityWatchers.length > 0) {
            const adminActivityWatchers: ConnData[] = [];
            for (const w of activityWatchers) {
              if (await isActiveAdministrator(tx, w)) adminActivityWatchers.push(w);
            }
            if (adminActivityWatchers.length > 0) {
              const latest = await kernel.processState.maxUpdatedAt(t);
              if (lastProcessStateUpdatedAt === undefined) {
                lastProcessStateUpdatedAt = latest;
              } else if (latest !== lastProcessStateUpdatedAt) {
                lastProcessStateUpdatedAt = latest;
                for (const w of adminActivityWatchers) clusterActivityNudge.push(w);
              }
            }
          }
        }

        readCount++;
        const pos = position;
        if (pos === null) {
          const head = await tx.changes(0, 1);
          position = head.last;
          return;
        }

        // Read up to FOLLOWED_AT_MOST (10,000) changes in pages of 1,000 (C7, LV10).
        const collected: Change[] = [];
        let cursor = pos;
        let last = pos;
        let missed = false;
        while (collected.length < FOLLOWED_AT_MOST) {
          const page = await tx.changes(cursor, Math.min(CHANGES_PAGE, FOLLOWED_AT_MOST - collected.length));
          last = page.last;
          if (page.missed) {
            missed = true;
            break;
          }
          if (page.changes.length === 0) break;
          for (const c of page.changes) collected.push(c);
          cursor = page.changes.at(-1)!.number;
          if (cursor >= last) break;
        }

        if (missed) {
          position = last;
          if (askTracker.active) await askTracker.seed(tx, last);
          if (activityTracker.active) activityTracker.seed(last);
          for (const w of liveWatchers) {
            if (!hasTargets(w)) continue;
            const d = emptyDirty();
            d.reset = true;
            toNotify.push({ conn: w, dirty: d, last });
          }
          return;
        }

        position = collected.length > 0 ? collected.at(-1)!.number : Math.max(pos, last);
        if (collected.length === 0) return;

        const folders = await foldersOf(tx);
        const global = newGlobalBudget();
        const matched = await matchChanges(tx, collected, liveWatchers, folders, global, askTracker, activityTracker);
        const endNum = collected.at(-1)!.number;
        for (const [w, dirty] of matched) {
          toNotify.push({ conn: w as ConnData, dirty, last: endNum });
        }
      });
      failing = null;
    } catch (error) {
      handleStoreError(error);
      return;
    }

    if (stopped) return;
    // All store reads are finished; now perform socket closes and writes (LV10).
    for (const conn of dead) closeConn(conn, CLOSE_SESSION_ENDED, "session ended");
    for (const { conn, dirty, last } of toNotify) {
      if (!conn.closed) queueDirty(conn, dirty, last);
    }
    for (const conn of clusterActivityNudge) {
      if (conn.closed || !conn.activity || conn.pending.reset) continue;
      conn.activityPending = true;
      conn.activityFromPool = true;
      conn.activityCursorNumber = Math.max(conn.activityCursorNumber, conn.pendingCursorNumber);
      scheduleActivityFlush(conn);
    }
  }

  function tick(): Promise<void> {
    if (stopped || allConns.size === 0) return Promise.resolve();
    if (ticking !== null) {
      tickQueued = true;
      return ticking;
    }
    const run = (async () => {
      do {
        tickQueued = false;
        await withFollowerLock(runTickLocked);
      } while (tickQueued && !stopped && allConns.size > 0);
    })().finally(() => {
      ticking = null;
    });
    ticking = run;
    return run;
  }

  // LV9: post-commit local-write nudge batched over 100 ms (zero SQLite queries on normal writes);
  // LV2: inspects committed paths in memory and reaps revoked connections immediately.
  const pathTouches = (path: string, folderId: Id | null): boolean =>
    folderId !== null && (path === folderId || path.startsWith(`${folderId}/`) || path.includes(`/${folderId}/`) || path.endsWith(`/${folderId}`));

  const unsubscribeCommit = kernel.onCommit(paths => {
    if (stopped || allConns.size === 0) return;
    if (authFolderIds !== null) {
      let mayHaveRevoked = false;
      for (const path of paths) {
        if (pathTouches(path, authFolderIds.sessions) || pathTouches(path, authFolderIds.tokens) || pathTouches(path, authFolderIds.users)) {
          mayHaveRevoked = true;
          break;
        }
      }
      if (mayHaveRevoked) void reap();
    }
    if (allConns.size === 0) return;
    if (nudgeTimer === null) {
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        void tick();
      }, batchMs);
      nudgeTimer.unref();
    }
  });

  // AC6: local flow process lifecycle nudges (started/ready/exited/held/cooldown_ended, never per-request ticks),
  // deferred asynchronously out of `pool.ts` paths and checked for active admin standing at flush time.
  const unsubscribePool = options.flows?.onLifecycle(() => {
    if (stopped || !activityTracker.active) return;
    queueMicrotask(() => {
      if (stopped || !activityTracker.active) return;
      for (const conn of activeWatchers) {
        if (!conn.activity || conn.closed || conn.pending.reset) continue;
        conn.activityPending = true;
        conn.activityFromPool = true;
        conn.activityCursorNumber = Math.max(conn.activityCursorNumber, conn.pendingCursorNumber);
        scheduleActivityFlush(conn);
      }
    });
  });

  function parseIdList(value: unknown, max: number): Id[] | null {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > max) return null;
    const seen = new Set<Id>();
    for (const item of value) {
      if (!validId(item)) return null;
      seen.add(item);
    }
    return [...seen];
  }

  async function handleWatch(conn: ConnData, watchRaw: unknown, afterRaw: unknown): Promise<void> {
    if (!isPlainObject(watchRaw)) {
      closeConn(conn, CLOSE_BAD_MESSAGE, "watch must be an object");
      return;
    }
    for (const k of Object.keys(watchRaw)) {
      if (k !== "atoms" && k !== "subtrees" && k !== "roots" && k !== "apps" && k !== "asks" && k !== "activity") {
        closeConn(conn, CLOSE_BAD_MESSAGE, "unknown watch field");
        return;
      }
    }
    const atoms = parseIdList(watchRaw.atoms, MAX_ATOMS);
    const subtrees = parseIdList(watchRaw.subtrees, MAX_SUBTREES);
    if (atoms === null || subtrees === null) {
      closeConn(conn, CLOSE_BAD_MESSAGE, "invalid watch ids");
      return;
    }
    if (watchRaw.roots !== undefined && typeof watchRaw.roots !== "boolean") {
      closeConn(conn, CLOSE_BAD_MESSAGE, "invalid roots");
      return;
    }
    if (watchRaw.apps !== undefined && typeof watchRaw.apps !== "boolean") {
      closeConn(conn, CLOSE_BAD_MESSAGE, "invalid apps");
      return;
    }
    if (watchRaw.asks !== undefined) {
      // AS10: `asks` is session-only; bearer-token connections sending `asks` close with 4400.
      if (typeof watchRaw.asks !== "boolean" || conn.how !== "session") {
        closeConn(conn, CLOSE_BAD_MESSAGE, "invalid asks");
        return;
      }
    }
    if (watchRaw.activity !== undefined) {
      // AC6: `activity` is session-only; bearer-token connections sending `activity` close with 4400.
      if (typeof watchRaw.activity !== "boolean" || conn.how !== "session") {
        closeConn(conn, CLOSE_BAD_MESSAGE, "invalid activity");
        return;
      }
    }
    if (afterRaw !== undefined) {
      if (conn.hasWatchedOnce || typeof afterRaw !== "string") {
        closeConn(conn, CLOSE_BAD_MESSAGE, "invalid after");
        return;
      }
    }

    // LV10: watch rate limits (20/10s per connection, 30/10s per user).
    const t = now();
    conn.watchTimes = pruneWindow(conn.watchTimes, t);
    const uTimes = pruneWindow(watchTimesByUser.get(conn.user) ?? [], t);
    const connFull = conn.watchTimes.length >= MAX_WATCH_PER_CONN;
    const userFull = uTimes.length >= MAX_WATCH_PER_USER;
    if (connFull || userFull) {
      // Emit a rounded whole-second wait hint from the connection's own window, or from the user's
      // window only for non-agent connections (never give an agent key a timing readout of its owner).
      const canHint = connFull || conn.agent === undefined;
      let reason = "watch rate limit";
      if (canHint) {
        const oldest = connFull ? conn.watchTimes[0] : uTimes[0];
        const rawSec = oldest !== undefined ? Math.ceil((oldest + RATE_WINDOW_MS - t) / 1000) : RETRY_AFTER_SECONDS;
        const waitSec = Number.isFinite(rawSec) ? Math.max(1, Math.min(10, rawSec)) : RETRY_AFTER_SECONDS;
        reason = `watch rate limit; wait=${waitSec}`;
      }
      closeConn(conn, CLOSE_RATE_OR_SLOW, reason);
      return;
    }
    conn.watchTimes.push(t);
    uTimes.push(t);
    watchTimesByUser.set(conn.user, uTimes);

    const nextRoots = watchRaw.roots === true;
    const nextApps = watchRaw.apps === true;
    const nextAsks = watchRaw.asks === true;
    const nextActivity = watchRaw.activity === true;

    await withFollowerLock(async () => {
      if (stopped || conn.closed) return;

      // Drain any un-ticked store changes into `conn.pending` / `conn.activityPending` while serialized
      // against `runTickLocked`, so in-flight changes on kept targets (including asks/activity) are
      // processed before staging the updated watched set.
      const hadOverlapBeforeTick =
        conn.hasWatchedOnce &&
        activeWatchers.has(conn) &&
        (atoms.some(id => conn.atoms.has(id)) ||
          subtrees.some(id => conn.subtrees.has(id)) ||
          (conn.roots && nextRoots) ||
          (conn.apps && nextApps) ||
          (conn.asks && nextAsks) ||
          (conn.activity && nextActivity));
      if (hadOverlapBeforeTick) {
        await runTickLocked();
        if (stopped || conn.closed) return;
      }

      const wasActive = conn.hasWatchedOnce && activeWatchers.has(conn);
      const staged: WatcherTarget = {
        user: conn.user,
        agent: conn.agent,
        scope: conn.scope,
        atoms: new Set(atoms),
        subtrees: new Set(subtrees),
        roots: nextRoots,
        apps: nextApps,
        asks: nextAsks,
        activity: nextActivity,
        paths: new Map(),
        gatewayEntries: new Map(),
        since: 0,
        getOnly: conn.getOnly,
        selfOnly: conn.selfOnly,
        hidden: conn.hidden,
      };

      let live = false;
      let ackPayload = "";
      let isReset = false;
      let ackLast = 0;
      let carryDirty = emptyDirty();
      let carryCursor = 0;
      let carryActivity = false;
      let carryActivityFromStore = false;
      let carryActivityFromPool = false;
      let carryActivityCursor = 0;
      let nextAsksSince = 0;
      let nextActivitySince = 0;
      let seedActivityAt: number | null = null;
      let stagedProcessStateUpdatedAt: number | null | undefined = undefined;
      let updateProcessState = false;

      try {
        await kernel.reading(async tx => {
          if (authFolderIds === null) await refreshAuthFolderIds(tx);
          live = await stillLive(tx, conn);
          if (!live) return;

          const head = await tx.changes(0, 1);
          const last = head.last;
          ackLast = last;
          const folders = await foldersOf(tx);

          // Preserve already-queued notices strictly for targets kept across this in-place update;
          // drop notices for removed targets. Never mutate `conn` until this reading succeeds.
          carryDirty = emptyDirty();
          carryCursor = conn.pendingCursorNumber;
          if (wasActive && afterRaw === undefined) {
            if (conn.pending.reset) {
              if (hasTargets(staged)) carryDirty.reset = true;
            } else {
              for (const id of conn.pending.atoms) {
                if (staged.atoms.has(id)) carryDirty.atoms.add(id);
              }
              for (const id of conn.pending.subtrees) {
                if (staged.subtrees.has(id)) carryDirty.subtrees.add(id);
              }
              if (conn.pending.roots && staged.roots) carryDirty.roots = true;
              if (conn.pending.apps && staged.apps) carryDirty.apps = true;
              if (conn.pending.asks && staged.asks) carryDirty.asks = true;
            }
            if (conn.activityPending && staged.activity && !carryDirty.reset) {
              carryActivity = true;
              carryActivityFromStore = conn.activityFromStore;
              carryActivityFromPool = conn.activityFromPool;
              carryActivityCursor = conn.activityCursorNumber;
            }
          }

          // Catch up non-tracker kept targets for any changes committed between the last follower tick
          // and `last`. Kept `asks`/`activity` preserve their per-kind watermark so the next `runTickLocked`
          // delivers `(position, last]` with full AS10/AC6 target filtering (and zero extra reads here).
          const fromNum = Math.max(conn.since, position ?? conn.since);
          if (wasActive && afterRaw === undefined && !carryDirty.reset) {
            const keptAtoms = new Set(atoms.filter(id => conn.atoms.has(id)));
            const keptSubtrees = new Set(subtrees.filter(id => conn.subtrees.has(id)));
            const keptRoots = conn.roots && staged.roots;
            const keptApps = conn.apps && staged.apps;
            const hasKeptNonTracker = keptAtoms.size > 0 || keptSubtrees.size > 0 || keptRoots || keptApps;
            if (hasKeptNonTracker && last > fromNum) {
              if (last - fromNum > CATCHUP_MAX) {
                carryDirty.reset = true;
              } else {
                const gap = await tx.changes(fromNum, CATCHUP_MAX);
                if (
                  gap.missed ||
                  (gap.changes.length === 0 && last > fromNum) ||
                  (gap.changes.length > 0 && gap.changes.at(-1)!.number < last)
                ) {
                  carryDirty.reset = true;
                } else if (gap.changes.length > 0) {
                  const keptPaths = new Map<Id, Id[]>();
                  for (const [id, p] of conn.paths) {
                    if (keptAtoms.has(id) || keptSubtrees.has(id)) keptPaths.set(id, p);
                  }
                  const keptGateway = new Map(
                    [...conn.gatewayEntries].filter(([id]) => keptSubtrees.has(id)),
                  );
                  const keptTarget: WatcherTarget = {
                    user: conn.user,
                    agent: conn.agent,
                    scope: conn.scope,
                    atoms: keptAtoms,
                    subtrees: keptSubtrees,
                    roots: keptRoots,
                    apps: keptApps,
                    asks: false,
                    activity: false,
                    paths: keptPaths,
                    gatewayEntries: keptGateway,
                    since: fromNum,
                    getOnly: conn.getOnly,
                    selfOnly: conn.selfOnly,
                    hidden: conn.hidden,
                  };
                  const matched = await matchChanges(tx, gap.changes, [keptTarget], folders, newGlobalBudget());
                  const gapDirty = matched.get(keptTarget);
                  if (gapDirty !== undefined && isDirty(gapDirty)) {
                    mergeDirty(carryDirty, gapDirty);
                    carryCursor = Math.max(carryCursor, last);
                  }
                }
              }
            }
          }

          const allReadable = await recordWatched(tx, staged, folders);
          staged.since = last;
          const prevAsksSince = conn.asksSince ?? conn.since;
          const prevActivitySince = conn.activitySince ?? conn.since;
          nextAsksSince =
            wasActive && afterRaw === undefined && conn.asks && staged.asks
              ? Math.max(prevAsksSince, position ?? prevAsksSince)
              : last;
          nextActivitySince =
            wasActive && afterRaw === undefined && conn.activity && staged.activity
              ? Math.max(prevActivitySince, position ?? prevActivitySince)
              : last;

          const cursor = sealCursor(key, conn.user, last);

          if (afterRaw === undefined) {
            ackPayload = JSON.stringify({ kind: "ready", cursor });
          } else if (!allReadable) {
            // LV3: when `after` is given and any watched atom/subtree is not currently readable, reset.
            isReset = true;
            ackPayload = JSON.stringify({ kind: "reset", cursor });
          } else {
            const unsealed = unsealCursor(key, conn.user, afterRaw);
            if (unsealed === null || unsealed.number > last || last - unsealed.number > unsealed.cap) {
              isReset = true;
              ackPayload = JSON.stringify({ kind: "reset", cursor });
            } else if (unsealed.number === last) {
              ackPayload = JSON.stringify({ kind: "ready", cursor });
            } else {
              const catchup = await tx.changes(unsealed.number, CATCHUP_MAX);
              if (catchup.missed || (catchup.changes.length === 0 && last > unsealed.number)) {
                isReset = true;
                ackPayload = JSON.stringify({ kind: "reset", cursor });
              } else {
                // Evaluate `(unsealed.number, last]` against the newly registered watched set.
                staged.since = unsealed.number;
                const matched = await matchChanges(tx, catchup.changes, [staged], folders, newGlobalBudget());
                staged.since = last;
                const dirty = matched.get(staged);
                if (dirty === undefined || !isDirty(dirty)) {
                  ackPayload = JSON.stringify({ kind: "ready", cursor });
                } else {
                  isReset = dirty.reset;
                  ackPayload = noticeJson(dirty, cursor);
                }
              }
            }
          }

          // Prepare tracker seeding only after all fallible reads above have succeeded.
          if (staged.activity && !activityTracker.active) {
            seedActivityAt = last;
            if (kernel.processState !== null && (await isActiveAdministrator(tx, conn))) {
              stagedProcessStateUpdatedAt = await kernel.processState.maxUpdatedAt(t);
              updateProcessState = true;
            }
          } else if (staged.activity && kernel.processState !== null && lastProcessStateUpdatedAt === undefined && (await isActiveAdministrator(tx, conn))) {
            stagedProcessStateUpdatedAt = await kernel.processState.maxUpdatedAt(t);
            updateProcessState = true;
          }
          if (staged.asks && !askTracker.active) {
            await askTracker.seed(tx, last);
          }
        });
      } catch (error) {
        handleStoreError(error);
        // ST11: never leave a client hanging indefinitely waiting for an ack on transient store.busy.
        if (!conn.closed && error instanceof AtomError && error.code === "store.busy") {
          closeConn(conn, CLOSE_RATE_OR_SLOW, "store busy");
        }
        return;
      }

      if (stopped || conn.closed) {
        if (askTracker.active && !hasAsksWatchers()) askTracker.clear();
        return;
      }
      if (!live) {
        if (askTracker.active && !hasAsksWatchers()) askTracker.clear();
        closeConn(conn, CLOSE_SESSION_ENDED, "session ended");
        return;
      }

      // Commit the staged watcher swap synchronously after the reading succeeds (zero partial mutation on error).
      conn.atoms = staged.atoms;
      conn.subtrees = staged.subtrees;
      conn.roots = staged.roots;
      conn.apps = staged.apps;
      conn.asks = staged.asks;
      conn.activity = staged.activity;
      conn.paths = staged.paths;
      conn.gatewayEntries = staged.gatewayEntries;
      conn.since = ackLast;
      conn.asksSince = nextAsksSince;
      conn.activitySince = nextActivitySince;
      conn.hasWatchedOnce = true;

      // LV9: 0 -> 1 watchers seeds follower position from this reading's `last`.
      if (activeWatchers.size === 0) position = ackLast;
      activeWatchers.add(conn);

      // AS10, AC6, LV9, CL10: finalize tracker transitions cleanly.
      if (!conn.asks && askTracker.active && !hasAsksWatchers()) askTracker.clear();
      if (seedActivityAt !== null && !activityTracker.active) activityTracker.seed(seedActivityAt);
      if (updateProcessState) lastProcessStateUpdatedAt = stagedProcessStateUpdatedAt;
      if (!conn.activity && activityTracker.active && !hasActivityWatchers()) {
        activityTracker.clear();
        lastProcessStateUpdatedAt = undefined;
      }

      // Replace pending timers/state cleanly; preserved notices re-queue right after `ready`.
      conn.pending = emptyDirty();
      if (conn.flushTimer !== null) {
        clearTimeout(conn.flushTimer);
        conn.flushTimer = null;
      }
      clearActivityPending(conn);

      ensureLookTimer();
      conn.pendingCursorNumber = Math.max(conn.pendingCursorNumber, ackLast);
      sendOrBackpressure(conn, ackPayload, isReset);
      if (!conn.closed && isDirty(carryDirty)) {
        queueDirty(conn, carryDirty, Math.max(carryCursor, ackLast));
      }
      if (!conn.closed && carryActivity && !carryDirty.reset && !conn.pending.reset && conn.activity) {
        conn.activityPending = true;
        conn.activityFromStore = conn.activityFromStore || carryActivityFromStore;
        conn.activityFromPool = conn.activityFromPool || carryActivityFromPool;
        conn.activityCursorNumber = Math.max(conn.activityCursorNumber, carryActivityCursor, ackLast);
        scheduleActivityFlush(conn);
      }
      watchCount++;
    });
  }

  async function handleMessage(ws: ServerWebSocket<ConnData>, raw: string | Buffer): Promise<void> {
    const conn = ws.data;
    if (conn.closed) return;

    // LV1, LV2: binary frame closes 4403 if pre-guard, else 4400.
    if (typeof raw !== "string") {
      closeConn(conn, conn.authed ? CLOSE_BAD_MESSAGE : CLOSE_GUARD_FAILED, "text frames only");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      closeConn(conn, conn.authed ? CLOSE_BAD_MESSAGE : CLOSE_GUARD_FAILED, "invalid json");
      return;
    }
    if (!isPlainObject(parsed)) {
      closeConn(conn, conn.authed ? CLOSE_BAD_MESSAGE : CLOSE_GUARD_FAILED, "object expected");
      return;
    }

    // LV2: session's first frame MUST verify `guard` in constant time.
    if (!conn.authed) {
      if (typeof parsed.guard !== "string" || conn.sessionDigest === undefined || !same(parsed.guard, guardOf(key, conn.sessionDigest))) {
        closeConn(conn, CLOSE_GUARD_FAILED, "invalid guard");
        return;
      }
      if (conn.guardTimer !== null) {
        clearTimeout(conn.guardTimer);
        conn.guardTimer = null;
      }
      conn.authed = true;
      for (const k of Object.keys(parsed)) {
        if (k !== "guard" && k !== "watch" && k !== "after") {
          closeConn(conn, CLOSE_BAD_MESSAGE, "unknown field");
          return;
        }
      }
      if (!("watch" in parsed)) {
        if ("after" in parsed) {
          closeConn(conn, CLOSE_BAD_MESSAGE, "after requires watch");
          return;
        }
        return;
      }
      await handleWatch(conn, parsed.watch, parsed.after);
      return;
    }

    // LV3: later session messages and bearer-token messages may not carry `guard`.
    if ("guard" in parsed) {
      closeConn(conn, CLOSE_BAD_MESSAGE, "unexpected guard");
      return;
    }
    for (const k of Object.keys(parsed)) {
      if (k !== "watch" && k !== "after") {
        closeConn(conn, CLOSE_BAD_MESSAGE, "unknown field");
        return;
      }
    }
    if (!("watch" in parsed)) {
      closeConn(conn, CLOSE_BAD_MESSAGE, "watch required");
      return;
    }
    await handleWatch(conn, parsed.watch, parsed.after);
  }

  const websocket: WebSocketHandler<unknown> = {
    maxPayloadLength: MAX_FRAME_BYTES,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    sendPings: true,
    open(ws) {
      const conn = ws.data as ConnData;
      conn.ws = ws as ServerWebSocket<ConnData>;
      if (stopped) {
        closeConn(conn, CLOSE_GOING_AWAY, "going away");
        return;
      }
      allConns.add(conn);
      if (authFolderIds === null) {
        void kernel.reading(tx => refreshAuthFolderIds(tx)).catch(() => {
          // Will initialize on next tick/watch.
        });
      }
      ensureLookTimer();
      ensureHeartbeatTimer();
      if (!conn.authed) {
        conn.guardTimer = setTimeout(() => {
          if (!conn.authed && !conn.closed) closeConn(conn, CLOSE_GUARD_FAILED, "guard timeout");
        }, guardMs);
        conn.guardTimer.unref();
      }
    },
    message(ws, raw) {
      const conn = ws.data as ConnData;
      conn.msgQueue = conn.msgQueue
        .then(() => handleMessage(ws as ServerWebSocket<ConnData>, raw))
        .catch(error => {
          handleStoreError(error);
          if (!conn.closed) closeConn(conn, CLOSE_NORMAL);
        });
    },
    drain(ws) {
      const conn = ws.data as ConnData;
      conn.stalledSince = null;
      if (!conn.closed && isDirty(conn.pending)) void flushConn(conn);
    },
    error(err, ws) {
      const conn = ws.data as ConnData;
      log.error(`live updates socket error: ${JSON.stringify(String(err))}`, err);
      closeConn(conn, CLOSE_NORMAL);
    },
    close(ws) {
      const conn = ws.data as ConnData;
      conn.closed = true;
      detach(conn);
    },
  };

  /** LV1, LV2, LV10: validates and upgrades `GET /api/v1/watch` in the exact LV1 check order. */
  async function upgrade(req: Request, server: Server<unknown> | undefined): Promise<Response | undefined> {
    if (stopped) throw new AtomError("store.closed");
    // Step 4: Origin: null is refused before authentication even for an app's token (SH14, LV1).
    const reqOrigin = req.headers.get("origin");
    if (reqOrigin === "null") throw new AtomError("request.forged");

    // Steps 5 & 6: plain HTTP check (A43) and read-only session/token lookup (W10, LV2, no `used` write).
    const asker = await options.askerOf(req);

    // Step 7: Origin checks (LV2).
    const own = options.origin();
    if (asker.how === "session") {
      if (reqOrigin !== own) throw new AtomError("request.forged");
    } else if (asker.how === "token") {
      if (reqOrigin !== null && reqOrigin !== own && !options.origins.includes(reqOrigin)) {
        throw new AtomError("request.forged");
      }
    }

    // Step 8: Permission checks (LV2).
    if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
    if (asker.how === "token") {
      if (asker.scope === undefined || asker.scope.atoms !== null || !asker.scope.permissions.includes("atom.get")) {
        throw new AtomError("permission.denied", "atom.get");
      }
      if (!asker.scope.permissions.includes("atom.list")) {
        throw new AtomError("permission.denied", "atom.list");
      }
    }

    // Step 9: HEAD or incomplete/missing WebSocket upgrade headers (LV1), checked BEFORE Step 10 caps/rate limits.
    if (
      req.method !== "GET" ||
      (req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket" ||
      req.headers.get("sec-websocket-key") === null ||
      req.headers.get("sec-websocket-version") !== "13"
    ) {
      throw new AtomError("input.invalid", "websocket upgrade required");
    }

    // Step 10: Connection caps (counting pre-guard sockets) & per-user upgrade rate limit (LV10).
    const t = now();
    let uUpgrades = pruneWindow(upgradeTimesByUser.get(asker.user) ?? [], t);
    let userConns = countByUser.get(asker.user) ?? 0;
    if (totalCount >= maxTotal || userConns >= maxPerUser || uUpgrades.length >= MAX_UPGRADES_PER_USER) {
      throw new AtomError("watch.too_many", String(RETRY_AFTER_SECONDS));
    }

    if (server === undefined) throw new AtomError("input.invalid", "websocket upgrade unavailable");

    const syntheticSession =
      options.syntheticSessions === true &&
      asker.how === "session" &&
      asker.session !== undefined &&
      !(await kernel.reading(tx => sessionStandsByDigest(tx, asker.session!, t)));

    // AG3, MC8: `settings/sign-in` is not there to an agent: hidden from its watch, as MCP hides it (MC7).
    const hidden =
      asker.agent === undefined
        ? undefined
        : await kernel.reading(async tx => {
            const id = (await tx.placeByUrn("settings/sign-in"))?.id ?? null;
            return id === null ? new Set<Id>() : new Set<Id>([id]);
          });

    // Re-check stopped and caps after any await so concurrent upgrades cannot race past drain or caps.
    if (stopped) throw new AtomError("store.closed");
    uUpgrades = pruneWindow(upgradeTimesByUser.get(asker.user) ?? [], now());
    userConns = countByUser.get(asker.user) ?? 0;
    if (totalCount >= maxTotal || userConns >= maxPerUser || uUpgrades.length >= MAX_UPGRADES_PER_USER) {
      throw new AtomError("watch.too_many", String(RETRY_AFTER_SECONDS));
    }

    const data: ConnData = {
      user: asker.user,
      ...(asker.agent === undefined ? {} : { agent: asker.agent, hidden }),
      how: asker.how,
      sessionDigest: asker.session,
      syntheticSession,
      tokenId: asker.scope?.token,
      scope: asker.scope,
      authed: asker.how === "token",
      hasWatchedOnce: false,
      guardTimer: null,
      watchTimes: [],
      atoms: new Set(),
      subtrees: new Set(),
      roots: false,
      apps: false,
      asks: false,
      activity: false,
      paths: new Map(),
      gatewayEntries: new Map(),
      since: 0,
      pending: emptyDirty(),
      pendingCursorNumber: 0,
      flushTimer: null,
      flushing: false,
      activityPending: false,
      activityFromStore: false,
      activityFromPool: false,
      activityCursorNumber: 0,
      activityTimer: null,
      flushingActivity: false,
      lastActivitySent: 0,
      stalledSince: null,
      reserved: true,
      closed: false,
      msgQueue: Promise.resolve(),
      ws: null,
    };
    // AG3: the connection is asked as its asker was found.
    keptAs(data, asker);

    // Reserve slot before upgrading so concurrent upgrades cannot race past caps.
    incUser(asker.user);
    uUpgrades.push(t);
    upgradeTimesByUser.set(asker.user, uUpgrades);
    const upgraded = server.upgrade(req, { data });
    if (!upgraded) {
      data.reserved = false;
      decUser(asker.user);
      throw new AtomError("input.invalid", "websocket upgrade failed");
    }
    return undefined;
  }

  async function stop(): Promise<void> {
    stopped = true;
    unsubscribeCommit();
    unsubscribePool?.();
    if (lookTimer !== null) {
      clearInterval(lookTimer);
      lookTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (nudgeTimer !== null) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
    const conns = [...allConns];
    for (const conn of conns) closeConn(conn, CLOSE_GOING_AWAY, "going away");
    await Promise.allSettled(
      [ticking, reaping, ...inFlightFlushes, ...conns.map(c => c.msgQueue)].filter((p): p is Promise<void> => p !== null),
    );
  }

  return {
    upgrade,
    websocket,
    stop,
    reap,
    tickNow: tick,
    get openCount() {
      return allConns.size;
    },
    get readCount() {
      return readCount;
    },
    get watchCount() {
      return watchCount;
    },
    get timerCount() {
      let n = 0;
      if (lookTimer !== null) n++;
      if (heartbeatTimer !== null) n++;
      if (nudgeTimer !== null) n++;
      for (const c of allConns) {
        if (c.guardTimer !== null) n++;
        if (c.flushTimer !== null) n++;
        if (c.activityTimer !== null) n++;
      }
      return n;
    },
    get pingCount() {
      return pingCount;
    },
  };
}

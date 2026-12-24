// #297 (SH22, UX12, DI14, A50): records a signed-in person's real atom openings for Home's
// "Carry on" list (`opened` table, last 50 per user).
// - Only called from session-authenticated `POST /api/v1/apps/:id/open` (after permission checks)
//   and draft-reconciling saves — never for tokens, agents, MCP, or spare frames.
// - Read openings dwell for `OPENED_DWELL_MS` (3 s): another opening by the same person within
//   3 s replaces the pending read so walking a list never floods Carry on.
// - Edit openings count immediately (bypassing the 3 s dwell).
// - Writes to the store are coalesced to at most once per `OPENED_COALESCE_MS` (60 s) per
//   `(userId, atomId)` and run outside `STORE_WRITE_LOCK` on PostgreSQL; failed writes are logged
//   and never fail the opening.
// - `pendingFor(userId)` exposes the person's pending read (whatever its age) plus queued/in-flight
//   openings to `GET /api/v1/me/home` so going Home right after opening always shows it immediately.
// - Zero standing timers at idle (`DI14`): at most one `unref()`'d one-shot timer while dirty.
// - Bounded in-memory capacity (`OPENED_MAX_TRACKED = 2,048` entries per map, oldest-first eviction).
// - Removing a user or atom drops pending entries (`A50`), backed by DB-level existence guards.

import { AtomError, type Id } from "../../../contract/model";
import type { Kernel, OpenedEntry } from "../../kernel/kernel";
import type { Log } from "../serve";

/** SH22: dwell window for read openings before another opening ceases to replace them. */
export const OPENED_DWELL_MS = 3_000;

/** SH22: at most one store write per `(userId, atomId)` within this window. */
export const OPENED_COALESCE_MS = 60_000;

/** SH22: bounded in-memory entry cap for pending reads, queued writes, and coalesce timestamps. */
export const OPENED_MAX_TRACKED = 2_048;

export interface OpenedTrackerOptions {
  kernel: Kernel;
  log: Log;
  now?: () => number;
  /** For tests: dwell window override (default 3,000 ms). */
  dwellMs?: number;
  /** For tests: per-(user, atom) write coalesce window override (default 60,000 ms). */
  coalesceMs?: number;
  /** For tests: max tracked entries override (default 2,048). */
  maxTracked?: number;
}

export interface OpenedTracker {
  /** Records one successful session opening (`"edit"` commits at once; `"read"`/legacy dwells 3 s). */
  record(userId: Id, atomId: Id, mode: "read" | "edit" | undefined): void;
  /** Returns all unflushed openings for `userId` (including an undue pending read, whatever its age). */
  pendingFor(userId: Id): OpenedEntry[];
  /** Drops pending/coalesce state for a removed user (A50). */
  dropUser(userId: Id): void;
  /** Drops pending/coalesce state for a removed/binned atom (A50). */
  dropAtom(atomId: Id): void;
  /** Flushes all due entries (or all pending entries when `includeUndue` is true) to the store. */
  flush(includeUndue?: boolean): Promise<void>;
  /** Stops timer and performs a best-effort final flush of all pending openings before store close. */
  stop(): Promise<void>;
  /** DI14: number of active timers (0 at idle). */
  readonly timerCount: number;
}

interface PendingRead {
  userId: Id;
  atomId: Id;
  at: number;
  dueAt: number;
}

interface ReadyWrite {
  userId: Id;
  atomId: Id;
  at: number;
  flushAt: number;
}

function keyOf(userId: Id, atomId: Id): string {
  return `${userId}\0${atomId}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function openOpenedTracker(options: OpenedTrackerOptions): OpenedTracker {
  const { kernel, log } = options;
  const now = options.now ?? (() => Date.now());
  const dwellMs = options.dwellMs ?? OPENED_DWELL_MS;
  const coalesceMs = options.coalesceMs ?? OPENED_COALESCE_MS;
  const maxTracked = Math.max(1, options.maxTracked ?? OPENED_MAX_TRACKED);

  // At most one pending read per user (walking replaces it within `dwellMs`).
  const pendingRead = new Map<Id, PendingRead>();
  // Committed openings waiting to be written (either immediately or after `coalesceMs`).
  const ready = new Map<string, ReadyWrite>();
  // Last store write timestamp per `(userId, atomId)` for 60 s write coalescing.
  const lastWritten = new Map<string, number>();
  // Snapshot of the batch currently in flight so `pendingFor` never misses an entry mid-flush.
  let inFlightBatch: OpenedEntry[] = [];

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerTargetAt = Infinity;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let lastError: string | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      timerTargetAt = Infinity;
    }
  };

  const pruneStaleCoalesce = (ts: number) => {
    for (const [k, writtenAt] of lastWritten) {
      if (ts - writtenAt >= coalesceMs) lastWritten.delete(k);
    }
  };

  const queueReady = (userId: Id, atomId: Id, at: number) => {
    const k = keyOf(userId, atomId);
    const prev = ready.get(k);
    const bestAt = prev !== undefined ? Math.max(prev.at, at) : at;
    const prevWritten = lastWritten.get(k);
    const flushAt = prevWritten !== undefined && bestAt - prevWritten < coalesceMs ? prevWritten + coalesceMs : bestAt;
    setBounded(ready, k, { userId, atomId, at: bestAt, flushAt }, maxTracked);
  };

  const promoteDueReads = (ts: number, includeUndue: boolean) => {
    for (const [uid, pr] of pendingRead) {
      if (includeUndue || ts >= pr.dueAt) {
        pendingRead.delete(uid);
        queueReady(pr.userId, pr.atomId, pr.at);
      }
    }
  };

  const armTimer = () => {
    if (stopped) {
      clearTimer();
      return;
    }
    let earliest = Infinity;
    for (const pr of pendingRead.values()) {
      if (pr.dueAt < earliest) earliest = pr.dueAt;
    }
    for (const rw of ready.values()) {
      if (rw.flushAt < earliest) earliest = rw.flushAt;
    }
    if (!Number.isFinite(earliest)) {
      clearTimer();
      return;
    }
    if (timer !== null && timerTargetAt <= earliest) return;
    clearTimer();
    timerTargetAt = earliest;
    const delay = Math.max(0, earliest - now());
    timer = setTimeout(() => {
      timer = null;
      timerTargetAt = Infinity;
      void runSerialized(false, false);
    }, delay);
    timer.unref();
  };

  const flushBatch = async (drainAll: boolean, includeUndue: boolean): Promise<void> => {
    do {
      const ts = now();
      pruneStaleCoalesce(ts);
      promoteDueReads(ts, includeUndue);

      const batch: OpenedEntry[] = [];
      for (const [k, rw] of ready) {
        if (drainAll || ts >= rw.flushAt) {
          ready.delete(k);
          batch.push({ userId: rw.userId, atomId: rw.atomId, at: rw.at });
        }
      }
      if (batch.length === 0) break;

      inFlightBatch = batch;
      try {
        await kernel.recordOpened(batch);
        const writtenAt = now();
        for (const e of batch) {
          setBounded(lastWritten, keyOf(e.userId, e.atomId), writtenAt, maxTracked);
        }
        lastError = null;
      } catch (error) {
        if (error instanceof AtomError && (error.code === "store.closed" || error.code === "store.busy" || error.code === "store.too_new")) {
          break;
        }
        const msg = error instanceof AtomError ? error.message : String(error);
        if (lastError !== msg) {
          lastError = msg;
          log.error(`opened flush failed: ${JSON.stringify(msg)}`, error);
        }
        break;
      } finally {
        inFlightBatch = [];
      }
    } while (drainAll && (ready.size > 0 || (includeUndue && pendingRead.size > 0)));
    armTimer();
  };

  const runSerialized = async (drainAll: boolean, includeUndue: boolean): Promise<void> => {
    while (inFlight !== null) await inFlight;
    const p = flushBatch(drainAll, includeUndue).finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    await p;
  };

  const record = (userId: Id, atomId: Id, mode: "read" | "edit" | undefined): void => {
    if (stopped) return;
    const ts = now();
    const prev = pendingRead.get(userId);
    if (prev !== undefined) {
      pendingRead.delete(userId);
      if (ts >= prev.dueAt) {
        queueReady(prev.userId, prev.atomId, prev.at);
      }
    }
    if (mode === "edit") {
      queueReady(userId, atomId, ts);
      const entry = ready.get(keyOf(userId, atomId));
      if (entry !== undefined && ts >= entry.flushAt) {
        void runSerialized(false, false);
      } else {
        armTimer();
      }
      return;
    }
    setBounded(pendingRead, userId, { userId, atomId, at: ts, dueAt: ts + dwellMs }, maxTracked);
    armTimer();
  };

  const pendingFor = (userId: Id): OpenedEntry[] => {
    const byAtom = new Map<Id, number>();
    const add = (atomId: Id, at: number) => {
      const prev = byAtom.get(atomId);
      if (prev === undefined || at > prev) byAtom.set(atomId, at);
    };
    const pr = pendingRead.get(userId);
    if (pr !== undefined) add(pr.atomId, pr.at);
    for (const rw of ready.values()) {
      if (rw.userId === userId) add(rw.atomId, rw.at);
    }
    for (const e of inFlightBatch) {
      if (e.userId === userId) add(e.atomId, e.at);
    }
    return [...byAtom.entries()].map(([atomId, at]) => ({ userId, atomId, at }));
  };

  const dropUser = (userId: Id): void => {
    pendingRead.delete(userId);
    const prefix = `${userId}\0`;
    for (const k of ready.keys()) if (k.startsWith(prefix)) ready.delete(k);
    for (const k of lastWritten.keys()) if (k.startsWith(prefix)) lastWritten.delete(k);
    armTimer();
  };

  const dropAtom = (atomId: Id): void => {
    for (const [uid, pr] of pendingRead) {
      if (pr.atomId === atomId) pendingRead.delete(uid);
    }
    const suffix = `\0${atomId}`;
    for (const k of ready.keys()) if (k.endsWith(suffix)) ready.delete(k);
    for (const k of lastWritten.keys()) if (k.endsWith(suffix)) lastWritten.delete(k);
    armTimer();
  };

  const flush = async (includeUndue = false): Promise<void> => {
    clearTimer();
    await runSerialized(includeUndue, includeUndue);
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    clearTimer();
    await runSerialized(true, true);
  };

  return {
    record,
    pendingFor,
    dropUser,
    dropAtom,
    flush,
    stop,
    get timerCount() {
      return timer === null ? 0 : 1;
    },
  };
}

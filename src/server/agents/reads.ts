// AG13, DI14: approximate daily agent read counts, batched in memory and flushed to `agent_reads`
// at most once a minute (zero timers at idle; zero `C1` changes; PostgreSQL flush outside
// `STORE_WRITE_LOCK`). Counts are approximate: unflushed counts are lost if a process stops
// abruptly, and on PostgreSQL each Atom adds its own deltas.

import { AtomError, type Id } from "../../../contract/model";
import { AGENT_TRAIL_RETENTION_MS, type AgentReadBatch, type Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { Log } from "../serve";

/** AG13: flush buffered read counts at most once a minute. */
export const AGENT_READS_FLUSH_MS = 60_000;

/** Formats a UTC millisecond timestamp as `YYYY-MM-DD`. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Earliest UTC day still within the 30-day retention window at `nowMs`. */
export function readsSinceDay(nowMs: number): string {
  return utcDay(nowMs - AGENT_TRAIL_RETENTION_MS);
}

export interface AgentReadsOptions {
  kernel: Kernel;
  log: Log;
  now?: () => number;
  /** For tests: flush interval override (defaults to 60,000 ms). */
  flushMs?: number;
}

export interface AgentReads {
  /** Records one successful read by an agent (no-op for sessions, personal tokens, or guests). */
  record(asker: Asker): void;
  /** Flushes all buffered counts to `agent_reads` immediately. */
  flush(): Promise<void>;
  /** Live unflushed per-day counts for one agent on this Atom within `[sinceDay, ...]`. */
  pendingFor(agentId: Id, sinceDay: string): Map<string, number>;
  /** Live unflushed 30-day totals per agent on this Atom (filtered by owner when `ownerId !== null`). */
  pendingTotals(ownerId: Id | null, sinceDay: string): Map<Id, number>;
  /** Drops buffered counts for a removed agent (prevents stale flush). */
  dropAgent(agentId: Id): void;
  /** Drops buffered counts for a removed owner (prevents stale flush). */
  dropOwner(ownerId: Id): void;
  /** Stops timer and performs a best-effort final flush before store close. */
  stop(): Promise<void>;
  /** DI14: number of active timers (0 at idle). */
  readonly timerCount: number;
}

export function openAgentReads(options: AgentReadsOptions): AgentReads {
  const { kernel, log } = options;
  const now = options.now ?? (() => Date.now());
  const flushMs = options.flushMs ?? AGENT_READS_FLUSH_MS;

  const pending = new Map<string, { agentId: Id; ownerId: Id; day: string; count: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let lastError: string | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flushBatch = async (drainAll: boolean): Promise<void> => {
    do {
      if (drainAll) clearTimer();
      if (pending.size === 0) break;
      const batch: AgentReadBatch[] = [...pending.values()];
      pending.clear();
      try {
        await kernel.addAgentReads(batch, readsSinceDay(now()));
        lastError = null;
      } catch (error) {
        if (error instanceof AtomError && (error.code === "store.closed" || error.code === "store.busy" || error.code === "store.too_new")) {
          // Approximate counts: drop cleanly on shutdown or transient contention without re-arming loops.
          break;
        }
        const msg = error instanceof AtomError ? error.message : String(error);
        if (lastError !== msg) {
          lastError = msg;
          log.error(`agent reads flush failed: ${JSON.stringify(msg)}`, error);
        }
        break;
      }
    } while (drainAll && pending.size > 0);
  };

  const runSerialized = async (drainAll: boolean): Promise<void> => {
    while (inFlight !== null) await inFlight;
    if (pending.size === 0) return;
    const p = flushBatch(drainAll).finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    await p;
  };

  const flush = async (): Promise<void> => {
    clearTimer();
    await runSerialized(true);
  };

  const record = (asker: Asker): void => {
    if (stopped || asker.agent === undefined) return;
    const day = utcDay(now());
    const key = `${asker.agent.id}\0${day}`;
    const existing = pending.get(key);
    if (existing !== undefined) {
      existing.count++;
    } else {
      pending.set(key, { agentId: asker.agent.id, ownerId: asker.agent.owner, day, count: 1 });
    }
    // DI14: arm at most one timer, only when transitioning from idle to dirty.
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        void runSerialized(false);
      }, flushMs);
      timer.unref();
    }
  };

  const pendingFor = (agentId: Id, sinceDay: string): Map<string, number> => {
    const out = new Map<string, number>();
    for (const item of pending.values()) {
      if (item.agentId === agentId && item.day >= sinceDay) {
        out.set(item.day, (out.get(item.day) ?? 0) + item.count);
      }
    }
    return out;
  };

  const pendingTotals = (ownerId: Id | null, sinceDay: string): Map<Id, number> => {
    const out = new Map<Id, number>();
    for (const item of pending.values()) {
      if ((ownerId === null || item.ownerId === ownerId) && item.day >= sinceDay) {
        out.set(item.agentId, (out.get(item.agentId) ?? 0) + item.count);
      }
    }
    return out;
  };

  const dropAgent = (agentId: Id): void => {
    for (const [key, item] of pending) {
      if (item.agentId === agentId) pending.delete(key);
    }
    if (pending.size === 0) clearTimer();
  };

  const dropOwner = (ownerId: Id): void => {
    for (const [key, item] of pending) {
      if (item.ownerId === ownerId) pending.delete(key);
    }
    if (pending.size === 0) clearTimer();
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    clearTimer();
    await flush();
  };

  return {
    record,
    flush,
    pendingFor,
    pendingTotals,
    dropAgent,
    dropOwner,
    stop,
    get timerCount() {
      return timer === null ? 0 : 1;
    },
  };
}

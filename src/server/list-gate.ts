// Per-person listing fairness gate: one listing at a time per user by default (three on
// PostgreSQL), yielding a macrotask (`setTimeout(0)`) when consecutive work reaches ~4 ms,
// capping queued waiters at 100 per person (`503 store.busy` + `Retry-After: 1`) and at 20
// per agent or personal token inside its owner's queue, keying guests by client address, and
// removing disconnected clients immediately so they neither hold a slot nor run.

import { AtomError, type Id } from "../../contract/model";
import type { Asker } from "./asker";
import { addressOf, failure } from "./serve";

export const LIST_WAIT_MAX = 100;
export const LIST_SUB_WAIT_MAX = 20;
export const LIST_TURN_MS = 4;

export interface ListingGateOptions {
  concurrency?: number;
  waitMax?: number;
  turnMs?: number;
}

export interface ListingGateRunOptions {
  subKey?: string;
  subWaitMax?: number;
}

export interface ListingGateParams {
  key: Id;
  subKey?: string;
  subWaitMax?: number;
}

export function listingGateParams(asker: Asker, req?: Request): ListingGateParams {
  if (asker.how === "guest") {
    return { key: `${asker.user}@${req ? addressOf(req) : "guest"}` };
  }
  if (asker.agent !== undefined) {
    return { key: asker.user, subKey: `agent:${asker.agent.id}`, subWaitMax: LIST_SUB_WAIT_MAX };
  }
  if (asker.how === "token") {
    return { key: asker.user, subKey: asker.scope ? `token:${asker.scope.token}` : "token", subWaitMax: LIST_SUB_WAIT_MAX };
  }
  return { key: asker.user };
}

/** Default per-user listing concurrency by store engine (W24). */
export const listingGateConcurrency = (isPostgres: boolean): number => (isPostgres ? 3 : 1);

export class ListAborted extends Error {
  constructor() {
    super("listing aborted");
    this.name = "ListAborted";
  }
}

interface Waiter {
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  resolve: () => void;
  reject: (err: unknown) => void;
  gone: boolean;
  subKey: string | undefined;
}

interface UserQueue {
  active: number;
  workedMs: number;
  queue: Waiter[];
  subCounts: Map<string, number>;
  yielding: boolean;
}

export class ListingGate {
  readonly #concurrency: number;
  readonly #waitMax: number;
  readonly #turnMs: number;
  readonly #users = new Map<Id, UserQueue>();

  constructor(options: ListingGateOptions = {}) {
    this.#concurrency = options.concurrency ?? 1;
    this.#waitMax = options.waitMax ?? LIST_WAIT_MAX;
    this.#turnMs = options.turnMs ?? LIST_TURN_MS;
  }

  get concurrency(): number {
    return this.#concurrency;
  }

  /** Number of currently queued waiters for `userId` (or a specific `subKey`, for tests). */
  queued(userId: Id, subKey?: string): number {
    const state = this.#users.get(userId);
    if (!state) return 0;
    return subKey === undefined ? state.queue.length : (state.subCounts.get(subKey) ?? 0);
  }

  async run<T>(
    userId: Id,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
    options: ListingGateRunOptions = {},
  ): Promise<T> {
    if (signal?.aborted) throw new ListAborted();

    let state = this.#users.get(userId);
    if (!state) {
      state = { active: 0, workedMs: 0, queue: [], subCounts: new Map(), yielding: false };
      this.#users.set(userId, state);
    }

    if (state.active >= this.#concurrency || state.yielding) {
      if (state.queue.length >= this.#waitMax) {
        throw new AtomError("store.busy", "1");
      }
      if (options.subKey !== undefined) {
        const subCap = options.subWaitMax ?? this.#waitMax;
        if ((state.subCounts.get(options.subKey) ?? 0) >= subCap) {
          throw new AtomError("store.busy", "1");
        }
      }
      await this.#enqueue(userId, state, signal, options.subKey);
    } else {
      state.active++;
    }

    if (signal?.aborted) {
      this.#finish(userId, state, 0);
      throw new ListAborted();
    }

    const t0 = performance.now();
    try {
      return await work();
    } finally {
      this.#finish(userId, state, performance.now() - t0);
    }
  }

  #decSub(state: UserQueue, waiter: Waiter): void {
    if (waiter.subKey === undefined) return;
    const next = (state.subCounts.get(waiter.subKey) ?? 1) - 1;
    if (next <= 0) state.subCounts.delete(waiter.subKey);
    else state.subCounts.set(waiter.subKey, next);
  }

  #enqueue(userId: Id, state: UserQueue, signal: AbortSignal | undefined, subKey: string | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { signal, onAbort: null, resolve, reject, gone: false, subKey };
      if (subKey !== undefined) {
        state.subCounts.set(subKey, (state.subCounts.get(subKey) ?? 0) + 1);
      }
      if (signal !== undefined) {
        const onAbort = () => {
          if (waiter.gone) return;
          waiter.gone = true;
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) state.queue.splice(idx, 1);
          this.#decSub(state, waiter);
          if (state.active === 0 && !state.yielding && state.queue.length === 0) {
            this.#users.delete(userId);
          }
          reject(new ListAborted());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      state.queue.push(waiter);
    });
  }

  #takeNext(state: UserQueue): Waiter | null {
    while (state.queue.length > 0) {
      const next = state.queue.shift()!;
      if (next.onAbort !== null && next.signal !== undefined) {
        next.signal.removeEventListener("abort", next.onAbort);
        next.onAbort = null;
      }
      this.#decSub(state, next);
      if (!next.gone && !next.signal?.aborted) return next;
      next.gone = true;
    }
    return null;
  }

  #finish(userId: Id, state: UserQueue, dt: number): void {
    state.workedMs += dt;
    // Drop already-aborted head entries before deciding whether to yield.
    while (state.queue.length > 0 && (state.queue[0]!.gone || state.queue[0]!.signal?.aborted)) {
      const stale = state.queue.shift()!;
      if (stale.onAbort !== null && stale.signal !== undefined) {
        stale.signal.removeEventListener("abort", stale.onAbort);
        stale.onAbort = null;
      }
      this.#decSub(state, stale);
      stale.gone = true;
    }

    if (state.workedMs >= this.#turnMs) {
      // Keep the slot occupied across a macrotask timer turn even if the queue is
      // currently empty so consecutive requests in the same I/O batch cannot starve others.
      state.workedMs = 0;
      state.yielding = true;
      setTimeout(() => {
        state.yielding = false;
        state.active--;
        for (let next; state.active < this.#concurrency && (next = this.#takeNext(state)) !== null; ) {
          state.active++;
          next.resolve();
        }
        if (state.active <= 0 && state.queue.length === 0) {
          this.#users.delete(userId);
        }
      }, 0);
      return;
    }

    const next = this.#takeNext(state);
    if (next !== null) {
      next.resolve();
      return;
    }
    state.active--;
    if (state.active <= 0 && !state.yielding && state.queue.length === 0) {
      this.#users.delete(userId);
    }
  }
}

export async function withListingGate(
  gate: ListingGate,
  target: Id | ListingGateParams,
  signal: AbortSignal | undefined,
  work: () => Promise<Response>,
): Promise<Response> {
  const key = typeof target === "string" ? target : target.key;
  const runOpts = typeof target === "string" ? undefined : { subKey: target.subKey, subWaitMax: target.subWaitMax };
  try {
    return await gate.run(key, signal, work, runOpts);
  } catch (error) {
    if (error instanceof ListAborted) {
      return new Response(null, { status: 499 });
    }
    if (error instanceof AtomError && error.code === "store.busy") {
      return failure("store.busy", { "Retry-After": "1" });
    }
    throw error;
  }
}

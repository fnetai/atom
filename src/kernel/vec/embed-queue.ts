// SM8c, DI14: fair turn scheduler for concurrent embedding requests.
//
// - Up to `maxInFlight` (default 4) concurrent requests.
// - At most `maxWaitingPerPerson` (default 8) waiting interactive requests per person.
// - Alternates round-robin across people; a person's own question always precedes their agents'.
// - Guarantees a waiting background filler batch a turn after `fillerStarvationMs` (default 3 s).
// - Zero background timers when idle (`DI14`); expired or aborted waiters are dropped cleanly.

export type QueueLane = "person" | "agent" | "filler";

export type QueueErrorKind = "queue_full" | "timeout" | "aborted";

export class EmbedQueueError extends Error {
  readonly kind: QueueErrorKind;
  constructor(kind: QueueErrorKind) {
    super(kind);
    this.kind = kind;
  }
}

export interface FairQueueOptions {
  readonly maxInFlight?: number;
  readonly maxWaitingPerPerson?: number;
  readonly askTimeoutMs?: number;
  readonly fillerTimeoutMs?: number;
  readonly fillerStarvationMs?: number;
  readonly now?: () => number;
}

export interface EnqueueOptions {
  readonly ownerId: string;
  readonly lane: QueueLane;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface Waiter<T> {
  readonly ownerId: string;
  readonly lane: QueueLane;
  readonly enqueuedAt: number;
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
  readonly task: (remainingMs: number, signal?: AbortSignal) => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
}

export class FairEmbedQueue {
  readonly maxInFlight: number;
  readonly maxWaitingPerPerson: number;
  readonly askTimeoutMs: number;
  readonly fillerTimeoutMs: number;
  readonly fillerStarvationMs: number;
  readonly #now: () => number;

  #inFlight = 0;
  #lastPersonIndex = -1;
  #personOrder: string[] = [];
  #byPerson = new Map<string, Waiter<unknown>[]>();
  #fillers: Waiter<unknown>[] = [];

  constructor(options: FairQueueOptions = {}) {
    this.maxInFlight = Math.max(1, options.maxInFlight ?? 4);
    this.maxWaitingPerPerson = Math.max(1, options.maxWaitingPerPerson ?? 8);
    this.askTimeoutMs = Math.max(1, options.askTimeoutMs ?? 5_000);
    this.fillerTimeoutMs = Math.max(1, options.fillerTimeoutMs ?? 30_000);
    this.fillerStarvationMs = Math.max(0, options.fillerStarvationMs ?? 3_000);
    this.#now = options.now ?? Date.now;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get waitingCount(): number {
    let total = this.#fillers.length;
    for (const list of this.#byPerson.values()) total += list.length;
    return total;
  }

  enqueue<T>(
    opts: EnqueueOptions,
    task: (remainingMs: number, signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (opts.signal?.aborted) {
      return Promise.reject(new EmbedQueueError("aborted"));
    }

    const now = this.#now();
    this.#pruneExpired(now);

    if (opts.lane !== "filler") {
      const existing = this.#byPerson.get(opts.ownerId);
      if (existing !== undefined) {
        const laneWaiting = existing.filter(w => w.lane === opts.lane).length;
        if (laneWaiting >= this.maxWaitingPerPerson) {
          return Promise.reject(new EmbedQueueError("queue_full"));
        }
      }
    }

    const timeoutMs = opts.timeoutMs ?? (opts.lane === "filler" ? this.fillerTimeoutMs : this.askTimeoutMs);
    if (timeoutMs <= 0) {
      return Promise.reject(new EmbedQueueError("timeout"));
    }
    const deadlineAt = now + timeoutMs;

    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<unknown> = {
        ownerId: opts.ownerId,
        lane: opts.lane,
        enqueuedAt: now,
        deadlineAt,
        signal: opts.signal,
        task: task as (remainingMs: number, signal?: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        cancelled: false,
      };

      if (opts.signal !== undefined) {
        const onAbort = () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          this.#detachResources(waiter);
          this.#removeWaiter(waiter);
          waiter.reject(new EmbedQueueError("aborted"));
        };
        waiter.onAbort = onAbort;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (opts.lane === "filler") {
        this.#fillers.push(waiter);
      } else {
        let list = this.#byPerson.get(opts.ownerId);
        if (list === undefined) {
          list = [];
          this.#byPerson.set(opts.ownerId, list);
          this.#personOrder.push(opts.ownerId);
        }
        list.push(waiter);
      }

      this.#drain();

      // Only arm a deadline timer if the waiter is still queued (zero timers when idle or immediately started, DI14).
      if (!waiter.cancelled && this.#isQueued(waiter)) {
        const ms = Math.min(2_147_483_647, Math.max(1, waiter.deadlineAt - this.#now()));
        waiter.timer = setTimeout(() => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          this.#detachResources(waiter);
          this.#removeWaiter(waiter);
          waiter.reject(new EmbedQueueError("timeout"));
        }, ms);
        if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      }
    });
  }

  #isQueued(target: Waiter<unknown>): boolean {
    if (target.lane === "filler") return this.#fillers.includes(target);
    const list = this.#byPerson.get(target.ownerId);
    return list !== undefined && list.includes(target);
  }

  #removeWaiter(target: Waiter<unknown>): void {
    if (target.lane === "filler") {
      const idx = this.#fillers.indexOf(target);
      if (idx !== -1) this.#fillers.splice(idx, 1);
      return;
    }
    const list = this.#byPerson.get(target.ownerId);
    if (list === undefined) return;
    const idx = list.indexOf(target);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) {
      this.#byPerson.delete(target.ownerId);
      const pIdx = this.#personOrder.indexOf(target.ownerId);
      if (pIdx !== -1) {
        this.#personOrder.splice(pIdx, 1);
        if (pIdx <= this.#lastPersonIndex) this.#lastPersonIndex--;
      }
    }
  }

  #detachResources(waiter: Waiter<unknown>): void {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = undefined;
    }
  }

  #pruneExpired(now: number): void {
    for (let i = this.#fillers.length - 1; i >= 0; i--) {
      const w = this.#fillers[i]!;
      if (w.deadlineAt <= now) {
        this.#fillers.splice(i, 1);
        w.cancelled = true;
        this.#detachResources(w);
        w.reject(new EmbedQueueError("timeout"));
      }
    }
    for (let p = this.#personOrder.length - 1; p >= 0; p--) {
      const ownerId = this.#personOrder[p]!;
      const list = this.#byPerson.get(ownerId)!;
      for (let i = list.length - 1; i >= 0; i--) {
        const w = list[i]!;
        if (w.deadlineAt <= now) {
          list.splice(i, 1);
          w.cancelled = true;
          this.#detachResources(w);
          w.reject(new EmbedQueueError("timeout"));
        }
      }
      if (list.length === 0) {
        this.#byPerson.delete(ownerId);
        this.#personOrder.splice(p, 1);
        if (p <= this.#lastPersonIndex) this.#lastPersonIndex--;
      }
    }
  }

  #pickNext(now: number): Waiter<unknown> | null {
    // Guarantee a waiting filler batch a turn once it has waited >= fillerStarvationMs.
    const oldestFiller = this.#fillers[0];
    if (oldestFiller !== undefined && (this.#personOrder.length === 0 || now - oldestFiller.enqueuedAt >= this.fillerStarvationMs)) {
      this.#fillers.shift();
      return oldestFiller;
    }

    if (this.#personOrder.length > 0) {
      const nextIdx = (this.#lastPersonIndex + 1) % this.#personOrder.length;
      this.#lastPersonIndex = nextIdx;
      const ownerId = this.#personOrder[nextIdx]!;
      const list = this.#byPerson.get(ownerId)!;
      // Within one person's queue, their own question always precedes their agents'.
      const personIdx = list.findIndex(w => w.lane === "person");
      const pickIdx = personIdx !== -1 ? personIdx : 0;
      const picked = list.splice(pickIdx, 1)[0]!;
      if (list.length === 0) {
        this.#byPerson.delete(ownerId);
        this.#personOrder.splice(nextIdx, 1);
        this.#lastPersonIndex = nextIdx - 1;
      }
      return picked;
    }

    return this.#fillers.shift() ?? null;
  }

  #drain(): void {
    while (this.#inFlight < this.maxInFlight) {
      const now = this.#now();
      this.#pruneExpired(now);
      const next = this.#pickNext(now);
      if (next === null) break;

      this.#detachResources(next);
      next.cancelled = true;
      if (next.signal?.aborted) {
        next.reject(new EmbedQueueError("aborted"));
        continue;
      }
      const remainingMs = next.deadlineAt - now;
      if (remainingMs <= 0) {
        next.reject(new EmbedQueueError("timeout"));
        continue;
      }

      this.#inFlight++;
      Promise.resolve()
        .then(() => next.task(remainingMs, next.signal))
        .then(next.resolve, next.reject)
        .finally(() => {
          this.#inFlight--;
          this.#drain();
        });
    }
  }
}

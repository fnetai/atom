// LV8, LV10: pure browser-free watch-rate budget and 4429 hint parser used only by the lazily
// loaded WebSocket transport (`src/shell/live-transport.ts`) and tests, kept separate from
// `src/shell/coalesce.ts` so Home never bundles them eagerly (SH4).

/**
 * LV10: lazy-refilled per-page watch budget that persists across reconnects (zero idle timers, DI14).
 * Burst of 8 immediate sends, refills 1 token per second, caps rolling 10 s sends at 18 (the opening
 * frame counts without waiting). Callers pass a monotonic millisecond clock such as `performance.now()`.
 */
export class WatchBudget {
  private tokens = 8;
  private last: number | null = null;
  private sent: number[] = [];

  constructor(private readonly burst = 8, private readonly refillMs = 1_000, private readonly windowMs = 10_000, private readonly max = 18) {
    this.tokens = burst;
  }

  private sync(now: number): void {
    if (this.last === null) {
      this.last = now;
    } else if (now > this.last) {
      this.tokens = Math.min(this.burst, this.tokens + (now - this.last) / this.refillMs);
      this.last = now;
    }
    const cut = now - this.windowMs;
    while (this.sent.length > 0 && this.sent[0]! <= cut) this.sent.shift();
  }

  delayUntilSend(now: number): number {
    this.sync(now);
    return Math.max(
      this.tokens < 1 ? Math.ceil((1 - this.tokens) * this.refillMs) : 0,
      this.sent.length >= this.max ? Math.max(1, this.sent[0]! + this.windowMs - now) : 0,
    );
  }

  recordSend(now: number): void {
    this.sync(now);
    this.tokens = Math.max(0, this.tokens - 1);
    this.sent.push(now);
  }

  localWindowWaitMs(now: number): number {
    this.sync(now);
    return this.sent.length === 0 ? 0 : Math.max(1_000, Math.min(this.windowMs, this.sent[0]! + this.windowMs - now));
  }

  reset(): void {
    this.tokens = this.burst;
    this.last = null;
    this.sent = [];
  }
}

const WAIT_RE = /^watch rate limit; wait=([1-9]|10)$/;

/** LV8: strictly parses the server's rounded whole-second watch-rate wait hint (`1..10 s`). */
export function parse4429WaitMs(reason: string): number | null {
  const m = WAIT_RE.exec(reason);
  return m === null ? null : Number(m[1]) * 1_000;
}

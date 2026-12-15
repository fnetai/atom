// Pure browser-free helpers shared by `src/shell/live.ts` and tests (LV6).

export const MIN_REFRESH_GAP_MS = 250;

/**
 * LV6: per-resource refresh coalescer. At most one refresh is in flight per resource; further
 * notices while one is in flight combine into one follow-up, with at least 250 ms between runs.
 */
export class Coalescer {
  private gen = 0;
  private readonly inFlight = new Set<string>();
  private readonly queued = new Map<string, () => Promise<void>>();
  private readonly lastRun = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  schedule(key: string, run: () => Promise<void>, minGapMs = MIN_REFRESH_GAP_MS): void {
    if (this.inFlight.has(key)) {
      this.queued.set(key, run);
      return;
    }
    const elapsed = Date.now() - (this.lastRun.get(key) ?? 0);
    const wait = Math.max(0, minGapMs - elapsed);
    if (wait > 0 || this.timers.has(key)) {
      this.queued.set(key, run);
      if (!this.timers.has(key)) {
        const myGen = this.gen;
        const timer = setTimeout(() => {
          if (this.gen !== myGen) return;
          this.timers.delete(key);
          const next = this.queued.get(key);
          if (next === undefined) return;
          this.queued.delete(key);
          this.launch(key, next, minGapMs);
        }, wait);
        this.timers.set(key, timer);
      }
      return;
    }
    this.launch(key, run, minGapMs);
  }

  private launch(key: string, run: () => Promise<void>, minGapMs: number): void {
    const myGen = this.gen;
    this.inFlight.add(key);
    this.lastRun.set(key, Date.now());
    void Promise.resolve()
      .then(run)
      .catch(() => {
        // LV6: background refresh errors never break the loop or raise a failure banner.
      })
      .finally(() => {
        if (this.gen !== myGen) return;
        this.inFlight.delete(key);
        const follow = this.queued.get(key);
        if (follow !== undefined) {
          this.queued.delete(key);
          this.schedule(key, follow, minGapMs);
        }
      });
  }

  clear(): void {
    this.gen++;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queued.clear();
    this.inFlight.clear();
    this.lastRun.clear();
  }
}

/**
 * LV6: picks the next surviving row id after `removedId`, else the previous surviving row id,
 * else the first surviving row, else null.
 */
export function nextSurvivingId(removedId: string, prevIds: readonly string[], nextIds: readonly string[]): string | null {
  const nextSet = new Set(nextIds);
  const idx = prevIds.indexOf(removedId);
  if (idx !== -1) {
    for (let i = idx + 1; i < prevIds.length; i++) {
      if (nextSet.has(prevIds[i]!)) return prevIds[i]!;
    }
    for (let i = idx - 1; i >= 0; i--) {
      if (nextSet.has(prevIds[i]!)) return prevIds[i]!;
    }
  }
  return nextIds[0] ?? null;
}

/** Returns whether two atom snapshots are structurally identical so unchanged objects keep identity (LV6). */
export function sameAtom(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

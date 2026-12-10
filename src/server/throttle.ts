// How often and how many at once a sign-in is tried (A14, A15). Counted in the process: one
// Atom, one count. A try counts when it begins, so that tries made at once all count.

import { availableParallelism } from "node:os";
import { AtomError, type JsonObject } from "../../contract/model";

export interface Tries {
  free: number;
  firstWaitSeconds: number;
  longestWaitSeconds: number;
}

/** A15: what the numbers of tries may be: a wait is never none, so that the count stays a limit. */
export const TRIES_RANGE = { free: [0, 100], first_wait_seconds: [1, 3600], longest_wait_seconds: [1, 86400] } as const satisfies Record<string, readonly [number, number]>;

/** A15: the numbers of `settings/sign-in`: five free, then one second, doubling, up to fifteen minutes, unless set within the ranges. */
export function triesOf(settings: JsonObject | undefined): Tries {
  const tries = (settings?.tries ?? {}) as JsonObject;
  const whole = (value: unknown, otherwise: number, least: number, most: number) => (Number.isInteger(value) && (value as number) >= least && (value as number) <= most ? (value as number) : otherwise);
  return {
    free: whole(tries.free, 5, 0, TRIES_RANGE.free[1]),
    firstWaitSeconds: whole(tries.first_wait_seconds, 1, ...TRIES_RANGE.first_wait_seconds),
    longestWaitSeconds: whole(tries.longest_wait_seconds, 900, ...TRIES_RANGE.longest_wait_seconds),
  };
}

/** A15: at most this many names and addresses are counted at once. */
export const COUNTED_AT_MOST = 100_000;

interface Count {
  tries: number;
  last: number;
}

/** A15: tries counted by what they are counted by: a name as typed, an address. */
export class Counted {
  readonly #counts = new Map<string, Count>();

  /** Refused with `sign_in.too_many` and how long to wait, when the count says to wait; else counted. */
  begin(key: string, tries: Tries, now = Date.now()): void {
    const count = this.#counts.get(key);
    if (count !== undefined && count.tries >= tries.free) {
      const wait = Math.min(tries.firstWaitSeconds * 2 ** (count.tries - tries.free), tries.longestWaitSeconds) * 1000;
      const left = count.last + wait - now;
      if (left > 0) throw new AtomError("sign_in.too_many", String(Math.ceil(left / 1000)));
    }
    this.#counts.delete(key);
    this.#counts.set(key, { tries: (count?.tries ?? 0) + 1, last: now });
    if (this.#counts.size > COUNTED_AT_MOST) this.#forget(tries, now);
  }

  /** A15: a success clears the count of what it was counted by. */
  clear(key: string): void {
    this.#counts.delete(key);
  }

  /** A15: a try that succeeded was counted when it began, and is no failure: it is taken back. */
  succeeded(key: string): void {
    const count = this.#counts.get(key);
    if (count !== undefined && count.tries > 0) count.tries--;
  }

  /**
   * What has waited its longest is forgotten, so that the count does not grow without end;
   * past as many as it keeps, what was tried longest ago goes first (a Map keeps the order).
   */
  #forget(tries: Tries, now: number): void {
    for (const [key, count] of this.#counts) {
      if (this.#counts.size <= COUNTED_AT_MOST / 2) break;
      if (now - count.last > tries.longestWaitSeconds * 1000 || this.#counts.size > COUNTED_AT_MOST) this.#counts.delete(key);
      else break;
    }
  }
}

/** A15: an IPv6 address is counted by its /64. */
export function addressKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = address.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map(group => (group || "0").toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** A14: at most as many password checks at once as the machine has cores. */
export class AtOnce {
  #running = 0;
  readonly #most: number;

  /** How many at once. */
  get most(): number {
    return this.#most;
  }

  constructor(most = availableParallelism()) {
    this.#most = most;
  }

  /** Runs `work` when there is room; else `sign_in.too_many`, before any work is done. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#most) throw new AtomError("sign_in.too_many", "1");
    this.#running++;
    try {
      return await work();
    } finally {
      this.#running--;
    }
  }
}

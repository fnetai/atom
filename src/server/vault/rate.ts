// VT16: per-administrator sliding-window rate limiter for Vault secret reveals.
// At most 10 reveals per minute per user per Atom, using a one-shot idempotent
// reservation handle (`reserve` -> `commit` | `release`) so concurrent requests
// racing across async A27 proof checks cannot bypass the limit, waste single-use
// proofs, double-decrement `inFlight`, or leak reservations.

import { AtomError, type Id } from "../../../contract/model";

/** VT16: at most ten reveals a minute per user per Atom, across all their sessions. */
export const REVEALS_PER_MINUTE = 10;
export const REVEAL_WINDOW_MS = 60_000;
const USERS_COUNTED_AT_MOST = 100_000;

interface Entry {
  stamps: number[];
  inFlight: number;
}

/** One-shot idempotent reservation handle returned by `RevealRate.reserve`. */
export interface RevealSlot {
  /**
   * Releases the in-flight reservation and records a completed reveal timestamp.
   * Throws `429 vault.too_many` if the window is already full; always marks the
   * handle settled and decrements `inFlight` at most once.
   */
  commit(): void;
  /**
   * Releases an uncommitted in-flight reservation (safe to call repeatedly in `finally`).
   */
  release(): void;
}

/** VT16: sliding-window per-user rate limiter (in-process, one per Atom instance). */
export class RevealRate {
  readonly #entries = new Map<Id, Entry>();
  readonly #now: () => number;
  readonly #maxUsers: number;

  constructor(now: () => number = () => Date.now(), maxUsers: number = USERS_COUNTED_AT_MOST) {
    this.#now = now;
    this.#maxUsers = maxUsers;
  }

  #pruneStamps(stamps: number[], now: number): number[] {
    const cutoff = now - REVEAL_WINDOW_MS;
    // Drop expired timestamps and any future-skewed entries if the wall clock stepped backward.
    return stamps.filter(at => at > cutoff && at <= now);
  }

  #waitSeconds(kept: number[], now: number): number {
    return kept.length >= REVEALS_PER_MINUTE ? Math.max(1, Math.ceil((kept[0]! + REVEAL_WINDOW_MS - now) / 1000)) : 1;
  }

  #pruneMap(now: number): void {
    if (this.#entries.size <= this.#maxUsers) return;
    const cutoff = now - REVEAL_WINDOW_MS;
    const target = Math.floor(this.#maxUsers / 2);
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size <= target) break;
      // Never evict a user with an active in-flight reservation.
      if (entry.inFlight > 0) continue;
      if (entry.stamps.length === 0 || entry.stamps[entry.stamps.length - 1]! <= cutoff || this.#entries.size > this.#maxUsers) {
        this.#entries.delete(key);
      } else {
        break;
      }
    }
  }

  /**
   * Reserves an in-flight reveal slot before A27 proof verification.
   * Refuses with `429 vault.too_many` (with wait seconds) if `kept.length + inFlight >= 10`.
   */
  reserve(user: Id): RevealSlot {
    const now = this.#now();
    const prev = this.#entries.get(user);
    const kept = prev === undefined ? [] : this.#pruneStamps(prev.stamps, now);
    const inFlight = prev?.inFlight ?? 0;

    if (kept.length + inFlight >= REVEALS_PER_MINUTE) {
      if (prev !== undefined) {
        prev.stamps = kept;
        this.#entries.delete(user);
        this.#entries.set(user, prev);
      }
      throw new AtomError("vault.too_many", String(this.#waitSeconds(kept, now)));
    }

    const entry: Entry = { stamps: kept, inFlight: inFlight + 1 };
    this.#entries.delete(user);
    this.#entries.set(user, entry);
    this.#pruneMap(now);

    let settled = false;

    const release = (): void => {
      if (settled) return;
      settled = true;
      const cur = this.#entries.get(user);
      if (cur === undefined) return;
      cur.inFlight = Math.max(0, cur.inFlight - 1);
      if (cur.stamps.length === 0 && cur.inFlight === 0) {
        this.#entries.delete(user);
      }
    };

    const commit = (): void => {
      if (settled) return;
      settled = true;
      const atNow = this.#now();
      const cur = this.#entries.get(user) ?? { stamps: [], inFlight: 0 };
      cur.inFlight = Math.max(0, cur.inFlight - 1);
      const fresh = this.#pruneStamps(cur.stamps, atNow);
      cur.stamps = fresh;
      if (fresh.length >= REVEALS_PER_MINUTE) {
        this.#entries.delete(user);
        this.#entries.set(user, cur);
        throw new AtomError("vault.too_many", String(this.#waitSeconds(fresh, atNow)));
      }
      fresh.push(atNow);
      this.#entries.delete(user);
      this.#entries.set(user, cur);
      this.#pruneMap(atNow);
    };

    return { commit, release };
  }
}

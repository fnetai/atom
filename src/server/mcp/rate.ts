// MC10: in-process per-user sliding-window rate limiter for `/mcp` (A54-safe across all of a user's tokens).

import { AtomError, type Id } from "../../../contract/model";

/** MC10: at most 120 `/mcp` requests per minute per principal (matching AG17 per-agent rate). */
export const MCP_REQUESTS_PER_MINUTE = 120;
export const MCP_RATE_WINDOW_MS = 60_000;
const USERS_COUNTED_AT_MOST = 100_000;

export class McpRate {
  readonly #stamps = new Map<Id, number[]>();
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(options: { limit?: number; windowMs?: number; now?: () => number } = {}) {
    this.#limit = options.limit ?? MCP_REQUESTS_PER_MINUTE;
    this.#windowMs = options.windowMs ?? MCP_RATE_WINDOW_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Consumes one request slot for `user`, or throws `AtomError("mcp.too_many", String(waitSeconds))`. */
  take(user: Id): void {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    const prev = this.#stamps.get(user);
    // Drop expired entries and any future-skewed entries on backward wall-clock steps (SR11, VT16).
    const kept = prev === undefined ? [] : prev.filter(at => at > cutoff && at <= now);
    if (kept.length >= this.#limit) {
      this.#stamps.delete(user);
      this.#stamps.set(user, kept);
      const wait = Math.max(1, Math.ceil((kept[0]! + this.#windowMs - now) / 1000));
      throw new AtomError("mcp.too_many", String(wait));
    }
    kept.push(now);
    this.#stamps.delete(user);
    this.#stamps.set(user, kept);
    if (this.#stamps.size > USERS_COUNTED_AT_MOST) {
      for (const [key, list] of this.#stamps) {
        if (this.#stamps.size <= USERS_COUNTED_AT_MOST / 2) break;
        if (list.length === 0 || list[list.length - 1]! <= cutoff || this.#stamps.size > USERS_COUNTED_AT_MOST) {
          this.#stamps.delete(key);
        } else {
          break;
        }
      }
    }
  }
}

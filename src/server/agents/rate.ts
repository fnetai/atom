// AG17: per-agent (120/min) and per-owner-agents (240/min) rate limiting across every door
// (the API, `/mcp`, and the gateway), counted apart from the owner's own requests.
// On PostgreSQL, counts atomically across all replicas in the unsealed `agent_rate` table;
// on SQLite, counts in-process per Atom (matching MC10 and VT16).

import { AtomError, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";

/** AG17: at most 120 calls per minute for one agent across every door. */
export const AGENT_RATE_PER_MINUTE = 120;
/** AG17: at most 240 calls per minute for all of one owner's agents together across every door. */
export const OWNER_AGENTS_RATE_PER_MINUTE = 240;
/** AG17: rate window in milliseconds (one minute). */
export const AGENT_RATE_WINDOW_MS = 60_000;
const BUCKETS_AT_MOST = 100_000;

export interface AgentRateOptions {
  agentLimit?: number;
  ownerLimit?: number;
  windowMs?: number;
  now?: () => number;
}

interface ResolvedConfig {
  agentLimit: number;
  ownerLimit: number;
  windowMs: number;
  now: () => number;
}

const DEFAULT_CONFIG: ResolvedConfig = {
  agentLimit: AGENT_RATE_PER_MINUTE,
  ownerLimit: OWNER_AGENTS_RATE_PER_MINUTE,
  windowMs: AGENT_RATE_WINDOW_MS,
  now: () => Date.now(),
};

/**
 * AG17: in-process sliding-window rate limiter used on SQLite (and directly in unit tests).
 * Checks both the agent's limit and the owner's combined-agents limit before recording a call,
 * so a call rejected by one limit never consumes the other's budget.
 */
export class AgentRate {
  readonly #byAgent = new Map<Id, number[]>();
  readonly #byOwner = new Map<Id, number[]>();
  readonly #agentLimit: number;
  readonly #ownerLimit: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(options: AgentRateOptions = {}) {
    this.#agentLimit = options.agentLimit ?? AGENT_RATE_PER_MINUTE;
    this.#ownerLimit = options.ownerLimit ?? OWNER_AGENTS_RATE_PER_MINUTE;
    this.#windowMs = options.windowMs ?? AGENT_RATE_WINDOW_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Consumes one call slot for `(agentId, ownerId)` or throws `AtomError("agent.too_fast", String(waitSeconds))`. */
  take(agentId: Id, ownerId: Id): void {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    const prevAgent = this.#byAgent.get(agentId);
    const agentKept = prevAgent === undefined ? [] : prevAgent.filter(at => at > cutoff && at <= now);
    if (agentKept.length >= this.#agentLimit) {
      this.#touch(this.#byAgent, agentId, agentKept, cutoff);
      const wait = Math.max(1, Math.ceil((agentKept[0]! + this.#windowMs - now) / 1000));
      throw new AtomError("agent.too_fast", String(wait));
    }

    const prevOwner = this.#byOwner.get(ownerId);
    const ownerKept = prevOwner === undefined ? [] : prevOwner.filter(at => at > cutoff && at <= now);
    if (ownerKept.length >= this.#ownerLimit) {
      this.#touch(this.#byOwner, ownerId, ownerKept, cutoff);
      const wait = Math.max(1, Math.ceil((ownerKept[0]! + this.#windowMs - now) / 1000));
      throw new AtomError("agent.too_fast", String(wait));
    }

    agentKept.push(now);
    ownerKept.push(now);
    this.#touch(this.#byAgent, agentId, agentKept, cutoff);
    this.#touch(this.#byOwner, ownerId, ownerKept, cutoff);
  }

  #touch(map: Map<Id, number[]>, key: Id, kept: number[], cutoff: number): void {
    map.delete(key);
    map.set(key, kept);
    if (map.size > BUCKETS_AT_MOST) {
      for (const [k, list] of map) {
        if (map.size <= BUCKETS_AT_MOST / 2) break;
        if (list.length === 0 || list[list.length - 1]! <= cutoff || map.size > BUCKETS_AT_MOST) {
          map.delete(k);
        } else {
          break;
        }
      }
    }
  }
}

const configs = new WeakMap<Kernel, ResolvedConfig>();
const localLimiters = new WeakMap<Kernel, AgentRate>();

/** Configures AG17 rate options (clock / bounds) for a kernel instance (used by `start` in tests). */
export function configureAgentRate(kernel: Kernel, options: AgentRateOptions): void {
  const resolved: ResolvedConfig = {
    agentLimit: options.agentLimit ?? AGENT_RATE_PER_MINUTE,
    ownerLimit: options.ownerLimit ?? OWNER_AGENTS_RATE_PER_MINUTE,
    windowMs: options.windowMs ?? AGENT_RATE_WINDOW_MS,
    now: options.now ?? (() => Date.now()),
  };
  configs.set(kernel, resolved);
  localLimiters.delete(kernel);
}

/**
 * AG17: counts one call for a recorded asker if (and only if) it is an agent.
 * Called in one place after `recordAsker` for every door (the API, `/mcp`, and the gateway).
 */
export async function countAgentCall(kernel: Kernel, asker: Asker): Promise<void> {
  if (asker.agent === undefined) return;
  const cfg = configs.get(kernel) ?? DEFAULT_CONFIG;
  if (kernel.agentRate !== null) {
    const res = await kernel.agentRate.take(
      asker.agent.id,
      asker.agent.owner,
      cfg.now(),
      cfg.agentLimit,
      cfg.ownerLimit,
      cfg.windowMs,
    );
    if (!res.allowed) {
      throw new AtomError("agent.too_fast", String(res.waitSeconds));
    }
    return;
  }
  let limiter = localLimiters.get(kernel);
  if (limiter === undefined) {
    limiter = new AgentRate(cfg);
    localLimiters.set(kernel, limiter);
  }
  limiter.take(asker.agent.id, asker.agent.owner);
}

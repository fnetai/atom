// CL9, CL10, AG17: PostgreSQL-only operational table interfaces (`ephemeral`, `process_state`, `agent_rate`).
// These non-atom operational tables never acquire `STORE_WRITE_LOCK` and emit zero `C1` changes;
// SQLite kernels expose `null` and keep in-memory state unchanged.

/** CL9: raw row operations on PostgreSQL's `ephemeral` table (sealed payloads managed by `src/server/ephemeral.ts`). */
export interface EphemeralRow {
  payload: Uint8Array;
  expiresAt: number;
}

export interface EphemeralBackend {
  /** Inserts or replaces a sealed row, evicting oldest rows in `kind` when exceeding `cap`. */
  put(kind: string, keyDigest: string, payload: Uint8Array, expiresAt: number, cap: number, nowMs: number): Promise<void>;
  /** Inserts only if `(kind, keyDigest)` does not exist (or existing row is expired), returning whether inserted. */
  putIfAbsent(kind: string, keyDigest: string, payload: Uint8Array, expiresAt: number, nowMs: number): Promise<{ inserted: boolean; row: EphemeralRow }>;
  /** Atomically consumes (`DELETE ... RETURNING`) one unexpired row; returns `null` if missing or expired. */
  consume(kind: string, keyDigest: string, nowMs: number): Promise<EphemeralRow | null>;
  /** Reads one unexpired row; returns `null` if missing or expired. */
  get(kind: string, keyDigest: string, nowMs: number): Promise<EphemeralRow | null>;
  /** Replaces an existing unexpired row (used for sliding TTL re-sealing with updated AAD). */
  update(kind: string, keyDigest: string, payload: Uint8Array, expiresAt: number, nowMs: number): Promise<boolean>;
  /**
   * Executes a row-level locked mutation (`SELECT ... FOR UPDATE`) on `(kind, keyDigest)`:
   * callback receives the current unexpired row (or `null`) and returns the next sealed row to write
   * (`set`), `delete` to remove the row, or `keep` to leave it untouched, plus a return value.
   */
  mutate<T>(
    kind: string,
    keyDigest: string,
    nowMs: number,
    work: (
      current: EphemeralRow | null,
    ) =>
      | { action: "keep"; result: T }
      | { action: "delete"; result: T }
      | { action: "set"; payload: Uint8Array; expiresAt: number; result: T },
  ): Promise<T>;
  /** Deletes one row by `(kind, keyDigest)`. */
  delete(kind: string, keyDigest: string): Promise<void>;
  /** Deletes all rows in `ephemeral` (used by `A45` key replacement). */
  deleteAll(): Promise<void>;
  /** Counts non-expired rows of `kind` (`expires_at > nowMs`). */
  countActive(kind: string, nowMs: number): Promise<number>;
  /** Sweeps expired rows (`expires_at <= nowMs`). */
  sweepExpired(nowMs: number): Promise<number>;
}

/** CL10: raw row operations on PostgreSQL's `process_state` table. */
export interface ProcessStateRow {
  replicaId: string;
  updatedAt: number;
  expiresAt: number;
  payload: string;
}

export interface ProcessStateBackend {
  /** Upserts a replica's sanitized process/cooldown snapshot. */
  upsert(replicaId: string, updatedAt: number, expiresAt: number, payload: string): Promise<void>;
  /** Deletes a replica's row (called immediately when empty or on shutdown). */
  remove(replicaId: string): Promise<void>;
  /** Lists all non-expired rows (`expires_at > nowMs`) ordered by `replica_id`. */
  listActive(nowMs: number): Promise<ProcessStateRow[]>;
  /** Returns `MAX(updated_at)` among non-expired rows (`null` when empty) for active-admin `AC6` watch ticks. */
  maxUpdatedAt(nowMs: number): Promise<number | null>;
}

/** AG17: result of one atomic shared agent/owner rate check on PostgreSQL. */
export type AgentRateResult = { allowed: true } | { allowed: false; waitSeconds: number };

/** AG17: atomic per-agent and per-owner-agents approximate sliding-window rate counter in PostgreSQL's `agent_rate` table. */
export interface AgentRateBackend {
  /**
   * Atomically checks and increments both the agent's window and the owner's combined-agents window
   * (weighted with the immediately preceding window's remaining overlap) in one statement without
   * taking `STORE_WRITE_LOCK`. A call rejected by either limit rolls back so neither bucket is spent.
   */
  take(
    agentId: string,
    ownerId: string,
    nowMs: number,
    agentLimit: number,
    ownerLimit: number,
    windowMs: number,
  ): Promise<AgentRateResult>;
}

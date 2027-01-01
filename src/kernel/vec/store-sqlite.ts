// SM6, SM7, SM8b, SM9, SM10, SM12 (Format 19): SQLite vector storage operations,
// extracted out of `src/kernel/kernel.ts` (matching `src/kernel/search/`).

import type { Database } from "bun:sqlite";
import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { isAtOrUnder } from "../rules";
import type { SearchPath } from "../text";
import {
  diffVecAtomRows,
  parseVecCounter,
  parseVecModelState,
  serializeVecModelState,
  toUint8Copy,
  validateVecRowBatch,
  VEC_AUDIT_MAX,
  VEC_BACKFILL_BATCH,
  VEC_CLAIM_LEASE_MS,
  VEC_DRAIN_LIMIT,
  VEC_FILL_RECHECK_PREFIX,
  VEC_PARK_THRESHOLD_MS,
  VEC_QUIET_MS,
  VEC_SQLITE_SLICE_LIMIT,
  VEC_STORE_KEYS,
  type RawVecRow,
  type VecBackfillResult,
  type VecConfigState,
  type VecDiffRow,
  type VecEligibleAtom,
  type VecEligibleResult,
  type VecLoadRow,
  type VecMeaningConfig,
  type VecModelState,
  type VecQueueCounts,
  type VecQueueItem,
  type VecRowRecord,
  type VecSetModelOptions,
  type VecSliceCursor,
  type VecSlicePage,
  type VecStateRow,
  type VecSweepItem,
  type VecWriteAtomInput,
  type VecWriteAtomResult,
} from "../vec-store";

export interface SqliteVecHost {
  readonly db: Database;
  readonly getAtomPlace: (id: Id) => { id: Id; path: string; type: string; urn: string | null } | null;
  readonly indexed: (path: string, urn: string | null) => boolean;
  readonly searchPathsOf: (typeName: string) => readonly SearchPath[];
  readonly newId: () => Id;
}

function storeGet(db: Database, name: string): string | null {
  const row = db.query<{ value: string }, [string]>(`select value from store where name = ?1`).get(name);
  return row ? row.value : null;
}

function storeSet(db: Database, name: string, value: string): void {
  db.query<unknown, [string, string]>(
    `insert into store (name, value) values (?1, ?2) on conflict (name) do update set value = excluded.value`,
  ).run(name, value);
}

function storeDel(db: Database, name: string): void {
  db.query<unknown, [string]>(`delete from store where name = ?1`).run(name);
}

function nextSeq(db: Database): number {
  const cur = parseVecCounter(storeGet(db, VEC_STORE_KEYS.seq));
  const maxRow = db.query<{ n: number | null }, []>(`select max(seq) as n from vec_state`).get();
  const next = Math.max(cur, maxRow?.n ?? 0) + 1;
  storeSet(db, VEC_STORE_KEYS.seq, String(next));
  return next;
}

function mapFullRow(r: RawVecRow): VecRowRecord {
  return {
    atomId: r.atom_id,
    chunkNo: r.chunk_no,
    gen: r.gen,
    kind: r.kind,
    pathKey: r.path_key,
    startU16: r.start_u16,
    endU16: r.end_u16,
    headingU16: r.heading_u16,
    vec: toUint8Copy(r.vec),
    contentHash: toUint8Copy(r.content_hash),
    inputHash: toUint8Copy(r.input_hash),
  };
}

function readDiffRowsForId(db: Database, atomId: Id): VecDiffRow[] {
  type DiffRaw = {
    chunk_no: number;
    gen: number;
    kind: "passage" | "question";
    path_key: string;
    content_hash: Uint8Array;
    input_hash: Uint8Array;
  };
  return db
    .query<DiffRaw, [string]>(
      `select chunk_no, gen, kind, path_key, content_hash, input_hash
       from atom_vec where atom_id = ?1 order by chunk_no asc`,
    )
    .all(atomId)
    .map(r => ({
      chunkNo: r.chunk_no,
      gen: r.gen,
      kind: r.kind,
      pathKey: r.path_key,
      contentHash: toUint8Copy(r.content_hash),
      inputHash: toUint8Copy(r.input_hash),
    }));
}

export function vecMetaSqlite(host: SqliteVecHost): VecConfigState {
  const db = host.db;
  return {
    gen: parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen)),
    seq: parseVecCounter(storeGet(db, VEC_STORE_KEYS.seq)),
    floor: parseVecCounter(storeGet(db, VEC_STORE_KEYS.floor)),
    model: parseVecModelState(storeGet(db, VEC_STORE_KEYS.model)),
    fillAfter: storeGet(db, VEC_STORE_KEYS.fillAfter),
  };
}

function parseVecAudit(raw: string | null): JsonObject[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is JsonObject => typeof x === "object" && x !== null && !Array.isArray(x));
  } catch {
    return [];
  }
}

export function vecMeaningConfigSqlite(host: SqliteVecHost): VecMeaningConfig {
  const db = host.db;
  return {
    endpoint: storeGet(db, VEC_STORE_KEYS.endpoint),
    audit: parseVecAudit(storeGet(db, VEC_STORE_KEYS.audit)),
  };
}

export function vecSetModelSqlite(
  host: SqliteVecHost,
  model: VecModelState | null,
  options?: VecSetModelOptions,
): { gen: number; seq: number } {
  const db = host.db;
  const prevGen = parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen));
  if (options?.expectedGen !== undefined && prevGen !== options.expectedGen) {
    throw new AtomError("meaning.busy", "vec_gen changed during commit");
  }
  const seq = parseVecCounter(storeGet(db, VEC_STORE_KEYS.seq));
  const nextGen = prevGen + 1;
  storeSet(db, VEC_STORE_KEYS.gen, String(nextGen));
  if (model === null) {
    storeDel(db, VEC_STORE_KEYS.model);
    storeDel(db, VEC_STORE_KEYS.fillAfter);
    db.query(`delete from vec_queue`).run();
  } else {
    storeSet(db, VEC_STORE_KEYS.model, serializeVecModelState(model));
    storeSet(db, VEC_STORE_KEYS.fillAfter, "");
  }
  if (options?.endpoint !== undefined) {
    if (options.endpoint === null) storeDel(db, VEC_STORE_KEYS.endpoint);
    else storeSet(db, VEC_STORE_KEYS.endpoint, options.endpoint);
  }
  if (options?.auditEntry) {
    const prev = parseVecAudit(storeGet(db, VEC_STORE_KEYS.audit));
    const next = [...prev, options.auditEntry].slice(-VEC_AUDIT_MAX);
    storeSet(db, VEC_STORE_KEYS.audit, JSON.stringify(next));
  }
  return { gen: nextGen, seq };
}

/**
 * SM13/SM15: single-winner CAS patch adding `door_mid`/`door_spread` to a calibrated (or `null`/`null`
 * to an uncalibrated) legacy beta.14 `store['vec_model']` (where `door_mid === undefined`) WITHOUT changing `vec_gen`, and starting
 * a same-`gen` recheck backfill (`recheck:` cursor) so `input_hash` reuse drops legacy `fields`
 * rows and refreshes changed body rows.
 */
export function vecPatchDoorCalibrationSqlite(
  host: SqliteVecHost,
  expectedGen: number,
  doorMid: number | null,
  doorSpread: number | null,
): boolean {
  const db = host.db;
  const currentGen = parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen));
  const model = parseVecModelState(storeGet(db, VEC_STORE_KEYS.model));
  if (currentGen !== expectedGen || model === null || model.door_mid !== undefined) {
    return false;
  }
  if (!model.calibrated && (doorMid !== null || doorSpread !== null)) {
    return false;
  }
  const serialized = serializeVecModelState({
    ...model,
    door_mid: doorMid,
    door_spread: doorSpread,
  });
  storeSet(db, VEC_STORE_KEYS.model, serialized);
  storeSet(db, VEC_STORE_KEYS.fillAfter, VEC_FILL_RECHECK_PREFIX);
  return true;
}

export function vecWriteAtomSqlite(host: SqliteVecHost, input: VecWriteAtomInput, atomId: Id): VecWriteAtomResult {
  const db = host.db;
  const model = parseVecModelState(storeGet(db, VEC_STORE_KEYS.model));
  if (model === null) return { ok: false, reason: "off" };

  const currentGen = parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen));
  if (currentGen !== input.gen) return { ok: false, reason: "gen_mismatch" };

  // Validate every vector byte length against the active model's dim inside the write transaction.
  const expectedBytes = model.dim + 4;
  for (const row of input.rows) {
    if (row.vec.byteLength !== expectedBytes) {
      return { ok: false, reason: "dim_mismatch" };
    }
  }

  // Required token check prevents a slow backfill read from overwriting a newer fresh save.
  const qRow = db.query<{ token: string }, [string]>(`select token from vec_queue where atom_id = ?1`).get(atomId);
  if (!qRow || qRow.token !== input.token) {
    return { ok: false, reason: "stale_token" };
  }

  const atomRow = host.getAtomPlace(atomId);
  const eligible =
    atomRow !== null &&
    host.indexed(atomRow.path, atomRow.urn) &&
    (input.rows.length === 0 || host.searchPathsOf(atomRow.type).length > 0);
  if (!eligible) {
    // Also remove any stale vectors and bump vec_state(rows=0, seq) so replicas drop them immediately.
    const hadVec = db.query<{ n: number }, [string]>(`select 1 as n from atom_vec where atom_id = ?1 limit 1`).get(atomId);
    const hadLiveState = db.query<{ n: number }, [string]>(`select 1 as n from vec_state where atom_id = ?1 and rows > 0`).get(atomId);
    if (hadVec !== null || hadLiveState !== null) {
      db.query(`delete from atom_vec where atom_id = ?1`).run(atomId);
      const seq = nextSeq(db);
      db.query<unknown, [string, number, number]>(
        `insert into vec_state (atom_id, seq, gen, rows) values (?1, ?2, ?3, 0)
         on conflict (atom_id) do update set seq = excluded.seq, gen = excluded.gen, rows = 0`,
      ).run(atomId, seq, currentGen);
    }
    db.query(`delete from vec_queue where atom_id = ?1 and token = ?2`).run(atomId, input.token);
    return { ok: false, reason: "ineligible" };
  }

  validateVecRowBatch(input.rows);
  const existing = readDiffRowsForId(db, atomId);
  const { toDelete, toInsert } = diffVecAtomRows(existing, input.rows, input.gen);
  const stateRow = db
    .query<{ seq: number; gen: number; rows: number }, [string]>(`select seq, gen, rows from vec_state where atom_id = ?1`)
    .get(atomId);
  const stateMatches = stateRow !== null && stateRow.gen === input.gen && stateRow.rows === input.rows.length;

  let nextSeqVal: number | null = null;
  if (toDelete.length > 0 || toInsert.length > 0 || !stateMatches) {
    if (toDelete.length > 0) {
      const del = db.query<unknown, [string, number]>(`delete from atom_vec where atom_id = ?1 and chunk_no = ?2`);
      for (const old of toDelete) del.run(atomId, old.chunkNo);
    }
    if (toInsert.length > 0) {
      const ins = db.query<
        unknown,
        [string, number, number, string, string, number, number, number, Uint8Array, Uint8Array, Uint8Array]
      >(
        `insert into atom_vec (atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      );
      for (const row of toInsert) {
        ins.run(
          atomId,
          row.chunkNo,
          input.gen,
          row.kind,
          row.pathKey,
          row.startU16,
          row.endU16,
          row.headingU16,
          row.vec,
          row.contentHash,
          row.inputHash,
        );
      }
    }
    nextSeqVal = nextSeq(db);
    db.query<unknown, [string, number, number, number]>(
      `insert into vec_state (atom_id, seq, gen, rows) values (?1, ?2, ?3, ?4)
       on conflict (atom_id) do update set seq = excluded.seq, gen = excluded.gen, rows = excluded.rows`,
    ).run(atomId, nextSeqVal, input.gen, input.rows.length);
  }

  db.query(`delete from vec_queue where atom_id = ?1 and token = ?2`).run(atomId, input.token);
  return {
    ok: true,
    seq: nextSeqVal,
    written: toInsert.length,
    deleted: toDelete.length,
    rows: input.rows.length,
  };
}

/** SM10: lean first-load slice selecting only `(atom_id, chunk_no, kind, vec)` (single blob copy per row). */
export function vecReadSliceSqlite(
  host: SqliteVecHost,
  gen: number,
  after: VecSliceCursor | null,
  limit = VEC_SQLITE_SLICE_LIMIT,
): VecSlicePage {
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_SQLITE_SLICE_LIMIT);
  type LoadRaw = { atom_id: string; chunk_no: number; kind: "passage" | "question"; vec: Uint8Array };
  const rows =
    after === null
      ? host.db
          .query<LoadRaw, [number, number]>(
            `select atom_id, chunk_no, kind, vec from atom_vec where gen = ?1 order by atom_id asc, chunk_no asc limit ?2`,
          )
          .all(gen, cap + 1)
      : host.db
          .query<LoadRaw, [number, string, number, number]>(
            `select atom_id, chunk_no, kind, vec from atom_vec
             where gen = ?1 and (atom_id > ?2 or (atom_id = ?2 and chunk_no > ?3))
             order by atom_id asc, chunk_no asc limit ?4`,
          )
          .all(gen, after.atomId, after.chunkNo, cap + 1);
  const more = rows.length > cap;
  const slice = more ? rows.slice(0, cap) : rows;
  const out: VecLoadRow[] = slice.map(r => ({
    atomId: r.atom_id,
    chunkNo: r.chunk_no,
    kind: r.kind,
    vec: toUint8Copy(r.vec),
  }));
  const last = out.at(-1);
  return {
    rows: out,
    next: more && last !== undefined ? { atomId: last.atomId, chunkNo: last.chunkNo } : null,
    more,
  };
}

export function vecReadStateSinceSqlite(host: SqliteVecHost, afterSeq: number, limit: number): VecStateRow[] {
  const start = Math.max(0, Math.floor(afterSeq));
  const cap = Math.max(1, Math.floor(limit));
  return host.db
    .query<{ atom_id: string; seq: number; gen: number; rows: number }, [number, number]>(
      `select atom_id, seq, gen, rows from vec_state where seq > ?1 order by seq asc limit ?2`,
    )
    .all(start, cap)
    .map(r => ({ atomId: r.atom_id, seq: r.seq, gen: r.gen, rows: r.rows }));
}

export function vecReadAtomRowsSqlite(host: SqliteVecHost, atomIds: readonly Id[], gen: number): Map<Id, VecRowRecord[]> {
  if (atomIds.length === 0) return new Map();
  const out = new Map<Id, VecRowRecord[]>();
  const rows = host.db
    .query<RawVecRow, [number, string]>(
      `select atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash
       from atom_vec
       where gen = ?1 and atom_id in (select value from json_each(?2))
       order by atom_id asc, chunk_no asc`,
    )
    .all(gen, JSON.stringify([...new Set(atomIds)]));
  for (const r of rows) {
    let list = out.get(r.atom_id);
    if (list === undefined) {
      list = [];
      out.set(r.atom_id, list);
    }
    list.push(mapFullRow(r));
  }
  return out;
}

export function vecReadEligibleSqlite(host: SqliteVecHost, atomIds: readonly Id[]): VecEligibleResult {
  const db = host.db;
  const gen = parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen));
  const enabled = parseVecModelState(storeGet(db, VEC_STORE_KEYS.model)) !== null;
  const out = new Map<Id, VecEligibleAtom>();
  if (!enabled || atomIds.length === 0) return { gen, enabled, atoms: out };
  const pathsByType = new Map<string, readonly SearchPath[]>();
  const rbacPath = db.query<{ path: string }, []>(`select path from atom where urn = 'rbac' limit 1`).get()?.path ?? null;
  const rows = db
    .query<{ id: string; name: string; path: string; type: string; urn: string | null; doc: string }, [string]>(
      `select id, name, path, type, urn, doc
       from atom
       where id in (select value from json_each(?1))`,
    )
    .all(JSON.stringify([...new Set(atomIds)]));
  for (const r of rows) {
    if (!host.indexed(r.path, r.urn)) continue;
    if (r.urn === "rbac" || (rbacPath !== null && isAtOrUnder(r.path, rbacPath))) continue;
    let paths = pathsByType.get(r.type);
    if (paths === undefined) {
      paths = host.searchPathsOf(r.type);
      pathsByType.set(r.type, paths);
    }
    if (paths.length === 0) continue;
    let parsed: JsonObject;
    try {
      const value: unknown = JSON.parse(r.doc);
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      parsed = value as JsonObject;
    } catch {
      continue;
    }
    out.set(r.id, { id: r.id, name: r.name, type: r.type, urn: r.urn, doc: parsed, paths });
  }
  return { gen, enabled, atoms: out };
}

export function vecNextWakeAtSqlite(
  host: SqliteVecHost,
  nowMs: number,
  quietMs = VEC_QUIET_MS,
  parkThresholdMs = VEC_PARK_THRESHOLD_MS,
): number | null {
  const now = Math.floor(nowMs);
  const quiet = Math.max(0, Math.floor(quietMs));
  const parkCutoff = now + Math.max(0, Math.floor(parkThresholdMs));
  const row = host.db
    .query<{ next_at: number | null }, [number, number]>(
      `select min(max(updated_at + ?1, retry_at)) as next_at
       from vec_queue
       where retry_at <= ?2`,
    )
    .get(quiet, parkCutoff);
  return row?.next_at ?? null;
}

export function vecQueueCountsSqlite(
  host: SqliteVecHost,
  nowMs: number,
  parkThresholdMs = VEC_PARK_THRESHOLD_MS,
): VecQueueCounts {
  const parkCutoff = Math.floor(nowMs) + Math.max(0, Math.floor(parkThresholdMs));
  const currentGen = parseVecCounter(storeGet(host.db, VEC_STORE_KEYS.gen));
  const row = host.db
    .query<{ pending: number; parked: number; unindexed: number }, [number, number]>(
      `select
         coalesce(sum(case when q.retry_at <= ?1 then 1 else 0 end), 0) as pending,
         coalesce(sum(case when q.retry_at > ?1 then 1 else 0 end), 0) as parked,
         coalesce(sum(case when q.retry_at <= ?1 and s.atom_id is null then 1 else 0 end), 0) as unindexed
       from vec_queue q
       left join vec_state s on s.atom_id = q.atom_id and s.gen = ?2 and s.rows > 0`,
    )
    .get(parkCutoff, currentGen);
  return {
    pending: row?.pending ?? 0,
    parked: row?.parked ?? 0,
    unindexed: row?.unindexed ?? 0,
  };
}

/** Exact allocated bytes for Format 19 vector tables and all indexes (incl. PK autoindex) using `dbstat` `aggregate = true`. */
export function vecDiskBytesSqlite(host: SqliteVecHost): number {
  const objects = host.db
    .query<{ name: string }, []>(
      `select name from sqlite_master where tbl_name in ('atom_vec', 'vec_state', 'vec_queue')`,
    )
    .all();
  const q = host.db.query<{ pgsize: number }, [string]>(
    `select pgsize from dbstat where name = ?1 and aggregate = true`,
  );
  let total = 0;
  for (const obj of objects) {
    const row = q.get(obj.name);
    if (row !== null) total += Number(row.pgsize);
  }
  return total;
}

/** SM9, SM12: deletes up to `limit` rows strictly older than `currentGen` using `atom_vec_ix_gen`. */
export function vecDrainOldGenSqlite(host: SqliteVecHost, currentGen: number, limit = VEC_DRAIN_LIMIT): { deleted: number; more: boolean } {
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_DRAIN_LIMIT);
  const targets = host.db
    .query<{ atom_id: string; chunk_no: number }, [number, number]>(
      `select atom_id, chunk_no from atom_vec where gen < ?1 order by gen asc, atom_id asc, chunk_no asc limit ?2`,
    )
    .all(currentGen, cap + 1);
  const more = targets.length > cap;
  const batch = more ? targets.slice(0, cap) : targets;
  if (batch.length > 0) {
    const del = host.db.query<unknown, [string, number]>(`delete from atom_vec where atom_id = ?1 and chunk_no = ?2`);
    for (const t of batch) del.run(t.atom_id, t.chunk_no);
  }
  return { deleted: batch.length, more };
}

export function vecPruneFloorSqlite(host: SqliteVecHost, maxSeq: number, limit = VEC_DRAIN_LIMIT): { pruned: number; floor: number } {
  const db = host.db;
  const maxRow = db.query<{ n: number | null }, []>(`select max(seq) as n from vec_state`).get();
  const liveSeq = Math.max(parseVecCounter(storeGet(db, VEC_STORE_KEYS.seq)), maxRow?.n ?? 0);
  const upper = Math.min(Math.max(0, Math.floor(maxSeq)), liveSeq);
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_DRAIN_LIMIT);
  const oldFloor = parseVecCounter(storeGet(db, VEC_STORE_KEYS.floor));
  const rows = db
    .query<{ atom_id: string; seq: number }, [number, number]>(
      `select atom_id, seq from vec_state where rows = 0 and seq <= ?1 order by seq asc limit ?2`,
    )
    .all(upper, cap + 1);
  const hasMore = rows.length > cap;
  const batch = hasMore ? rows.slice(0, cap) : rows;
  if (batch.length > 0) {
    const del = db.query<unknown, [string]>(`delete from vec_state where atom_id = ?1 and rows = 0`);
    for (const r of batch) del.run(r.atom_id);
  }
  const nextFloor = hasMore ? Math.max(oldFloor, batch.at(-1)!.seq) : Math.max(oldFloor, upper);
  if (nextFloor > oldFloor) storeSet(db, VEC_STORE_KEYS.floor, String(nextFloor));
  return { pruned: batch.length, floor: nextFloor };
}

export function vecClaimQueueSqlite(
  host: SqliteVecHost,
  options: { nowMs: number; quietMs?: number; leaseMs?: number; limit?: number },
): VecQueueItem[] {
  const db = host.db;
  const nowMs = Math.floor(options.nowMs);
  const quietMs = Math.max(0, Math.floor(options.quietMs ?? VEC_QUIET_MS));
  const leaseMs = Math.max(1, Math.floor(options.leaseMs ?? VEC_CLAIM_LEASE_MS));
  const cap = Math.min(Math.max(1, Math.floor(options.limit ?? 32)), VEC_DRAIN_LIMIT);
  const quietBefore = nowMs - quietMs;
  const retryAt = nowMs + leaseMs;
  const rows = db
    .query<{ atom_id: string; updated_at: number; token: string; attempts: number }, [number, number, number]>(
      `select atom_id, updated_at, token, attempts
       from vec_queue
       where updated_at <= ?1 and retry_at <= ?2
       order by updated_at desc, atom_id asc
       limit ?3`,
    )
    .all(quietBefore, nowMs, cap);
  if (rows.length === 0) return [];
  const claim = db.query<unknown, [number, string]>(
    `update vec_queue set retry_at = ?1, attempts = attempts + 1 where atom_id = ?2`,
  );
  return rows.map(r => {
    claim.run(retryAt, r.atom_id);
    return {
      atomId: r.atom_id,
      updatedAt: r.updated_at,
      token: r.token,
      attempts: r.attempts + 1,
      retryAt,
    };
  });
}

export function vecFailQueueSqlite(host: SqliteVecHost, atomId: Id, token: string, nextRetryAtMs: number): boolean {
  const retry = Math.max(0, Math.floor(nextRetryAtMs));
  const res = host.db
    .query<unknown, [number, string, string]>(`update vec_queue set retry_at = ?1 where atom_id = ?2 and token = ?3`)
    .run(retry, atomId, token);
  return res.changes > 0;
}

/**
 * SM8b: bounded backfill that ONLY fills `vec_queue` inside one transaction and advances
 * `store['vec_fill_after']` atomically. Uses each atom's own `updated_at` with `ON CONFLICT DO NOTHING`
 * so fresh saves keep priority and are never overwritten. Deletes `vec_fill_after` when finished
 * (`null` = finished, `""` = start from beginning).
 */
export function vecAdvanceBackfillSqlite(host: SqliteVecHost, limit = VEC_BACKFILL_BATCH): VecBackfillResult {
  const db = host.db;
  const model = parseVecModelState(storeGet(db, VEC_STORE_KEYS.model));
  if (model === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };
  const rawCursor = storeGet(db, VEC_STORE_KEYS.fillAfter);
  if (rawCursor === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };
  const recheck = rawCursor.startsWith(VEC_FILL_RECHECK_PREFIX);
  const cursor = recheck ? rawCursor.slice(VEC_FILL_RECHECK_PREFIX.length) : rawCursor;

  const currentGen = parseVecCounter(storeGet(db, VEC_STORE_KEYS.gen));
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_BACKFILL_BATCH);
  const rows = db
    .query<{ id: string; path: string; type: string; urn: string | null; updated_at: string }, [string, number]>(
      `select id, path, type, urn, updated_at from atom where id > ?1 order by id asc limit ?2`,
    )
    .all(cursor, cap);

  let enqueued = 0;
  if (rows.length > 0) {
    if (recheck) {
      const insRecheck = db.query<unknown, [string, number, string]>(
        `insert into vec_queue (atom_id, updated_at, token, attempts, retry_at)
         values (?1, ?2, ?3, 0, 0)
         on conflict (atom_id) do nothing`,
      );
      for (const r of rows) {
        if (!host.indexed(r.path, r.urn) || host.searchPathsOf(r.type).length === 0) continue;
        const ms = Date.parse(r.updated_at);
        const updatedAt = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
        const res = insRecheck.run(r.id, updatedAt, host.newId());
        if (res.changes > 0) enqueued++;
      }
    } else {
      const ins = db.query<unknown, [string, number, string, number]>(
        `insert into vec_queue (atom_id, updated_at, token, attempts, retry_at)
         select ?1, ?2, ?3, 0, 0
         where not exists (select 1 from atom_vec where atom_id = ?1 and gen = ?4)
         on conflict (atom_id) do nothing`,
      );
      for (const r of rows) {
        if (!host.indexed(r.path, r.urn) || host.searchPathsOf(r.type).length === 0) continue;
        const ms = Date.parse(r.updated_at);
        const updatedAt = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
        const res = ins.run(r.id, updatedAt, host.newId(), currentGen);
        if (res.changes > 0) enqueued++;
      }
    }
  }

  if (rows.length < cap) {
    storeDel(db, VEC_STORE_KEYS.fillAfter);
    return { enqueued, scanned: rows.length, done: true, cursor: null };
  }
  const nextCursor = (recheck ? VEC_FILL_RECHECK_PREFIX : "") + rows.at(-1)!.id;
  storeSet(db, VEC_STORE_KEYS.fillAfter, nextCursor);
  return { enqueued, scanned: rows.length, done: false, cursor: nextCursor };
}

/**
 * Single-tx enqueue helper gated on valid `store['vec_model']` inside the active write transaction.
 * Re-checks live existence, `indexed(path, urn)`, and searchable paths at commit so a same-tx
 * create/update followed by delete or kept-out move never leaks an atom ID into `vec_queue`.
 * Returns `true` if rows were enqueued.
 */
export function vecEnqueueManySqlite(host: SqliteVecHost, atomIds: readonly Id[]): boolean {
  if (atomIds.length === 0) return false;
  const db = host.db;
  if (parseVecModelState(storeGet(db, VEC_STORE_KEYS.model)) === null) return false;
  const nowMs = Date.now();
  const searchableByType = new Map<string, boolean>();
  const up = db.query<unknown, [string, number, string]>(
    `insert into vec_queue (atom_id, updated_at, token, attempts, retry_at)
     values (?1, ?2, ?3, 0, 0)
     on conflict (atom_id) do update set
       updated_at = excluded.updated_at,
       token = excluded.token,
       attempts = 0,
       retry_at = 0`,
  );
  const hasVecRow = db.query<{ n: number }, [string]>(`select 1 as n from atom_vec where atom_id = ?1 limit 1`);
  const hasLiveState = db.query<{ n: number }, [string]>(`select 1 as n from vec_state where atom_id = ?1 and rows > 0 limit 1`);
  let touched = false;
  for (const aid of new Set(atomIds)) {
    const place = host.getAtomPlace(aid);
    if (place === null || !host.indexed(place.path, place.urn)) continue;
    let searchable = searchableByType.get(place.type);
    if (searchable === undefined) {
      searchable = host.searchPathsOf(place.type).length > 0;
      searchableByType.set(place.type, searchable);
    }
    if (!searchable && hasVecRow.get(aid) === null && hasLiveState.get(aid) === null) continue;
    up.run(aid, nowMs, host.newId());
    touched = true;
  }
  return touched;
}

/**
 * Type-sweep enqueue helper: always issues a NEW `token` (invalidating any in-flight write cut with
 * old paths) while keeping `updated_at = max(existing, atom's own)` so swept atoms stay behind fresh saves.
 * Returns `true` if rows were enqueued.
 */
export function vecEnqueueSweptSqlite(host: SqliteVecHost, items: readonly VecSweepItem[]): boolean {
  if (items.length === 0) return false;
  const db = host.db;
  if (parseVecModelState(storeGet(db, VEC_STORE_KEYS.model)) === null) return false;
  const up = db.query<unknown, [string, number, string]>(
    `insert into vec_queue (atom_id, updated_at, token, attempts, retry_at)
     values (?1, ?2, ?3, 0, 0)
     on conflict (atom_id) do update set
       updated_at = max(vec_queue.updated_at, excluded.updated_at),
       token = excluded.token,
       attempts = 0,
       retry_at = 0`,
  );
  for (const item of items) {
    up.run(item.id, item.updatedAt, host.newId());
  }
  return true;
}

/**
 * SM7, SM10: deletes `vec_queue` + `atom_vec` for a removed or newly kept-out subtree and bumps
 * `vec_state` (`rows = 0`) with monotonic `vec_seq` via `row_number()` in one SQL statement.
 */
export function vecDropSubtreeSqlite(host: SqliteVecHost, rootPath: string, lower: string, upper: string): void {
  const db = host.db;
  const genRaw = storeGet(db, VEC_STORE_KEYS.gen);
  if (genRaw === null) return;
  const gen = parseVecCounter(genRaw);
  db.query<unknown, [string, string, string]>(
    `delete from vec_queue where atom_id in (select id from atom where path = ?1 or (path >= ?2 and path < ?3))`,
  ).run(rootPath, lower, upper);
  const bumped = db
    .query<unknown, [string, string, string, number]>(
      `with
         base(seq) as (
           select max(
             coalesce((select cast(value as integer) from store where name = 'vec_seq'), 0),
             coalesce((select max(seq) from vec_state), 0)
           )
         ),
         affected(id, rn) as (
           select id, row_number() over (order by id)
           from (
             select distinct a.id
             from atom a
             where (a.path = ?1 or (a.path >= ?2 and a.path < ?3))
               and (
                 exists (select 1 from atom_vec v where v.atom_id = a.id)
                 or exists (select 1 from vec_state s where s.atom_id = a.id and s.rows > 0)
               )
           )
         )
       insert into vec_state (atom_id, seq, gen, rows)
       select affected.id, base.seq + affected.rn, ?4, 0
       from affected, base
       where true
       on conflict (atom_id) do update set
         seq = excluded.seq,
         gen = excluded.gen,
         rows = 0`,
    )
    .run(rootPath, lower, upper, gen);
  if (bumped.changes > 0) {
    const maxRow = db.query<{ n: number | null }, []>(`select max(seq) as n from vec_state`).get();
    if (maxRow?.n !== null && maxRow?.n !== undefined) {
      storeSet(db, VEC_STORE_KEYS.seq, String(maxRow.n));
    }
  }
  db.query<unknown, [string, string, string]>(
    `delete from atom_vec where atom_id in (select id from atom where path = ?1 or (path >= ?2 and path < ?3))`,
  ).run(rootPath, lower, upper);
}

/** SM10: reads current `vec_state` rows for specific atoms so `query` verifies `st.seq <= hit.seq` (drop stale slots where `vec_state` moved past `hit.seq`). */
export function vecStateByAtomIdsSqlite(
  host: SqliteVecHost,
  atomIds: readonly Id[],
): Map<Id, { seq: number; gen: number; rows: number }> {
  const out = new Map<Id, { seq: number; gen: number; rows: number }>();
  if (atomIds.length === 0) return out;
  const rows = host.db
    .query<{ atom_id: string; seq: number; gen: number; rows: number }, [string]>(
      `select atom_id, seq, gen, rows from vec_state where atom_id in (select value from json_each(?1))`,
    )
    .all(JSON.stringify(atomIds));
  for (const r of rows) {
    out.set(r.atom_id, { seq: Number(r.seq), gen: Number(r.gen), rows: Number(r.rows) });
  }
  return out;
}

/**
 * SM8a: bounded caller-scoped `vec_queue` ID lookup so 64 hidden dirty rows can never mask a
 * caller's own dirty row when reporting `meaning: "catching_up"`.
 */
export function vecQueueIdsInPathsSqlite(
  host: SqliteVecHost,
  spans: readonly [string, string][] | null,
  outRange: readonly [string, string] | null,
  limit: number,
): Id[] {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  const outLo = outRange?.[0] ?? "";
  const outHi = outRange?.[1] ?? "";
  if (spans !== null && spans.length === 0) return [];
  const rows =
    spans === null
      ? host.db
          .query<{ atom_id: string }, [string, string, number]>(
            `select q.atom_id from vec_queue q join atom a on a.id = q.atom_id
             where not (a.path >= ?1 and a.path < ?2)
             order by q.updated_at desc, q.atom_id asc limit ?3`,
          )
          .all(outLo, outHi, cap)
      : host.db
          .query<{ atom_id: string }, [string, string, string, number]>(
            `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each(?1))
             select q.atom_id from vec_queue q join atom a on a.id = q.atom_id
             where exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi)
               and not (a.path >= ?2 and a.path < ?3)
             order by q.updated_at desc, q.atom_id asc limit ?4`,
          )
          .all(JSON.stringify(spans), outLo, outHi, cap);
  return rows.map(r => r.atom_id);
}

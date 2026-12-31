// SM6, SM7, SM8b, SM9, SM10, SM12 (Format 19): PostgreSQL vector storage operations,
// extracted out of `src/kernel/postgres.ts` (matching `src/kernel/search/`).

import type { TransactionSQL } from "bun";
import type { Id } from "../../../contract/model";
import {
  bytesToHex,
  diffVecAtomRows,
  parseVecCounter,
  parseVecModelState,
  serializeVecModelState,
  toUint8Copy,
  validateVecRowBatch,
  VEC_BACKFILL_BATCH,
  VEC_CLAIM_LEASE_MS,
  VEC_DRAIN_LIMIT,
  VEC_PG_SLICE_LIMIT,
  VEC_QUIET_MS,
  VEC_STORE_KEYS,
  type RawVecRow,
  type VecBackfillResult,
  type VecConfigState,
  type VecLoadRow,
  type VecModelState,
  type VecQueueItem,
  type VecRowRecord,
  type VecSliceCursor,
  type VecSlicePage,
  type VecStateRow,
  type VecWriteAtomInput,
  type VecWriteAtomResult,
} from "../vec-store";

export interface PgVecHost {
  readonly getAtom: (pg: TransactionSQL, id: Id) => Promise<{ id: Id; path: string; type: string; urn: string | null } | null>;
  readonly indexed: (pg: TransactionSQL, path: string, urn: string | null) => Promise<boolean>;
  readonly searchPathsOf: (pg: TransactionSQL, typeName: string) => Promise<readonly unknown[]>;
  readonly newId: () => Id;
}

async function storeGet(pg: TransactionSQL, name: string): Promise<string | null> {
  const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = ${name}`;
  return row ? row.value : null;
}

async function storeSet(pg: TransactionSQL, name: string, value: string): Promise<void> {
  await pg`
    INSERT INTO store (name, value) VALUES (${name}, ${value})
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
  `;
}

async function storeDel(pg: TransactionSQL, name: string): Promise<void> {
  await pg`DELETE FROM store WHERE name = ${name}`;
}

async function nextSeq(pg: TransactionSQL): Promise<number> {
  const [row] = await pg<{ seq: string | number }[]>`
    WITH cur AS (
      SELECT GREATEST(
        COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
        COALESCE((SELECT max(seq) FROM vec_state), 0)
      ) + 1 AS next_seq
    )
    INSERT INTO store (name, value)
    SELECT ${VEC_STORE_KEYS.seq}, next_seq::text FROM cur
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    RETURNING value::bigint AS seq
  `;
  return Number(row!.seq);
}

function mapFullRow(r: RawVecRow): VecRowRecord {
  return {
    atomId: r.atom_id,
    chunkNo: Number(r.chunk_no),
    gen: Number(r.gen),
    kind: r.kind,
    pathKey: r.path_key,
    startU16: Number(r.start_u16),
    endU16: Number(r.end_u16),
    headingU16: Number(r.heading_u16),
    vec: toUint8Copy(r.vec),
    contentHash: toUint8Copy(r.content_hash),
    inputHash: toUint8Copy(r.input_hash),
  };
}

async function readAtomRowsForId(pg: TransactionSQL, atomId: Id): Promise<VecRowRecord[]> {
  const rows = await pg<RawVecRow[]>`
    SELECT atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash
    FROM atom_vec WHERE atom_id = ${atomId} ORDER BY chunk_no ASC
  `;
  return rows.map(mapFullRow);
}

export async function vecMetaPg(pg: TransactionSQL): Promise<VecConfigState> {
  const rows = await pg<{ name: string; value: string }[]>`
    SELECT name, value FROM store WHERE name = ANY(${pg.array(Object.values(VEC_STORE_KEYS), "TEXT")})
  `;
  const map = new Map(rows.map(r => [r.name, r.value]));
  return {
    gen: parseVecCounter(map.get(VEC_STORE_KEYS.gen)),
    seq: parseVecCounter(map.get(VEC_STORE_KEYS.seq)),
    floor: parseVecCounter(map.get(VEC_STORE_KEYS.floor)),
    model: parseVecModelState(map.get(VEC_STORE_KEYS.model)),
    fillAfter: map.get(VEC_STORE_KEYS.fillAfter) ?? null,
  };
}

export async function vecSetModelPg(pg: TransactionSQL, model: VecModelState | null): Promise<{ gen: number; seq: number }> {
  const prevGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  const seq = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.seq));
  const nextGen = prevGen + 1;
  await storeSet(pg, VEC_STORE_KEYS.gen, String(nextGen));
  if (model === null) {
    await storeDel(pg, VEC_STORE_KEYS.model);
    await storeDel(pg, VEC_STORE_KEYS.fillAfter);
    await pg`DELETE FROM vec_queue`;
  } else {
    await storeSet(pg, VEC_STORE_KEYS.model, serializeVecModelState(model));
    await storeSet(pg, VEC_STORE_KEYS.fillAfter, "");
  }
  return { gen: nextGen, seq };
}

export async function vecWriteAtomPg(
  host: PgVecHost,
  pg: TransactionSQL,
  input: VecWriteAtomInput,
  atomId: Id,
): Promise<VecWriteAtomResult> {
  const model = parseVecModelState(await storeGet(pg, VEC_STORE_KEYS.model));
  if (model === null) return { ok: false, reason: "off" };

  const currentGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  if (currentGen !== input.gen) return { ok: false, reason: "gen_mismatch" };

  // Validate every vector byte length against the active model's dim inside STORE_WRITE_LOCK.
  const expectedBytes = model.dim + 4;
  for (const row of input.rows) {
    if (row.vec.byteLength !== expectedBytes) {
      return { ok: false, reason: "dim_mismatch" };
    }
  }

  // Required token check prevents a slow backfill read from overwriting a newer fresh save.
  const [qRow] = await pg<{ token: string }[]>`SELECT token FROM vec_queue WHERE atom_id = ${atomId}`;
  if (!qRow || qRow.token !== input.token) {
    return { ok: false, reason: "stale_token" };
  }

  const atomRow = await host.getAtom(pg, atomId);
  const eligible =
    atomRow !== null &&
    (await host.indexed(pg, atomRow.path, atomRow.urn)) &&
    (input.rows.length === 0 || (await host.searchPathsOf(pg, atomRow.type)).length > 0);
  if (!eligible) {
    const [hadVec] = await pg<{ n: number }[]>`SELECT 1 AS n FROM atom_vec WHERE atom_id = ${atomId} LIMIT 1`;
    const [hadLiveState] = await pg<{ n: number }[]>`SELECT 1 AS n FROM vec_state WHERE atom_id = ${atomId} AND rows > 0`;
    if (hadVec !== undefined || hadLiveState !== undefined) {
      await pg`DELETE FROM atom_vec WHERE atom_id = ${atomId}`;
      const seq = await nextSeq(pg);
      await pg`
        INSERT INTO vec_state (atom_id, seq, gen, rows)
        VALUES (${atomId}, ${seq}, ${currentGen}, 0)
        ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = 0
      `;
    }
    await pg`DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}`;
    return { ok: false, reason: "ineligible" };
  }

  validateVecRowBatch(input.rows);
  const existing = await readAtomRowsForId(pg, atomId);
  const { toDelete, toInsert } = diffVecAtomRows(existing, input.rows, input.gen);
  const [stateRow] = await pg<{ seq: string | number; gen: number; rows: number }[]>`
    SELECT seq, gen, rows FROM vec_state WHERE atom_id = ${atomId}
  `;
  const stateMatches = stateRow !== undefined && Number(stateRow.gen) === input.gen && Number(stateRow.rows) === input.rows.length;

  let nextSeqVal: number | null = null;
  if (toDelete.length > 0 || toInsert.length > 0 || !stateMatches) {
    if (toDelete.length > 0) {
      const delChunks = toDelete.map(r => r.chunkNo);
      await pg`DELETE FROM atom_vec WHERE atom_id = ${atomId} AND chunk_no = ANY(${pg.array(delChunks, "INT4")})`;
    }
    if (toInsert.length > 0) {
      // Single multi-row INSERT RTT inside STORE_WRITE_LOCK (zero per-passage round trips).
      const payload = toInsert.map(row => ({
        chunk_no: row.chunkNo,
        kind: row.kind,
        path_key: row.pathKey,
        start_u16: row.startU16,
        end_u16: row.endU16,
        heading_u16: row.headingU16,
        vec_hex: bytesToHex(row.vec),
        content_hex: bytesToHex(row.contentHash),
        input_hex: bytesToHex(row.inputHash),
      }));
      await pg`
        INSERT INTO atom_vec (atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash)
        SELECT
          ${atomId},
          x.chunk_no,
          ${input.gen},
          x.kind,
          x.path_key,
          x.start_u16,
          x.end_u16,
          x.heading_u16,
          decode(x.vec_hex, 'hex'),
          decode(x.content_hex, 'hex'),
          decode(x.input_hex, 'hex')
        FROM jsonb_to_recordset(CAST(${JSON.stringify(payload)} AS text)::jsonb) AS x(
          chunk_no integer,
          kind text,
          path_key text,
          start_u16 integer,
          end_u16 integer,
          heading_u16 integer,
          vec_hex text,
          content_hex text,
          input_hex text
        )
      `;
    }
    nextSeqVal = await nextSeq(pg);
    await pg`
      INSERT INTO vec_state (atom_id, seq, gen, rows)
      VALUES (${atomId}, ${nextSeqVal}, ${input.gen}, ${input.rows.length})
      ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = EXCLUDED.rows
    `;
  }

  await pg`DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}`;
  return {
    ok: true,
    seq: nextSeqVal,
    written: toInsert.length,
    deleted: toDelete.length,
    rows: input.rows.length,
  };
}

/** SM10: lean first-load slice selecting only `(atom_id, chunk_no, kind, vec)` outside `STORE_WRITE_LOCK`. */
export async function vecReadSlicePg(
  pg: TransactionSQL,
  gen: number,
  after: VecSliceCursor | null,
  limit = VEC_PG_SLICE_LIMIT,
): Promise<VecSlicePage> {
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_PG_SLICE_LIMIT);
  type LoadRaw = { atom_id: string; chunk_no: number; kind: "passage" | "question"; vec: Uint8Array };
  const rows =
    after === null
      ? await pg<LoadRaw[]>`
          SELECT atom_id, chunk_no, kind, vec FROM atom_vec
          WHERE gen = ${gen}
          ORDER BY atom_id ASC, chunk_no ASC
          LIMIT ${cap + 1}
        `
      : await pg<LoadRaw[]>`
          SELECT atom_id, chunk_no, kind, vec FROM atom_vec
          WHERE gen = ${gen} AND (atom_id > ${after.atomId} OR (atom_id = ${after.atomId} AND chunk_no > ${after.chunkNo}))
          ORDER BY atom_id ASC, chunk_no ASC
          LIMIT ${cap + 1}
        `;
  const more = rows.length > cap;
  const slice = more ? rows.slice(0, cap) : rows;
  const out: VecLoadRow[] = slice.map(r => ({
    atomId: r.atom_id,
    chunkNo: Number(r.chunk_no),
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

export async function vecReadStateSincePg(pg: TransactionSQL, afterSeq: number, limit: number): Promise<VecStateRow[]> {
  const start = Math.max(0, Math.floor(afterSeq));
  const cap = Math.max(1, Math.floor(limit));
  const rows = await pg<{ atom_id: string; seq: string | number; gen: number; rows: number }[]>`
    SELECT atom_id, seq, gen, rows FROM vec_state WHERE seq > ${start} ORDER BY seq ASC LIMIT ${cap}
  `;
  return rows.map(r => ({ atomId: r.atom_id, seq: Number(r.seq), gen: Number(r.gen), rows: Number(r.rows) }));
}

export async function vecReadAtomRowsPg(pg: TransactionSQL, atomIds: readonly Id[], gen: number): Promise<Map<Id, VecRowRecord[]>> {
  if (atomIds.length === 0) return new Map();
  const clean = [...new Set(atomIds)];
  const out = new Map<Id, VecRowRecord[]>();
  const rows = await pg<RawVecRow[]>`
    SELECT atom_id, chunk_no, gen, kind, path_key, start_u16, end_u16, heading_u16, vec, content_hash, input_hash
    FROM atom_vec
    WHERE gen = ${gen} AND atom_id = ANY(${pg.array(clean, "TEXT")})
    ORDER BY atom_id ASC, chunk_no ASC
  `;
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

/** SM9, SM12: deletes up to `limit` rows strictly older than `currentGen` using `atom_vec_ix_gen`. */
export async function vecDrainOldGenPg(
  pg: TransactionSQL,
  currentGen: number,
  limit = VEC_DRAIN_LIMIT,
): Promise<{ deleted: number; more: boolean }> {
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_DRAIN_LIMIT);
  const targets = await pg<{ atom_id: string; chunk_no: number }[]>`
    SELECT atom_id, chunk_no FROM atom_vec
    WHERE gen < ${currentGen}
    ORDER BY gen ASC, atom_id ASC, chunk_no ASC
    LIMIT ${cap + 1}
  `;
  const more = targets.length > cap;
  const batch = more ? targets.slice(0, cap) : targets;
  if (batch.length > 0) {
    const ids = batch.map(t => t.atom_id);
    const chunks = batch.map(t => t.chunk_no);
    await pg`
      DELETE FROM atom_vec v
      USING UNNEST(${pg.array(ids, "TEXT")}::text[], ${pg.array(chunks, "INT4")}::int[]) AS d(atom_id, chunk_no)
      WHERE v.atom_id = d.atom_id AND v.chunk_no = d.chunk_no
    `;
  }
  return { deleted: batch.length, more };
}

export async function vecPruneFloorPg(
  pg: TransactionSQL,
  maxSeq: number,
  limit = VEC_DRAIN_LIMIT,
): Promise<{ pruned: number; floor: number }> {
  const upper = Math.max(0, Math.floor(maxSeq));
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_DRAIN_LIMIT);
  const oldFloor = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.floor));
  const rows = await pg<{ atom_id: string; seq: string | number }[]>`
    SELECT atom_id, seq FROM vec_state WHERE rows = 0 AND seq <= ${upper} ORDER BY seq ASC LIMIT ${cap + 1}
  `;
  const hasMore = rows.length > cap;
  const batch = hasMore ? rows.slice(0, cap) : rows;
  if (batch.length > 0) {
    const ids = batch.map(r => r.atom_id);
    await pg`DELETE FROM vec_state WHERE atom_id = ANY(${pg.array(ids, "TEXT")}) AND rows = 0`;
  }
  const nextFloor = hasMore ? Math.max(oldFloor, Number(batch.at(-1)!.seq)) : Math.max(oldFloor, upper);
  if (nextFloor > oldFloor) await storeSet(pg, VEC_STORE_KEYS.floor, String(nextFloor));
  return { pruned: batch.length, floor: nextFloor };
}

/** Called OUTSIDE `STORE_WRITE_LOCK` using `FOR UPDATE SKIP LOCKED`. */
export async function vecClaimQueuePg(
  pg: TransactionSQL,
  options: { nowMs: number; quietMs?: number; leaseMs?: number; limit?: number },
): Promise<VecQueueItem[]> {
  const nowMs = Math.floor(options.nowMs);
  const quietMs = Math.max(0, Math.floor(options.quietMs ?? VEC_QUIET_MS));
  const leaseMs = Math.max(1, Math.floor(options.leaseMs ?? VEC_CLAIM_LEASE_MS));
  const cap = Math.min(Math.max(1, Math.floor(options.limit ?? 32)), VEC_DRAIN_LIMIT);
  const quietBefore = nowMs - quietMs;
  const retryAt = nowMs + leaseMs;
  const rows = await pg<{ atom_id: string; updated_at: string | number; token: string; attempts: number; retry_at: string | number }[]>`
    WITH due AS (
      SELECT atom_id
      FROM vec_queue
      WHERE updated_at <= ${quietBefore} AND retry_at <= ${nowMs}
      ORDER BY updated_at DESC, atom_id ASC
      LIMIT ${cap}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE vec_queue q
    SET retry_at = ${retryAt}, attempts = q.attempts + 1
    FROM due
    WHERE q.atom_id = due.atom_id
    RETURNING q.atom_id, q.updated_at, q.token, q.attempts, q.retry_at
  `;
  return rows.map(r => ({
    atomId: r.atom_id,
    updatedAt: Number(r.updated_at),
    token: r.token,
    attempts: Number(r.attempts),
    retryAt: Number(r.retry_at),
  }));
}

/** Called OUTSIDE `STORE_WRITE_LOCK`. */
export async function vecFailQueuePg(
  pg: TransactionSQL,
  atomId: Id,
  token: string,
  nextRetryAtMs: number,
): Promise<boolean> {
  const retry = Math.max(0, Math.floor(nextRetryAtMs));
  const res = await pg<{ atom_id: string }[]>`
    UPDATE vec_queue SET retry_at = ${retry} WHERE atom_id = ${atomId} AND token = ${token} RETURNING atom_id
  `;
  return res.length > 0;
}

/**
 * SM8b: bounded backfill that ONLY fills `vec_queue` inside one transaction and advances
 * `store['vec_fill_after']` atomically. Uses each atom's own `updated_at` with `ON CONFLICT DO NOTHING`
 * so fresh saves keep priority and are never overwritten. Deletes `vec_fill_after` when finished
 * (`null` = finished, `""` = start from beginning).
 */
export async function vecAdvanceBackfillPg(
  host: PgVecHost,
  pg: TransactionSQL,
  limit = VEC_BACKFILL_BATCH,
): Promise<VecBackfillResult> {
  const model = parseVecModelState(await storeGet(pg, VEC_STORE_KEYS.model));
  if (model === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };
  const cursor = await storeGet(pg, VEC_STORE_KEYS.fillAfter);
  if (cursor === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };

  const currentGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_BACKFILL_BATCH);
  const rows = await pg<{ id: string; path: string; type: string; urn: string | null; updated_at: string }[]>`
    SELECT id, path, type, urn, updated_at FROM atom WHERE id > ${cursor} ORDER BY id ASC LIMIT ${cap}
  `;

  const eligibleIds: string[] = [];
  const eligibleAts: number[] = [];
  const eligibleTokens: string[] = [];
  for (const r of rows) {
    if (!(await host.indexed(pg, r.path, r.urn)) || (await host.searchPathsOf(pg, r.type)).length === 0) continue;
    const ms = Date.parse(r.updated_at);
    eligibleIds.push(r.id);
    eligibleAts.push(Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0);
    eligibleTokens.push(host.newId());
  }

  let enqueued = 0;
  if (eligibleIds.length > 0) {
    const inserted = await pg<{ atom_id: string }[]>`
      INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at)
      SELECT u.id, u.at, u.tok, 0, 0
      FROM UNNEST(
        ${pg.array(eligibleIds, "TEXT")}::text[],
        ${pg.array(eligibleAts, "INT8")}::bigint[],
        ${pg.array(eligibleTokens, "TEXT")}::text[]
      ) AS u(id, at, tok)
      WHERE NOT EXISTS (SELECT 1 FROM atom_vec v WHERE v.atom_id = u.id AND v.gen = ${currentGen})
      ON CONFLICT (atom_id) DO NOTHING
      RETURNING atom_id
    `;
    enqueued = inserted.length;
  }

  if (rows.length < cap) {
    await storeDel(pg, VEC_STORE_KEYS.fillAfter);
    return { enqueued, scanned: rows.length, done: true, cursor: null };
  }
  const nextCursor = rows.at(-1)!.id;
  await storeSet(pg, VEC_STORE_KEYS.fillAfter, nextCursor);
  return { enqueued, scanned: rows.length, done: false, cursor: nextCursor };
}

/** Batched single-statement enqueue (caller only invokes when `ws.vecModelActive === true`). */
export async function vecEnqueueManyPg(pg: TransactionSQL, atomIds: readonly Id[], newId: () => Id): Promise<void> {
  if (atomIds.length === 0) return;
  const unique = [...new Set(atomIds)];
  const nowMs = Date.now();
  for (let i = 0; i < unique.length; i += 2_000) {
    const slice = unique.slice(i, i + 2_000);
    const tokens = slice.map(() => newId());
    await pg`
      INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at)
      SELECT u.id, ${nowMs}, u.tok, 0, 0
      FROM UNNEST(${pg.array(slice, "TEXT")}::text[], ${pg.array(tokens, "TEXT")}::text[]) AS u(id, tok)
      ON CONFLICT (atom_id) DO UPDATE SET
        updated_at = EXCLUDED.updated_at,
        token = EXCLUDED.token,
        attempts = 0,
        retry_at = 0
    `;
  }
}

/** SM7, SM10: removes `vec_queue` + `atom_vec` for deleted atom IDs and bumps `vec_state` (`rows = 0`) in one CTE per batch. */
export async function vecDropSubtreeByIdsPg(pg: TransactionSQL, atomIds: readonly Id[], gen: number): Promise<void> {
  if (atomIds.length === 0) return;
  for (let i = 0; i < atomIds.length; i += 10_000) {
    const ids = atomIds.slice(i, i + 10_000);
    const arr = pg.array([...ids], "TEXT");
    await pg`
      WITH
        base AS (
          SELECT GREATEST(
            COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
            COALESCE((SELECT max(seq) FROM vec_state), 0)
          ) AS seq
        ),
        del_q AS (
          DELETE FROM vec_queue WHERE atom_id = ANY(${arr})
        ),
        del_v AS (
          DELETE FROM atom_vec WHERE atom_id = ANY(${arr}) RETURNING atom_id
        ),
        affected AS (
          SELECT id, row_number() OVER (ORDER BY id) AS rn
          FROM (
            SELECT atom_id AS id FROM del_v
            UNION
            SELECT atom_id AS id FROM vec_state WHERE atom_id = ANY(${arr}) AND rows > 0
          ) s
        ),
        up AS (
          INSERT INTO vec_state (atom_id, seq, gen, rows)
          SELECT affected.id, base.seq + affected.rn, ${gen}, 0
          FROM affected, base
          ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = 0
          RETURNING seq
        )
      INSERT INTO store (name, value)
      SELECT ${VEC_STORE_KEYS.seq}, max(seq)::text FROM up HAVING count(*) > 0
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
  }
}

/** SM7, SM10: kept-out transition cleanup keyed on `atom.path` range. */
export async function vecDropSubtreeByPathPg(
  pg: TransactionSQL,
  rootPath: string,
  lower: string,
  upper: string,
  gen: number,
): Promise<void> {
  const rows = await pg<{ id: string }[]>`
    SELECT id FROM atom WHERE path = ${rootPath} OR (path > ${lower} AND path < ${upper})
  `;
  if (rows.length > 0) await vecDropSubtreeByIdsPg(pg, rows.map(r => r.id), gen);
}

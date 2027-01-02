// SM6, SM7, SM8b, SM9, SM10, SM12 (Format 19): PostgreSQL vector storage operations,
// extracted out of `src/kernel/postgres.ts` (matching `src/kernel/search/`).

import type { TransactionSQL } from "bun";
import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { isAtOrUnder } from "../rules";
import type { SearchPath } from "../text";
import {
  bytesToHex,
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
  VEC_PG_SLICE_LIMIT,
  VEC_QUIET_MS,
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

export interface PgVecPreload {
  readonly vecDim: number | null;
  readonly vecGen: number | null;
}

export interface PgUnindexedPaths {
  readonly listed: ReadonlySet<string>;
  readonly paths: readonly string[];
}

export interface PgVecHost {
  readonly loadUnindexedPaths: (pg: TransactionSQL) => Promise<PgUnindexedPaths>;
  readonly searchPathsOf: (pg: TransactionSQL, typeName: string) => Promise<readonly SearchPath[]>;
  readonly newId: () => Id;
}

export function isIndexedFromPaths(unindexed: PgUnindexedPaths, path: string, urn: string | null): boolean {
  if (urn !== null && unindexed.listed.has(urn)) return false;
  for (const root of unindexed.paths) {
    if (path === root || path.startsWith(root + "/")) return false;
  }
  return true;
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

async function readDiffRowsForId(pg: TransactionSQL, atomId: Id): Promise<VecDiffRow[]> {
  type DiffRaw = {
    chunk_no: number;
    gen: number;
    kind: "passage" | "question";
    path_key: string;
    content_hash: Uint8Array;
    input_hash: Uint8Array;
  };
  const rows = await pg<DiffRaw[]>`
    SELECT chunk_no, gen, kind, path_key, content_hash, input_hash
    FROM atom_vec WHERE atom_id = ${atomId} ORDER BY chunk_no ASC
  `;
  return rows.map(r => ({
    chunkNo: Number(r.chunk_no),
    gen: Number(r.gen),
    kind: r.kind,
    pathKey: r.path_key,
    contentHash: toUint8Copy(r.content_hash),
    inputHash: toUint8Copy(r.input_hash),
  }));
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

export async function vecMeaningConfigPg(pg: TransactionSQL): Promise<VecMeaningConfig> {
  const rows = await pg<{ name: string; value: string }[]>`
    SELECT name, value FROM store WHERE name IN (${VEC_STORE_KEYS.endpoint}, ${VEC_STORE_KEYS.audit})
  `;
  const map = new Map(rows.map(r => [r.name, r.value]));
  return {
    endpoint: map.get(VEC_STORE_KEYS.endpoint) ?? null,
    audit: parseVecAudit(map.get(VEC_STORE_KEYS.audit) ?? null),
  };
}

export async function vecSetModelPg(
  pg: TransactionSQL,
  model: VecModelState | null,
  options?: VecSetModelOptions,
): Promise<{ gen: number; seq: number }> {
  const prevGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  if (options?.expectedGen !== undefined && prevGen !== options.expectedGen) {
    throw new AtomError("meaning.busy", "vec_gen changed during commit");
  }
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
  if (options?.endpoint !== undefined) {
    if (options.endpoint === null) await storeDel(pg, VEC_STORE_KEYS.endpoint);
    else await storeSet(pg, VEC_STORE_KEYS.endpoint, options.endpoint);
  }
  if (options?.auditEntry) {
    const prev = parseVecAudit(await storeGet(pg, VEC_STORE_KEYS.audit));
    const next = [...prev, options.auditEntry].slice(-VEC_AUDIT_MAX);
    await storeSet(pg, VEC_STORE_KEYS.audit, JSON.stringify(next));
  }
  return { gen: nextGen, seq };
}

/**
 * SM13/SM15: single-winner CAS patch adding `door_mid`/`door_spread` to a calibrated (or `null`/`null`
 * to an uncalibrated) legacy beta.14 `store['vec_model']` (where `door_mid === undefined`) WITHOUT changing `vec_gen`, and starting
 * a same-`gen` recheck backfill (`recheck:` cursor) so `input_hash` reuse drops legacy `fields`
 * rows and refreshes changed body rows.
 */
export async function vecPatchDoorCalibrationPg(
  pg: TransactionSQL,
  expectedGen: number,
  doorMid: number | null,
  doorSpread: number | null,
): Promise<boolean> {
  const currentGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  const model = parseVecModelState(await storeGet(pg, VEC_STORE_KEYS.model));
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
  await storeSet(pg, VEC_STORE_KEYS.model, serialized);
  await storeSet(pg, VEC_STORE_KEYS.fillAfter, VEC_FILL_RECHECK_PREFIX);
  return true;
}

/**
 * SM6 (Format 19): compact <= 6 RTT write under `STORE_WRITE_LOCK`.
 * Uses preloaded `(vecDim, vecGen)` (0 RTTs for off/gen/dim checks), one combined probe SELECT
 * (queue token + atom place + `vec_state`, NO `doc`), lean diff read (NO `vec` blob), optional
 * delete-before-insert, and one combined multi-CTE commit (`atom_vec` insert + `vec_seq` bump +
 * `vec_state` upsert + `vec_queue` delete).
 */
export async function vecWriteAtomPg(
  host: PgVecHost,
  pg: TransactionSQL,
  preload: PgVecPreload,
  input: VecWriteAtomInput,
  atomId: Id,
): Promise<VecWriteAtomResult> {
  if (preload.vecDim === null) return { ok: false, reason: "off" };
  const currentGen = preload.vecGen ?? 0;
  if (currentGen !== input.gen) return { ok: false, reason: "gen_mismatch" };

  const expectedBytes = preload.vecDim + 4;
  for (const row of input.rows) {
    if (row.vec.byteLength !== expectedBytes) {
      return { ok: false, reason: "dim_mismatch" };
    }
  }

  // RTT 1: queue token + atom place/type/urn (no `doc`) + current `vec_state` in one query.
  const [probe] = await pg<{
    q_token: string | null;
    a_id: string | null;
    a_path: string | null;
    a_type: string | null;
    a_urn: string | null;
    s_gen: number | null;
    s_rows: number | null;
  }[]>`
    SELECT
      (SELECT token FROM vec_queue WHERE atom_id = ${atomId}) AS q_token,
      a.id AS a_id,
      a.path AS a_path,
      a.type AS a_type,
      a.urn AS a_urn,
      s.gen AS s_gen,
      s.rows AS s_rows
    FROM (SELECT ${atomId}::text AS id) k
    LEFT JOIN atom a ON a.id = k.id
    LEFT JOIN vec_state s ON s.atom_id = k.id
  `;
  if (!probe || probe.q_token !== input.token) {
    return { ok: false, reason: "stale_token" };
  }

  let eligible = probe.a_id !== null && probe.a_path !== null && probe.a_type !== null;
  if (eligible) {
    const unindexed = await host.loadUnindexedPaths(pg);
    eligible = isIndexedFromPaths(unindexed, probe.a_path!, probe.a_urn);
  }
  if (eligible && input.rows.length > 0) {
    eligible = (await host.searchPathsOf(pg, probe.a_type!)).length > 0;
  }
  if (!eligible) {
    // One combined CTE cleans up stale `atom_vec`, bumps `vec_state(rows=0, seq)`, and deletes `vec_queue`.
    await pg`
      WITH
        del_v AS (DELETE FROM atom_vec WHERE atom_id = ${atomId} RETURNING 1),
        had_live AS (SELECT 1 FROM vec_state WHERE atom_id = ${atomId} AND rows > 0),
        needs_bump AS (SELECT 1 WHERE EXISTS (SELECT 1 FROM del_v) OR EXISTS (SELECT 1 FROM had_live)),
        cur AS (
          SELECT GREATEST(
            COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
            COALESCE((SELECT max(seq) FROM vec_state), 0)
          ) + 1 AS next_seq
          FROM needs_bump
        ),
        bump AS (
          INSERT INTO store (name, value)
          SELECT ${VEC_STORE_KEYS.seq}, next_seq::text FROM cur
          ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
        ),
        st AS (
          INSERT INTO vec_state (atom_id, seq, gen, rows)
          SELECT ${atomId}, next_seq, ${currentGen}, 0 FROM cur
          ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = 0
        )
      DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}
    `;
    return { ok: false, reason: "ineligible" };
  }

  validateVecRowBatch(input.rows);
  // RTT 2: read existing rows without `vec` blob or offsets.
  const existing = await readDiffRowsForId(pg, atomId);
  const { toDelete, toInsert } = diffVecAtomRows(existing, input.rows, input.gen);
  const stateMatches = probe.s_gen !== null && probe.s_rows !== null && Number(probe.s_gen) === input.gen && Number(probe.s_rows) === input.rows.length;

  if (toDelete.length === 0 && toInsert.length === 0 && stateMatches) {
    await pg`DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}`;
    return { ok: true, seq: null, written: 0, deleted: 0, rows: input.rows.length };
  }

  // Delete before insert so shifted `chunk_no` or bumped `gen` never collides on PK or `(atom_id, kind, input_hash)`.
  if (toDelete.length > 0) {
    const delChunks = toDelete.map(r => r.chunkNo);
    await pg`DELETE FROM atom_vec WHERE atom_id = ${atomId} AND chunk_no = ANY(${pg.array(delChunks, "INT4")})`;
  }

  // Final single RTT: multi-row insert (if any) + `vec_seq` bump + `vec_state` upsert + `vec_queue` delete.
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
  const [seqRow] =
    toInsert.length > 0
      ? await pg<{ next_seq: string | number }[]>`
          WITH
            ins AS (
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
            ),
            cur AS (
              SELECT GREATEST(
                COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
                COALESCE((SELECT max(seq) FROM vec_state), 0)
              ) + 1 AS next_seq
            ),
            bump AS (
              INSERT INTO store (name, value)
              SELECT ${VEC_STORE_KEYS.seq}, next_seq::text FROM cur
              ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
            ),
            st AS (
              INSERT INTO vec_state (atom_id, seq, gen, rows)
              SELECT ${atomId}, next_seq, ${input.gen}, ${input.rows.length} FROM cur
              ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = EXCLUDED.rows
            ),
            dq AS (
              DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}
            )
          SELECT next_seq FROM cur
        `
      : await pg<{ next_seq: string | number }[]>`
          WITH
            cur AS (
              SELECT GREATEST(
                COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
                COALESCE((SELECT max(seq) FROM vec_state), 0)
              ) + 1 AS next_seq
            ),
            bump AS (
              INSERT INTO store (name, value)
              SELECT ${VEC_STORE_KEYS.seq}, next_seq::text FROM cur
              ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
            ),
            st AS (
              INSERT INTO vec_state (atom_id, seq, gen, rows)
              SELECT ${atomId}, next_seq, ${input.gen}, ${input.rows.length} FROM cur
              ON CONFLICT (atom_id) DO UPDATE SET seq = EXCLUDED.seq, gen = EXCLUDED.gen, rows = EXCLUDED.rows
            ),
            dq AS (
              DELETE FROM vec_queue WHERE atom_id = ${atomId} AND token = ${input.token}
            )
          SELECT next_seq FROM cur
        `;

  return {
    ok: true,
    seq: Number(seqRow!.next_seq),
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

export async function vecReadEligiblePg(
  host: PgVecHost,
  pg: TransactionSQL,
  atomIds: readonly Id[],
): Promise<VecEligibleResult> {
  const metaRows = await pg<{ name: string; value: string }[]>`
    SELECT name, value FROM store WHERE name IN (${VEC_STORE_KEYS.gen}, ${VEC_STORE_KEYS.model})
  `;
  let gen = 0;
  let modelRaw: string | null = null;
  for (const m of metaRows) {
    if (m.name === VEC_STORE_KEYS.gen) gen = parseVecCounter(m.value);
    else if (m.name === VEC_STORE_KEYS.model) modelRaw = m.value;
  }
  const enabled = parseVecModelState(modelRaw) !== null;
  const out = new Map<Id, VecEligibleAtom>();
  if (!enabled || atomIds.length === 0) return { gen, enabled, atoms: out };
  const clean = [...new Set(atomIds)];
  const [unindexed, rbacRows, rows] = await Promise.all([
    host.loadUnindexedPaths(pg),
    pg<{ path: string }[]>`SELECT path FROM atom WHERE urn = 'rbac' LIMIT 1`,
    pg<{ id: string; name: string; path: string; type: string; urn: string | null; doc: unknown }[]>`
      SELECT id, name, path, type, urn, doc
      FROM atom
      WHERE id = ANY(${pg.array(clean, "TEXT")})
    `,
  ]);
  const rbacPath = rbacRows[0]?.path ?? null;
  const pathsByType = new Map<string, readonly SearchPath[]>();
  for (const r of rows) {
    if (!isIndexedFromPaths(unindexed, r.path, r.urn)) continue;
    if (r.urn === "rbac" || (rbacPath !== null && isAtOrUnder(r.path, rbacPath))) continue;
    let paths = pathsByType.get(r.type);
    if (paths === undefined) {
      paths = await host.searchPathsOf(pg, r.type);
      pathsByType.set(r.type, paths);
    }
    if (paths.length === 0) continue;
    let parsed: unknown = r.doc;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        continue;
      }
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    out.set(r.id, { id: r.id, name: r.name, type: r.type, urn: r.urn, doc: parsed as JsonObject, paths });
  }
  return { gen, enabled, atoms: out };
}

export async function vecNextWakeAtPg(
  pg: TransactionSQL,
  nowMs: number,
  quietMs = VEC_QUIET_MS,
  parkThresholdMs = VEC_PARK_THRESHOLD_MS,
): Promise<number | null> {
  const now = Math.floor(nowMs);
  const quiet = Math.max(0, Math.floor(quietMs));
  const parkCutoff = now + Math.max(0, Math.floor(parkThresholdMs));
  const [row] = await pg<{ next_at: string | number | null }[]>`
    SELECT min(GREATEST(updated_at + ${quiet}, retry_at)) AS next_at
    FROM vec_queue
    WHERE retry_at <= ${parkCutoff}
  `;
  return row?.next_at === null || row?.next_at === undefined ? null : Number(row.next_at);
}

export async function vecQueueCountsPg(
  pg: TransactionSQL,
  nowMs: number,
  parkThresholdMs = VEC_PARK_THRESHOLD_MS,
): Promise<VecQueueCounts> {
  const parkCutoff = Math.floor(nowMs) + Math.max(0, Math.floor(parkThresholdMs));
  const currentGen = parseVecCounter(await storeGet(pg, VEC_STORE_KEYS.gen));
  const [row] = await pg<{ pending: string | number; parked: string | number; unindexed: string | number }[]>`
    SELECT
      COALESCE(sum(CASE WHEN q.retry_at <= ${parkCutoff} THEN 1 ELSE 0 END), 0) AS pending,
      COALESCE(sum(CASE WHEN q.retry_at > ${parkCutoff} THEN 1 ELSE 0 END), 0) AS parked,
      COALESCE(sum(CASE WHEN q.retry_at <= ${parkCutoff} AND s.atom_id IS NULL THEN 1 ELSE 0 END), 0) AS unindexed
    FROM vec_queue q
    LEFT JOIN vec_state s ON s.atom_id = q.atom_id AND s.gen = ${currentGen} AND s.rows > 0
  `;
  return {
    pending: Number(row?.pending ?? 0),
    parked: Number(row?.parked ?? 0),
    unindexed: Number(row?.unindexed ?? 0),
  };
}

/** Exact allocated bytes for Format 19 vector tables and indexes from PostgreSQL. */
export async function vecDiskBytesPg(pg: TransactionSQL): Promise<number> {
  const [row] = await pg<{ bytes: string | number }[]>`
    SELECT (
      COALESCE(pg_total_relation_size('atom_vec'), 0) +
      COALESCE(pg_total_relation_size('vec_state'), 0) +
      COALESCE(pg_total_relation_size('vec_queue'), 0)
    )::text AS bytes
  `;
  return Number(row?.bytes ?? 0);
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

/** Clamps `maxSeq` to the live `vec_seq` so `vec_floor` can never advance past it and cause reload loops. */
export async function vecPruneFloorPg(
  pg: TransactionSQL,
  maxSeq: number,
  limit = VEC_DRAIN_LIMIT,
): Promise<{ pruned: number; floor: number }> {
  const [liveRow] = await pg<{ live_seq: string | number }[]>`
    SELECT GREATEST(
      COALESCE((SELECT value::bigint FROM store WHERE name = ${VEC_STORE_KEYS.seq}), 0),
      COALESCE((SELECT max(seq) FROM vec_state), 0)
    ) AS live_seq
  `;
  const liveSeq = Number(liveRow?.live_seq ?? 0);
  const upper = Math.min(Math.max(0, Math.floor(maxSeq)), liveSeq);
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
 * `store['vec_fill_after']` atomically. Resolves kept-out folder paths ONCE and `searchPathsOf`
 * ONCE per distinct type so 500 notes of 1 type stay well under ~12 SQL statements.
 */
export async function vecAdvanceBackfillPg(
  host: PgVecHost,
  pg: TransactionSQL,
  preload: PgVecPreload,
  limit = VEC_BACKFILL_BATCH,
): Promise<VecBackfillResult> {
  if (preload.vecDim === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };
  const rawCursor = await storeGet(pg, VEC_STORE_KEYS.fillAfter);
  if (rawCursor === null) return { enqueued: 0, scanned: 0, done: true, cursor: null };
  const recheck = rawCursor.startsWith(VEC_FILL_RECHECK_PREFIX);
  const cursor = recheck ? rawCursor.slice(VEC_FILL_RECHECK_PREFIX.length) : rawCursor;

  const currentGen = preload.vecGen ?? 0;
  const cap = Math.min(Math.max(1, Math.floor(limit)), VEC_BACKFILL_BATCH);
  const rows = await pg<{ id: string; path: string; type: string; urn: string | null; updated_at: string }[]>`
    SELECT id, path, type, urn, updated_at FROM atom WHERE id > ${cursor} ORDER BY id ASC LIMIT ${cap}
  `;

  const unindexed = rows.length > 0 ? await host.loadUnindexedPaths(pg) : null;
  const searchableByType = new Map<string, boolean>();
  const eligibleIds: string[] = [];
  const eligibleAts: number[] = [];
  const eligibleTokens: string[] = [];
  for (const r of rows) {
    if (!isIndexedFromPaths(unindexed!, r.path, r.urn)) continue;
    let searchable = searchableByType.get(r.type);
    if (searchable === undefined) {
      searchable = (await host.searchPathsOf(pg, r.type)).length > 0;
      searchableByType.set(r.type, searchable);
    }
    if (!searchable) continue;
    const ms = Date.parse(r.updated_at);
    eligibleIds.push(r.id);
    eligibleAts.push(Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0);
    eligibleTokens.push(host.newId());
  }

  let enqueued = 0;
  if (eligibleIds.length > 0) {
    const inserted = recheck
      ? await pg<{ atom_id: string }[]>`
          INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at)
          SELECT u.id, u.at, u.tok, 0, 0
          FROM UNNEST(
            ${pg.array(eligibleIds, "TEXT")}::text[],
            ${pg.array(eligibleAts, "INT8")}::bigint[],
            ${pg.array(eligibleTokens, "TEXT")}::text[]
          ) AS u(id, at, tok)
          ON CONFLICT (atom_id) DO NOTHING
          RETURNING atom_id
        `
      : await pg<{ atom_id: string }[]>`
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
  const nextCursor = (recheck ? VEC_FILL_RECHECK_PREFIX : "") + rows.at(-1)!.id;
  await storeSet(pg, VEC_STORE_KEYS.fillAfter, nextCursor);
  return { enqueued, scanned: rows.length, done: false, cursor: nextCursor };
}

/**
 * Batched single-statement enqueue (caller only invokes when `ws.vecDim !== null`).
 * Re-checks live existence, `indexed(path, urn)`, and searchable paths at commit so a same-tx
 * create/update followed by delete/kept-out move (or non-searchable custom type create) never
 * leaks an atom ID into `vec_queue`.
 */
export async function vecEnqueueManyPg(host: PgVecHost, pg: TransactionSQL, atomIds: readonly Id[]): Promise<void> {
  if (atomIds.length === 0) return;
  const unique = [...new Set(atomIds)];
  const unindexed = await host.loadUnindexedPaths(pg);
  const rows = await pg<{ id: string; path: string; type: string; urn: string | null; has_vec: boolean }[]>`
    SELECT a.id, a.path, a.type, a.urn,
      (
        EXISTS (SELECT 1 FROM atom_vec v WHERE v.atom_id = a.id)
        OR EXISTS (SELECT 1 FROM vec_state s WHERE s.atom_id = a.id AND s.rows > 0)
      ) AS has_vec
    FROM atom a
    WHERE a.id = ANY(${pg.array(unique, "TEXT")})
  `;
  const searchableByType = new Map<string, boolean>();
  const eligible: Id[] = [];
  for (const r of rows) {
    if (!isIndexedFromPaths(unindexed, r.path, r.urn)) continue;
    let searchable = searchableByType.get(r.type);
    if (searchable === undefined) {
      searchable = (await host.searchPathsOf(pg, r.type)).length > 0;
      searchableByType.set(r.type, searchable);
    }
    if (!searchable && !r.has_vec) continue;
    eligible.push(r.id);
  }
  if (eligible.length === 0) return;
  const nowMs = Date.now();
  for (let i = 0; i < eligible.length; i += 2_000) {
    const slice = eligible.slice(i, i + 2_000);
    const tokens = slice.map(() => host.newId());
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

/**
 * Type-sweep enqueue helper: always issues a NEW `token` (invalidating any in-flight write cut with
 * old paths) while keeping `updated_at = GREATEST(existing, atom's own)` so swept atoms stay behind fresh saves.
 */
export async function vecEnqueueSweptPg(pg: TransactionSQL, items: readonly VecSweepItem[], newId: () => Id): Promise<void> {
  if (items.length === 0) return;
  for (let i = 0; i < items.length; i += 2_000) {
    const slice = items.slice(i, i + 2_000);
    const ids = slice.map(item => item.id);
    const ats = slice.map(item => item.updatedAt);
    const tokens = slice.map(() => newId());
    await pg`
      INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at)
      SELECT u.id, u.at, u.tok, 0, 0
      FROM UNNEST(
        ${pg.array(ids, "TEXT")}::text[],
        ${pg.array(ats, "INT8")}::bigint[],
        ${pg.array(tokens, "TEXT")}::text[]
      ) AS u(id, at, tok)
      ON CONFLICT (atom_id) DO UPDATE SET
        updated_at = GREATEST(vec_queue.updated_at, EXCLUDED.updated_at),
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

/** SM10: reads current `vec_state` rows for specific atoms so `query` verifies `st.seq <= hit.seq` (drop stale slots where `vec_state` moved past `hit.seq`). */
export async function vecStateByAtomIdsPg(
  pg: TransactionSQL,
  atomIds: readonly Id[],
): Promise<Map<Id, { seq: number; gen: number; rows: number }>> {
  const out = new Map<Id, { seq: number; gen: number; rows: number }>();
  if (atomIds.length === 0) return out;
  const rows = await pg<{ atom_id: string; seq: number; gen: number; rows: number }[]>`
    SELECT atom_id, seq, gen, rows FROM vec_state WHERE atom_id = ANY(${pg.array([...atomIds], "TEXT")})
  `;
  for (const r of rows) {
    out.set(r.atom_id, { seq: Number(r.seq), gen: Number(r.gen), rows: Number(r.rows) });
  }
  return out;
}

/**
 * SM8a: bounded caller-scoped `vec_queue` ID lookup so 64 hidden dirty rows can never mask a
 * caller's own dirty row when reporting `meaning: "catching_up"`.
 */
export async function vecQueueIdsInPathsPg(
  pg: TransactionSQL,
  spans: readonly [string, string][] | null,
  outRange: readonly [string, string] | null,
  limit: number,
): Promise<Id[]> {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  const outLo = outRange?.[0] ?? "";
  const outHi = outRange?.[1] ?? "";
  if (spans !== null && spans.length === 0) return [];
  if (spans === null) {
    const rows = await pg<{ atom_id: string }[]>`
      SELECT q.atom_id FROM vec_queue q JOIN atom a ON a.id = q.atom_id
      WHERE NOT (a.path >= ${outLo} AND a.path < ${outHi})
      ORDER BY q.updated_at DESC, q.atom_id ASC LIMIT ${cap}
    `;
    return rows.map(r => r.atom_id);
  }
  const loArr = spans.map(s => s[0]);
  const hiArr = spans.map(s => s[1]);
  const rows = await pg<{ atom_id: string }[]>`
    SELECT q.atom_id FROM vec_queue q JOIN atom a ON a.id = q.atom_id
    WHERE EXISTS (SELECT 1 FROM UNNEST(${pg.array(loArr, "TEXT")}::text[], ${pg.array(hiArr, "TEXT")}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)
      AND NOT (a.path >= ${outLo} AND a.path < ${outHi})
    ORDER BY q.updated_at DESC, q.atom_id ASC LIMIT ${cap}
  `;
  return rows.map(r => r.atom_id);
}

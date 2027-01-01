// GR9, GR10, SM16: PostgreSQL edge helpers kept in a standalone module (avoiding growth in `postgres.ts`).

import type { TransactionSQL } from "bun";
import type { Id } from "../../contract/model";
import {
  dedupeUniqueAnchorInsertRows,
  isUniqueAnchorEdgeKind,
  type EdgeKind,
  type SupersedesIncomingBatch,
} from "./edges";

/**
 * GR10/SM16: reads deduplicated incoming `'supersedes'` candidates round-robin across `targetIds`
 * over `atom_edge_ix_to` (`GROUP BY to_id, from_id`), returning any target whose rows hit
 * `capPerTarget` or the `capTotal` cutoff in `truncatedTargets` so callers continue paging cleanly.
 */
export async function supersedesIncomingBatchPg(
  pg: TransactionSQL,
  targetIds: readonly Id[],
  capPerTarget = 64,
  capTotal = 2_000,
): Promise<SupersedesIncomingBatch> {
  const byTarget = new Map<Id, Id[]>();
  const truncatedTargets = new Set<Id>();
  if (
    targetIds.length === 0 ||
    !Number.isFinite(capPerTarget) ||
    !Number.isFinite(capTotal) ||
    capPerTarget <= 0 ||
    capTotal <= 0
  ) {
    return { byTarget, truncatedTargets };
  }
  const unique = [...new Set(targetIds)];
  const arr = pg.array(unique, "TEXT");
  const safePerTarget = Math.floor(capPerTarget);
  const safeTotal = Math.floor(capTotal);

  const rows = await pg<{ to_id: Id; from_id: Id; rn: number }[]>`
    SELECT to_id, from_id, rn::int AS rn FROM (
      SELECT to_id, from_id,
             row_number() OVER (PARTITION BY to_id ORDER BY from_id COLLATE "C" ASC) AS rn
      FROM (
        SELECT to_id, from_id
        FROM atom_edge
        WHERE kind = 'supersedes' AND to_id = ANY(${arr})
        GROUP BY to_id, from_id
      ) dedup
    ) ranked
    WHERE rn <= ${safePerTarget + 1}
    ORDER BY rn ASC, to_id COLLATE "C" ASC, from_id COLLATE "C" ASC
    LIMIT ${safeTotal + 1}
  `;

  const hitGlobal = rows.length > safeTotal;
  const slice = hitGlobal ? rows.slice(0, safeTotal) : rows;
  const cutoffRn = hitGlobal ? rows[safeTotal]!.rn : Infinity;

  for (const r of slice) {
    if (r.rn > safePerTarget) {
      truncatedTargets.add(r.to_id);
      continue;
    }
    let list = byTarget.get(r.to_id);
    if (list === undefined) {
      list = [];
      byTarget.set(r.to_id, list);
    }
    list.push(r.from_id);
    if (hitGlobal && r.rn >= cutoffRn - 1) {
      truncatedTargets.add(r.to_id);
    }
  }
  if (hitGlobal && rows[safeTotal]!.rn <= safePerTarget) {
    truncatedTargets.add(rows[safeTotal]!.to_id);
  }
  if (hitGlobal && cutoffRn === 1) {
    for (const id of unique) {
      if (!byTarget.has(id)) truncatedTargets.add(id);
    }
  }
  return { byTarget, truncatedTargets };
}

/**
 * GR10/SM16: exact outgoing `'supersedes'` pairs restricted strictly to `(fromIds x toIds)` with no
 * arbitrary `LIMIT`, used to detect mutual 2-cycles (`A <-> B`) deterministically.
 */
export async function supersedesOutgoingPairsPg(
  pg: TransactionSQL,
  fromIds: readonly Id[],
  toIds: readonly Id[],
): Promise<Set<string>> {
  const pairs = new Set<string>();
  if (fromIds.length === 0 || toIds.length === 0) return pairs;
  const rows = await pg<{ from_id: Id; to_id: Id }[]>`
    SELECT DISTINCT from_id, to_id
    FROM atom_edge
    WHERE kind = 'supersedes'
      AND from_id = ANY(${pg.array([...new Set(fromIds)], "TEXT")})
      AND to_id = ANY(${pg.array([...new Set(toIds)], "TEXT")})
    ORDER BY from_id COLLATE "C" ASC, to_id COLLATE "C" ASC
  `;
  for (const r of rows) pairs.add(`${r.from_id}\0${r.to_id}`);
  return pairs;
}

/** Keeps the last row per unique-anchor `(from_id, kind, anchor_key)` before PG `UNNEST` insert. */
export function prepareEdgeInsertsForAtomPg<T extends { kind: EdgeKind; anchor_key: string }>(
  fromId: Id,
  edges: readonly T[],
): T[] {
  if (edges.length <= 1) return [...edges];
  const tagged = edges.map(e => ({ ...e, from_id: fromId }));
  return dedupeUniqueAnchorInsertRows(tagged).map(({ from_id: _drop, ...rest }) => rest as unknown as T);
}

/** Keeps the last row per unique-anchor `(from_id, kind, anchor_key)` before bulk PG `UNNEST` insert. */
export function prepareEdgeInsertsBulkPg<T extends { from_id: Id; kind: EdgeKind; anchor_key: string }>(
  edges: readonly T[],
): T[] {
  return dedupeUniqueAnchorInsertRows(edges);
}

/** Drops existing rows colliding on `(from_id, kind, anchor_key)` for unique-anchor kinds before insert. */
export async function dropUniqueAnchorEdgesForAtomPg(
  pg: TransactionSQL,
  fromId: Id,
  edges: readonly { kind: EdgeKind; anchor_key: string }[],
): Promise<void> {
  const uniqueRows = edges.filter(x => isUniqueAnchorEdgeKind(x.kind));
  if (uniqueRows.length === 0) return;
  await pg`
    DELETE FROM atom_edge e
    USING UNNEST(
      ${pg.array(uniqueRows.map(x => x.kind), "TEXT")}::text[],
      ${pg.array(uniqueRows.map(x => x.anchor_key), "TEXT")}::text[]
    ) AS d(kind, anchor_key)
    WHERE e.from_id = ${fromId}
      AND e.kind = (d.kind COLLATE "C")
      AND e.anchor_key = (d.anchor_key COLLATE "C")
  `;
}

/** Bulk variant of `dropUniqueAnchorEdgesForAtomPg` across multiple source atoms. */
export async function dropUniqueAnchorEdgesBulkPg(
  pg: TransactionSQL,
  edges: readonly { from_id: Id; kind: EdgeKind; anchor_key: string }[],
): Promise<void> {
  const uniqueRows = edges.filter(x => isUniqueAnchorEdgeKind(x.kind));
  if (uniqueRows.length === 0) return;
  await pg`
    DELETE FROM atom_edge e
    USING UNNEST(
      ${pg.array(uniqueRows.map(x => x.from_id), "TEXT")}::text[],
      ${pg.array(uniqueRows.map(x => x.kind), "TEXT")}::text[],
      ${pg.array(uniqueRows.map(x => x.anchor_key), "TEXT")}::text[]
    ) AS d(from_id, kind, anchor_key)
    WHERE e.from_id = (d.from_id COLLATE "C")
      AND e.kind = (d.kind COLLATE "C")
      AND e.anchor_key = (d.anchor_key COLLATE "C")
  `;
}

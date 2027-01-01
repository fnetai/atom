// GR9, GR10, SM16: PostgreSQL edge helpers kept in a standalone module (avoiding growth in `postgres.ts`).

import type { TransactionSQL } from "bun";
import type { Id } from "../../contract/model";
import { isUniqueAnchorEdgeKind, type EdgeKind, type SupersedesGraph } from "./edges";

/**
 * GR10/SM16: reads bounded incoming `'supersedes'` edges (via `atom_edge_ix_to`, capped per target
 * and total) and outgoing `'supersedes'` edges (for mutual 2-cycle detection) for one page of targets.
 */
export async function supersedesGraphForPg(
  pg: TransactionSQL,
  targetIds: readonly Id[],
  capPerTarget = 200,
  capTotal = 2_000,
): Promise<SupersedesGraph> {
  const incoming = new Map<Id, Id[]>();
  const outgoing = new Map<Id, Set<Id>>();
  if (targetIds.length === 0 || capPerTarget <= 0 || capTotal <= 0) {
    return { incoming, outgoing };
  }
  const unique = [...new Set(targetIds)];
  const arr = pg.array(unique, "TEXT");
  const safePerTarget = Math.floor(capPerTarget);
  const safeTotal = Math.floor(capTotal);

  const inRows = await pg<{ to_id: Id; from_id: Id }[]>`
    SELECT to_id, from_id FROM (
      SELECT to_id, from_id,
             row_number() OVER (PARTITION BY to_id ORDER BY from_id COLLATE "C" ASC) AS rn
      FROM atom_edge
      WHERE kind = 'supersedes' AND to_id = ANY(${arr})
    ) s
    WHERE rn <= ${safePerTarget}
    ORDER BY to_id COLLATE "C" ASC, from_id COLLATE "C" ASC
    LIMIT ${safeTotal}
  `;
  for (const r of inRows) {
    let list = incoming.get(r.to_id);
    if (list === undefined) {
      list = [];
      incoming.set(r.to_id, list);
    }
    list.push(r.from_id);
  }

  if (incoming.size > 0) {
    const outRows = await pg<{ from_id: Id; to_id: Id }[]>`
      SELECT from_id, to_id FROM atom_edge
      WHERE kind = 'supersedes' AND from_id = ANY(${arr})
      LIMIT ${safeTotal}
    `;
    for (const r of outRows) {
      let set = outgoing.get(r.from_id);
      if (set === undefined) {
        set = new Set();
        outgoing.set(r.from_id, set);
      }
      set.add(r.to_id);
    }
  }

  return { incoming, outgoing };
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
    WHERE e.from_id = ${fromId} AND e.kind = d.kind AND e.anchor_key = d.anchor_key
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
    WHERE e.from_id = d.from_id AND e.kind = d.kind AND e.anchor_key = d.anchor_key
  `;
}

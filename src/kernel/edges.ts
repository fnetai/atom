// GR1–GR3 (Format 18): shared types for `atom_edge`, `atom_link_pending`, `bin_link`, and set-based link lookup.

import type { Id } from "../../contract/model";

export type EdgeKind = "link" | "ref" | "trigger";

export interface EdgeRow {
  from_id: Id;
  kind: EdgeKind;
  anchor_key: string;
  to_id: Id;
  weight: number;
}

export interface PendingLinkRow {
  from_id: Id;
  key: string;
}

/** GR1, GR2: `bin_link` row; `to_id === ""` represents a link that was waiting in `atom_link_pending` when binned. */
export interface BinLinkRow {
  bin_id: Id;
  from_id: Id;
  key: string;
  to_id: Id;
}

/** One candidate returned by set-based folded-name lookup (`childrenByFoldedKeys` / `atomsByFoldedKeys`). */
export interface LinkCandidate {
  key: string;
  id: Id;
  parent_id: Id | null;
  path: string;
  name: string;
  type: string;
  system: number;
}

/** Deterministic bounded lookup result shared by SQLite and PostgreSQL (`rawCountByNormKey`/`rawTotal` count rows BEFORE filtering). */
export interface FoldedLookupResult {
  rows: LinkCandidate[];
  rawCountByNormKey: Map<string, number>;
  rawTotal: number;
}

/** Result of reading folder children via `atom_ix_sibling` for in-memory folding when a global folded key hit its limit. */
export interface FolderScanResult {
  rows: { id: Id; parent_id: Id | null; path: string; name: string; type: string; system: number }[];
  overflowedParents: Set<Id | null>;
  hitTotalLimit: boolean;
}

/** Minimal diff for one source atom (`fromId`). When all arrays are empty, `applyEdgeDiff` executes zero SQL statements. */
export interface EdgeDiff {
  fromId: Id;
  deleteEdges?: readonly { kind: EdgeKind; anchor_key: string; to_id: Id }[];
  insertEdges?: readonly { kind: EdgeKind; anchor_key: string; to_id: Id; weight?: number }[];
  deletePending?: readonly string[];
  insertPending?: readonly string[];
}

/** Batched bulk edge/pending mutations (used by Copy and Bin Undo/Restore). Zero SQL when all arrays are empty. */
export interface BulkEdgeOps {
  deleteEdges?: readonly { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[];
  insertEdges?: readonly { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id; weight?: number }[];
  deletePending?: readonly { from_id: Id; key: string }[];
  insertPending?: readonly { from_id: Id; key: string }[];
}

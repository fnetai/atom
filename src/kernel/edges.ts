// GR1–GR3 (Format 18): shared types for `atom_edge`, `atom_link_pending`, `bin_link`, and set-based link lookup.

import type { Id } from "../../contract/model";
import { fold } from "./fold";
import { extractLinks, LINK_KEY_MAX_BYTES } from "./links";

/** GR1: maximum edges stored per source atom per kind. */
export const EDGE_CAP_PER_KIND = 500;
/** ST8 (GR1): keyset page size when streaming `'link'` edges during export. */
export const LINK_EXPORT_BATCH = 500;
/** ST8 (GR1): batch size when validating and inserting `'link'` edges during import. */
export const LINK_IMPORT_BATCH = 500;
/** GR1/GR2 (d3b): sentinel `link_wake.atom_id` values (contain `/` so they never collide with atom IDs). */
export const WAKE_RUNNING_ID = "/running";
export const WAKE_AGAIN_ID = "/again";
/** GR2 (d3b): default number of `atom_link_pending` rows processed per key per wake slice. */
export const WAKE_SLICE_LIMIT = 20;
/** GR2 (d3b): maximum UTF-8 text size parsed per wake slice (always processes at least one note). */
export const WAKE_TEXT_BYTES_MAX = 256 * 1024;

/**
 * GR2 (d3b): returns folded wake keys for an atom name (plus stripped `.md` base when applicable).
 * Names containing `/` or malformed UTF-16 wake nothing.
 */
export function wakeKeysOfName(name: string): string[] {
  if (name.length === 0 || name.includes("/") || !name.isWellFormed()) return [];
  const out = new Set<string>();
  const full = fold(name);
  if (full.length > 0 && full.length <= LINK_KEY_MAX_BYTES && utf8Encoder.encode(full).length <= LINK_KEY_MAX_BYTES) {
    out.add(full);
  }
  if (name.toLowerCase().endsWith(".md") && name.length > 3) {
    const base = fold(name.slice(0, -3));
    if (base.length > 0 && base.length <= LINK_KEY_MAX_BYTES && utf8Encoder.encode(base).length <= LINK_KEY_MAX_BYTES) {
      out.add(base);
    }
  }
  return [...out];
}

export type EdgeKind = "link" | "ref" | "trigger";

/** GR1 (ST8): one `'link'` edge row as streamed by `ST8` export and accepted by `ST8` import. */
export interface ExportLinkRow {
  from: Id;
  key: string;
  to: Id;
}

const utf8Encoder = new TextEncoder();

/**
 * GR1 (ST8): checks whether an imported link row is eligible before checking target existence and
 * source note text. NUL (`U+0000`) is refused separately by callers as a framing error (`R13`).
 */
export function isValidImportedLinkRow(row: ExportLinkRow): boolean {
  if (typeof row.from !== "string" || typeof row.to !== "string" || typeof row.key !== "string") return false;
  if (row.from.length === 0 || row.to.length === 0 || row.from === row.to) return false;
  if (row.key.length === 0 || row.key.length > LINK_KEY_MAX_BYTES || !row.key.isWellFormed()) return false;
  if (utf8Encoder.encode(row.key).length > LINK_KEY_MAX_BYTES) return false;
  if (row.key !== fold(row.key)) return false;
  return true;
}

/** GR1 (ST8): extracts folded link keys present in an atom's JSON `doc.text` (empty when absent or malformed). */
export function extractLinkKeysFromDocJson(docJson: string): Set<string> {
  let obj: unknown;
  try {
    obj = JSON.parse(docJson);
  } catch {
    return new Set();
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return new Set();
  const text = (obj as Record<string, unknown>).text;
  if (typeof text !== "string" || text.length === 0) return new Set();
  const keys = new Set<string>();
  for (const link of extractLinks(text)) keys.add(link.key);
  return keys;
}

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

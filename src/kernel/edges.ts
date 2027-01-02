// GR1–GR3 (Format 18): shared types for `atom_edge`, `atom_link_pending`, `bin_link`, and set-based link lookup.

import { createHash } from "node:crypto";
import type { Id } from "../../contract/model";
import { extractSupersedesTargets } from "../shared/supersedes";
import { fold, FOLDING, normalizeNameSep } from "./fold";
import { extractLinks, LINK_KEY_MAX_BYTES } from "./links";
import { extractQuotedTitles } from "./quotes";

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
/** GR2 (d4): maximum failing wake keys retained in memory (oldest key evicted when full). */
export const FAILED_KEYS_MAX = 1_000;
/** GR3 (d4): maximum atoms processed per sweep slice (always <= 1,000 and tuned for <= 10 ms SQLite). */
export const LINK_SWEEP_ATOM_LIMIT = 50;
/** GR3 (d4): maximum raw UTF-8 doc bytes loaded per sweep slice (always processes at least one atom). */
export const LINK_SWEEP_DOC_BYTES_MAX = 256 * 1024;
/** GR3 (d4): maximum candidate links resolved per sweep slice (overflow waits in `atom_link_pending`). */
export const LINK_SWEEP_LINKS_MAX = 2_000;
/** GR2 (d4): daily round interval (24 h, checked once per database via `store['link_daily_at']`). */
export const LINK_DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** GR2 (d4): pending rows scanned per daily-round page before `name_key` pre-filtering. */
export const LINK_DAILY_KEY_BATCH = 500;
/** GR2 (d4): maximum path-link rows resolved per daily-round slice. */
export const LINK_DAILY_PATH_BUDGET = 20;

const PARSER_FINGERPRINT_SAMPLES = [
  "[[Plan]] [[Plan|Show]] ![[Embed]] [[[Bracket]]]",
  "[md](Note%23One.md?q=1#h) [amp](A&amp;B) [pipe](X%7CY)",
  "[[a/b]] [[./here]] [[../up]] [[/abs]] [[a//b]] [[dir/]]",
  "---\ntitle: [[Ignored]]\n---\n`[[Code]]`\n```\n[[Fence]]\n```\n[[Kept]]",
  "[[İstanbul]] [[ısparta]] [[İzmir]] [[IĞDIR]]",
  "[ref][r]\n\n[r]: Target.md\n\n[[ ]]",
  "![img](pic.png) <a href=\"x\">t</a> [see [[Inner]] here](outer.md)",
];

const QUOTE_FINGERPRINT_SAMPLES = [
  'See "First Idea" and \u201cSecond Idea\u201d and `"Code"` and ["Link"](Other.md).',
  'Say "R&D Plan" and "İstanbul Planı" and "ab" and "a/b".',
  '| Col |\n| --- |\n| "Table Plan" |\n\nA 5" bolt and \u201cCurly After\u201d.\n\n"Ent&#38;Plan"',
  'A 5" bolt, see "Gas bills" and "Foo"bar and "Good Pin".',
  'See "Noise in the garden." and "Gas bills," and "Wait..." and "Why?" and "Go!"',
];

const SUPERSEDES_FINGERPRINT_SAMPLES = [
  { fields: { supersedes: "[[First Idea|Shown]]" } },
  { fields: { supersedes: ["Old Plan", "dir/Other"] } },
  { fields: { supersedes: [["Old plan"]] } },
  { fields: { supersedes: [[["Old plan"]], "Plain Note"] } },
  { text: "---\nsupersedes: [[2026]]\n---\n", fields: { supersedes: [[2026]] } },
  { text: "---\nsupersedes: [[007]]\n---\n", fields: { supersedes: [[7]] } },
];

/** GR3 (d4), GR9, GR10: hash of `FOLDING` and fixed link/quote/supersedes outputs (independent of runtime version). */
export const LINK_PARSER_FINGERPRINT = createHash("sha256")
  .update("quotes-supersedes-v4\0")
  .update(FOLDING)
  .update("\0")
  .update(JSON.stringify(PARSER_FINGERPRINT_SAMPLES.map(s => extractLinks(s))))
  .update("\0")
  .update(JSON.stringify(QUOTE_FINGERPRINT_SAMPLES.map(s => extractQuotedTitles(s))))
  .update("\0")
  .update(JSON.stringify(SUPERSEDES_FINGERPRINT_SAMPLES.map(d => extractSupersedesTargets(d))))
  .digest("hex");

/** GR1 (d4): internal author snapshot for `textAuthorsByIds` (includes `updated_by`/`updated_via` for one-time `d4` backfill). */
export interface AtomTextAuthorRow {
  text_by: string | null;
  text_via: string | null;
  updated_by: string | null;
  updated_via: string | null;
}

/** GR2/GR3 (d4): durable sweep and daily-round state stored in `store`. */
export interface LinkSweepState {
  parser: string | null;
  cursor: string;
  dailyAt: number | null;
  dailyCursorFrom: string;
  dailyCursorKey: string;
}

/** GR2 (d4): validates `store['link_daily_at']` strictly as a finite positive integer (ms timestamp). */
export function parseLinkDailyAt(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/** GR2 (d4): encodes/decodes `store['link_daily_cursor']` (`from_id/key`, empty string when idle; atom IDs never hold `/`). */
export function encodeDailyCursor(fromId: string, key: string): string {
  return fromId.length === 0 && key.length === 0 ? "" : `${fromId}/${key}`;
}

export function decodeDailyCursor(raw: string | null | undefined): { from: string; key: string } {
  if (raw === null || raw === undefined || raw.length === 0) return { from: "", key: "" };
  const sep = raw.indexOf("/");
  if (sep < 0) return { from: "", key: "" };
  return { from: raw.slice(0, sep), key: raw.slice(sep + 1) };
}

/** GR2 (d4): expands folded link keys to normalized `name_key` lookup keys (including `.md` when <= 255 UTF-8 bytes). */
export function expandPendingLookupNorms(foldedKeys: readonly string[]): {
  allNorms: string[];
  originalsByNorm: Map<string, string[]>;
} {
  const originalsByNorm = new Map<string, string[]>();
  const add = (norm: string, orig: string) => {
    let list = originalsByNorm.get(norm);
    if (list === undefined) {
      list = [];
      originalsByNorm.set(norm, list);
    }
    list.push(orig);
  };
  for (const k of new Set(foldedKeys)) {
    if (k.length === 0) continue;
    add(normalizeNameSep(k), k);
    if (!k.endsWith(".md")) {
      const ext = `${k}.md`;
      if (ext.length <= LINK_KEY_MAX_BYTES && utf8Encoder.encode(ext).length <= LINK_KEY_MAX_BYTES) {
        const normExt = normalizeNameSep(ext);
        if (normExt !== normalizeNameSep(k)) add(normExt, k);
      }
    }
  }
  return { allNorms: [...originalsByNorm.keys()], originalsByNorm };
}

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

export type EdgeKind = "link" | "quote" | "supersedes" | "ref" | "trigger";

/** GR10/SM16: bounded incoming `'supersedes'` candidates per target (round-robin across page targets). */
export interface SupersedesIncomingBatch {
  byTarget: Map<Id, Id[]>;
  truncatedTargets: Set<Id>;
}

/** Unique-anchor edge kinds enforced by partial unique indexes (`atom_edge_ix_{link,quote,supersedes}_one`). */
export function isUniqueAnchorEdgeKind(kind: EdgeKind): boolean {
  return kind === "link" || kind === "quote" || kind === "supersedes";
}

/**
 * Keeps the last row per `(from_id, kind, anchor_key)` for unique-anchor edge kinds while
 * preserving all non-unique rows, matching SQLite's sequential delete+insert semantics on PG `UNNEST`.
 */
export function dedupeUniqueAnchorInsertRows<T extends { from_id: Id; kind: EdgeKind; anchor_key: string }>(
  rows: readonly T[],
): T[] {
  if (rows.length <= 1) return [...rows];
  const lastIdx = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!isUniqueAnchorEdgeKind(r.kind)) continue;
    lastIdx.set(`${r.from_id}\0${r.kind}\0${r.anchor_key}`, i);
  }
  if (lastIdx.size === 0) return [...rows];
  const out: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!isUniqueAnchorEdgeKind(r.kind) || lastIdx.get(`${r.from_id}\0${r.kind}\0${r.anchor_key}`) === i) {
      out.push(r);
    }
  }
  return out;
}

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

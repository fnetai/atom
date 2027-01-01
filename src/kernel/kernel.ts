// The kernel: atoms, the hierarchy, permissions and the record of what changed, on a store
// in the same process.
//
// CL1: its operations are asynchronous and share one contract (`KernelReader`, `ReadTx`,
// `KernelWriter`, `WriteTx`, `Kernel`) across stores. On SQLite, internal statement helpers
// stay synchronous while `reading(async tx => ...)` and `transaction(async tx => ..., by?)`
// manage explicit SQLite transactions and savepoints under an in-process mutex so nothing
// comes between what an operation checks and what it does, also when another Atom has the
// same store open (ST1). `asModel` gives the kernel the shape the contract is written against.

import type { Database, Statement } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  AtomError,
  CHANGES_KEPT,
  DEPTH_LIMIT,
  GRANT_LIMIT,
  GROUP_GRANTS_LIMIT,
  PAGE,
  PAGE_BYTES,
  PAGE_LIMIT,
  type Atom,
  type Asked,
  type AtomChange,
  type Change,
  type Changes,
  type Found,
  type Id,
  type JsonObject,
  type Model,
  type NewAtom,
  type Page,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../contract/model";
import { nameOf, unopened } from "./failures";
import {
  EDGE_CAP_PER_KIND,
  decodeDailyCursor,
  encodeDailyCursor,
  expandPendingLookupNorms,
  extractLinkKeysFromDocJson,
  isValidImportedLinkRow,
  LINK_EXPORT_BATCH,
  LINK_IMPORT_BATCH,
  parseLinkDailyAt,
  WAKE_AGAIN_ID,
  WAKE_RUNNING_ID,
  type AtomTextAuthorRow,
  type BinLinkRow,
  type BulkEdgeOps,
  type EdgeDiff,
  type EdgeKind,
  type EdgeRow,
  type ExportLinkRow,
  type FolderScanResult,
  type FoldedLookupResult,
  type LinkCandidate,
  isUniqueAnchorEdgeKind,
  type LinkSweepState,
  type PendingLinkRow,
  type SupersedesIncomingBatch,
} from "./edges";
export type { ExportLinkRow };
import {
  fold,
  normalizeNameSep,
  SORTING,
} from "./fold";

import { sortKey } from "../shared/sort-key";
import type {
  VecBackfillResult,
  VecConfigState,
  VecEligibleResult,
  VecMeaningConfig,
  VecModelState,
  VecQueueCounts,
  VecQueueItem,
  VecRowRecord,
  VecSetModelOptions,
  VecSliceCursor,
  VecSlicePage,
  VecStateRow,
  VecWriteAtomInput,
  VecWriteAtomResult,
} from "./vec-store";
import {
  vecAdvanceBackfillSqlite,
  vecClaimQueueSqlite,
  vecDiskBytesSqlite,
  vecDrainOldGenSqlite,
  vecDropSubtreeSqlite,
  vecEnqueueManySqlite,
  vecEnqueueSweptSqlite,
  vecFailQueueSqlite,
  vecMeaningConfigSqlite,
  vecMetaSqlite,
  vecNextWakeAtSqlite,
  vecPatchDoorCalibrationSqlite,
  vecPruneFloorSqlite,
  vecQueueCountsSqlite,
  vecQueueIdsInPathsSqlite,
  vecReadAtomRowsSqlite,
  vecReadEligibleSqlite,
  vecReadSliceSqlite,
  vecReadStateSinceSqlite,
  vecSetModelSqlite,
  vecStateByAtomIdsSqlite,
  vecWriteAtomSqlite,
  type SqliteVecHost,
} from "./vec/store-sqlite";
import {
  BIN_MAX_ATOMS,
  BIN_OWNER_MAX_BYTES,
  BIN_OWNER_MAX_ENTRIES,
  BIN_PURGE_MAX_ATOMS,
  BIN_PURGE_MAX_BYTES,
  BIN_RETENTION_MS,
  DRAFT_MAX_BYTES,
  DRAFT_MAX_PER_USER,
  validateDraftBase,
  docTextOf,
  LIGHT_ATOM_SQL_SQLITE,
  OPENED_MAX_PER_USER,
  type BinAtomRow,
  type BinEntry,
  type BinGrantRow,
  type BinPurgeLimits,
  type BinPurgeResult,
  type BulkSubtreeInsertInput,
  type DraftEntry,
  type DraftMeta,
  type LightAtom,
  type LightPageAs,
  type MoveToBinInput,
  type OpenedEntry,
  type SubtreeBinStats,
} from "./format14";
export * from "./format14";
import { Marks } from "./mark";
import {
  extractFrontmatterTagsFromDocJson,
  sameParsedTags,
  type AtomTagRow,
  type ParsedTag,
  type TagSource,
} from "./tags";
import type { AgentRateBackend, EphemeralBackend, ProcessStateBackend } from "./operational";
import { isPostgresUrl } from "./pg-url";
import { PostgresKernel } from "./postgres";
import {
  asked,
  below,
  isAtOrUnder,
  levelOf,
  newId,
  pathUnder,
  readConfig,
  readDoc,
  readExpecting,
  makerOf,
  type Maker,
  readUrn,
  roleOf,
  SEPARATOR,
  text,
  textOrNull,
} from "./rules";

import type { QueryScope, QueryWordSearchResult } from "./query-words";
import { queryScopeOfSqlite, queryWordSearchAsSqlite } from "./search/sqlite-query";
import { findAsSqlite, type SqliteSearchHost } from "./search/sqlite";
import {
  allTypeSearchPathsSqlite,
  indexAtomSqlite,
  indexNameSqlite,
  isIndexedSqlite,
  listedSqlite,
  pendingSweepTypesSqlite,
  rebuildSearchIndexesSqlite,
  searchPathsOfSqlite,
  settleNamesSqlite,
  sweepBatchSqlite,
  sweepSqlite,
  touchBodyTextSqlite,
  touchesTypesSqlite,
  unindexBelowSqlite,
  unindexNameSqlite,
  writeBodyTextsSqlite,
  writeTextsSqlite,
  type SqliteSweepCursor,
  type SqliteWordsHost,
} from "./search/sqlite-words";
import { backfillSortKeysSqlite, openStore, tooNew, type StoreOptions } from "./store";
import {
  type SearchPath,
} from "./text";

// A type and not an interface, so that a row can be bound to a statement as it is.
type Row = {
  id: string;
  parent_id: string | null;
  path: string;
  name: string;
  type: string;
  system: number;
  doc: string;
  config: string | null;
  urn: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  /** AG12: the agent that made it and that changed it last, beside the user they wrote for. */
  created_via: string | null;
  updated_via: string | null;
  /** GR1 (Format 17): user who last wrote `doc.text` (`""` for system writer, `null` for no text or pre-format-17); internal only. */
  text_by?: string | null;
  /** GR1 (Format 17): agent that last wrote `doc.text` (`null` when not written by an agent); internal only. */
  text_via?: string | null;
  /** H14 (#309): stored sort key; never exposed by `toAtom()`. */
  sort_key?: string;
};

/** What is read of an atom when its doc is not needed. */
export interface Place {
  id: string;
  parent_id: string | null;
  path: string;
  name: string;
  type: string;
  system: number;
}

/** GR4/GR5 (d5): doc-free atom metadata including `updated_at` for newest-first link ordering. */
export interface PlaceMeta extends Place {
  updated_at: string;
}

type OrderedPlace = Place & { sort_key: string };

/** CL6: header metadata of a store snapshot for `ST8` streaming export. */
export interface ExportMeta {
  format: number;
  seed_revision: number | null;
  unindexed: string[];
}

/** CL6: one atom row as streamed by `ST8` export and accepted by `ST8` import; an export written before agents (format 9) has no `*_via`, and before format 17 has no `text_by`/`text_via`. */
export type ExportRow = Omit<Row, "created_via" | "updated_via"> & {
  created_via?: string | null;
  updated_via?: string | null;
  text_by?: string | null;
  text_via?: string | null;
};

/** CL6, CL7: options for `Kernel.importSnapshot`, loading a verified stream atomically into an empty store. */
export interface ImportOptions {
  seed_revision: number | null;
  unindexed: readonly string[];
  rows: Iterable<ExportRow> | AsyncIterable<ExportRow>;
  /** Optional GR1 (ST8) `'link'` edge rows validated and loaded after all atoms inside the same transaction. */
  links?: Iterable<ExportLinkRow> | AsyncIterable<ExportLinkRow>;
  /** Optional hook invoked inside the import transaction before search indexes are rebuilt (e.g. CL7 `registry.archive` rows). */
  onBeforeCommit?: (bulkInsert: (row: ExportRow) => void) => void | Promise<void>;
}

/** AG9, AG10: bounded summary of a subtree for held-delete snapshots: atom count (capped at `limit`) and newest C5 change number touching it. */
export interface SubtreeSummary {
  count: number;
  more: boolean;
  newestChange: number;
}

/** FL12, ST9: options for bounded, batched, index-only permission-checked subtree scans (`tree`, `grep`). */
export interface ScanPlacesOptions {
  /** Primary permission required on every returned place (e.g. `"atom.list"`). */
  permission: string;
  /** Optional second permission also required on every returned place (e.g. `"atom.get"`). */
  alsoPermission?: string;
  /**
   * Traversal order:
   * - `"breadth"`: level-by-level BFS, siblings in H14 order (for `tree`).
   * - `"path"`: depth-first in ascending `path` order (for `grep`).
   */
  order?: "breadth" | "path";
  /** Maximum depth strictly below `root_id` (`1` = direct children only; omitted = unlimited). */
  maxDepth?: number;
  /** Maximum returned places (`1..LOOK_AT_MOST`, default `LOOK_AT_MOST`). */
  limit?: number;
  /** Maximum visible atom rows inspected (`1..LOOK_AT_MOST`, default `LOOK_AT_MOST`). */
  maxVisited?: number;
  /** Maximum non-visible atom rows inspected across the whole walk (`1..LOOK_AT_MOST`, default `LIST_LOOK_AT_MOST`). */
  maxHidden?: number;
  /** Subtree root IDs excluded completely (neither the atom nor its descendants are returned or walked). */
  excluding?: readonly Id[];
  /** Optional synchronous filter on each permitted place; returning `false` excludes the place and prunes its subtree. */
  allow?: (place: Place) => boolean;
  /**
   * When `true` (used with `order: "breadth"`), also populates `hasChildren` for returned places that
   * have at least one permitted, non-excluded child within the remaining `maxVisited` budget (zero `W3` oracle).
   */
  probeChildren?: boolean;
}

/** FL12, ST9: bounded result of `KernelReader.scanPlacesAs`. */
export interface ScanPlacesResult {
  places: Place[];
  hasChildren: Set<Id>;
  visited: number;
  truncated: boolean;
}

/** AG13: per-owner retention and bounds on `agent_trail` (kept beside atoms, immune to C6). */
export const AGENT_TRAIL_MAX_COUNT = 10_000;
export const AGENT_TRAIL_MAX_BYTES = 256 * 1024 * 1024;
export const AGENT_TRAIL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type AgentTrailKind = "created" | "updated" | "moved" | "removed";

export interface AgentTrailInput {
  ownerId: Id;
  agentId: Id;
  atomId: Id;
  kind: AgentTrailKind;
  atMs: number;
  at: string;
  allowedBy: Id | null;
  revision: number;
  name: string;
  type: string;
  parentId: Id | null;
  fromParent: Id | null;
  atoms: number | null;
  wasDoc: string | null;
  wasConfig: string | null;
  wasUrn: string | null;
}

export interface AgentTrailEntry extends AgentTrailInput {
  seq: number;
  bytes: number;
}

/** #297: metadata-only trail row for `GET /api/v1/me/home` (never reads `was_doc`/`was_config`). */
export interface AgentTrailLightEntry {
  seq: number;
  ownerId: Id;
  agentId: Id;
  atomId: Id;
  kind: AgentTrailKind;
  atMs: number;
  at: string;
  name: string;
  type: string;
  parentId: Id | null;
  atoms: number | null;
}

export interface AgentTrailLimits {
  maxCount?: number;
  maxBytes?: number;
}

export interface AgentTrailUsage {
  count: number;
  bytes: number;
  countLimit: number;
  bytesLimit: number;
  full: boolean;
}

export interface AgentReadBatch {
  agentId: Id;
  ownerId: Id;
  day: string;
  count: number;
}

export interface AgentReadDay {
  day: string;
  count: number;
}

/** AG13: deterministic UTF-8 byte cost of one `agent_trail` row toward the owner's 256 MiB cap. */
export function agentTrailEntryBytes(entry: AgentTrailInput): number {
  let total = 128;
  total += Buffer.byteLength(entry.name, "utf8");
  total += Buffer.byteLength(entry.type, "utf8");
  if (entry.wasDoc !== null) total += Buffer.byteLength(entry.wasDoc, "utf8");
  if (entry.wasConfig !== null) total += Buffer.byteLength(entry.wasConfig, "utf8");
  if (entry.wasUrn !== null) total += Buffer.byteLength(entry.wasUrn, "utf8");
  return total;
}

/** SR13, SR14: internal candidate-path scope for `findAs` (`under` strictly below a folder; `outside` everything else including the folder itself; optional `places` bounds the caller to maximal places, or exact atoms when `exact: true`). */
export type FindPlace =
  | { readonly under: Id; readonly places?: readonly Id[]; readonly exact?: boolean }
  | { readonly outside: Id; readonly places?: readonly Id[]; readonly exact?: boolean }
  | { readonly places: readonly Id[]; readonly exact?: boolean };

/** SR11, SR16: mutable doc/byte budget shared across both parts of `first_in` (never doubled). */
export interface FindRankBudget {
  docsLeft: number;
  bytesLeft: number;
}

/** SR15, SR16, SR6: internal strict filters, ranking budget, and partial mode for `findAs` (never on `Model.findAs`). */
export interface FindFilters {
  readonly type?: string;
  readonly updatedSince?: string;
  readonly rankBudget?: FindRankBudget;
  readonly partial?: "auto" | "never" | "only";
}

/** CL1: read-only kernel operations shared by `ReadTx`, `WriteTx`, and `Kernel`. */
export interface KernelReader {
  get(id: Id): Promise<Atom | null>;
  /** FL12, ST9: batched point lookup of up to `PAGE_LIMIT` atoms by ID, returned in requested order omitting missing IDs. */
  getMany(ids: readonly Id[]): Promise<Atom[]>;
  child(parent_id: Id | null, name: string): Promise<Atom | null>;
  children(parent_id: Id | null, page?: PageRequest): Promise<Page>;
  subtree(id: Id, page?: PageRequest): Promise<Page>;
  byUrn(urn: string): Promise<Atom | null>;
  can(user_id: Id, permission: string, atom_id: Id): Promise<boolean>;
  /**
   * #297: evaluates `permissions` for `user_id` on each atom in `atom_ids` in batches (500),
   * returning a Map of `atomId -> Set<string>` of held permissions with the exact same P-rules,
   * P18 system-atom mapping, groups, roles, and limits as `can`.
   */
  canMany(user_id: Id, permissions: readonly string[], atom_ids: readonly Id[]): Promise<Map<Id, ReadonlySet<string>>>;
  canBudgeted(
    user_id: Id,
    permission: string,
    atom_id: Id,
    asking: { left: number },
    cache?: Map<string, boolean>,
  ): Promise<boolean | null>;
  governing(atom_id: Id): Promise<Id | null>;
  listedBelow(atom_id: Id, limit: number): Promise<Id[]>;
  ofTypeAtLeast(type: string, n: number): Promise<boolean>;
  childrenOfTypeAtLeast(parent_id: Id | null, type: string, n: number): Promise<boolean>;
  typesOfChildren(parent_id: Id | null, limit: number): Promise<string[]>;
  namesOfChildren(parent_id: Id | null, limit: number, after?: string): Promise<string[]>;
  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<PageAs>;
  /** #297: lightweight children listing reading zero `doc`/`config` columns from `atom`. */
  childrenAsLight(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<LightPageAs>;
  subtreeAs(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): Promise<PageAs>;
  findAs(
    user_id: Id,
    permission: string,
    sought: string,
    limit?: number,
    also?: (place: Place) => boolean | Promise<boolean>,
    from?: Id,
    within?: SearchIn,
    place?: FindPlace,
    filters?: FindFilters,
  ): Promise<Found>;
  /** SM1, SM2c, SM3, SM5a: any-of content-word passage search with caller-safe local BM25 over heading passages. */
  queryWordSearchAs(
    user_id: Id,
    permission: string,
    question: string,
    options?: {
      readonly limit?: number;
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
      readonly filters?: FindFilters;
    },
  ): Promise<QueryWordSearchResult>;
  /** SM7, SM8a: resolves caller-readable path spans and narrow-road atom IDs (`<= PLACES_MOST`). */
  queryScopeOf(
    user_id: Id,
    permission: string,
    options?: {
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
    },
  ): Promise<QueryScope>;
  /** SM6, SM8b, SM9, SM10, SM12 (Format 19): reads `store['vec_*']` metadata. */
  vecMeta(): Promise<VecConfigState>;
  /** SM10 (Format 19): reads all `atom_vec` rows of `atomIds` for `gen`. */
  vecReadAtomRows(atomIds: readonly Id[], gen: number): Promise<Map<Id, VecRowRecord[]>>;
  /** SM10 (Format 19): reads `vec_state` rows for specific atoms to verify `st.seq <= hit.seq` (drop when `vec_state` moved past `hit.seq`). */
  vecStateByAtomIds(atomIds: readonly Id[]): Promise<Map<Id, { seq: number; gen: number; rows: number }>>;
  /** SM8a (Format 19): bounded caller-scoped `vec_queue` lookup for `catching_up`. */
  vecQueueIdsInPaths(
    spans: readonly [string, string][] | null,
    outRange: readonly [string, string] | null,
    limit: number,
  ): Promise<Id[]>;
  place(id: Id): Promise<Place | null>;
  /** #297: fetches atom metadata (without doc/config) for a batch of IDs in one pass. */
  places(ids: readonly Id[]): Promise<Map<Id, Place>>;
  placeByUrn(urn: string): Promise<Place | null>;
  childPlace(parent_id: Id | null, name: string): Promise<Place | null>;
  placesOfChildren(parent_id: Id | null, limit: number, after?: string, options?: { order?: "name" | "sort" }): Promise<Place[]>;
  /**
   * FL12, ST9: bounded batched index-only permission-checked subtree scan (`tree`, `grep`) without N+1 RTTs.
   * When `root_id` is a list of multiple tops, `maxDepth` is measured below each top and `"path"` order
   * follows the order of `root_id` (earlier tops claim overlapping subtrees first).
   */
  scanPlacesAs(user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions): Promise<ScanPlacesResult>;
  /** AG9, AG10: bounded subtree atom count (default cap 10,000) and newest change number touching it; null if not found. */
  subtreeSummary(id: Id, limit?: number): Promise<SubtreeSummary | null>;
  /** AG13: per-owner 30-day `agent_trail` usage (count and bytes) against limits. */
  agentTrailUsage(ownerId: Id, nowMs: number, limits?: AgentTrailLimits): Promise<AgentTrailUsage>;
  /** AG13: newest-first paginated 30-day trail entries for one agent (`seq < afterSeq`). */
  listAgentTrail(agentId: Id, nowMs: number, options?: { afterSeq?: number; limit?: number }): Promise<{ entries: AgentTrailEntry[]; nextSeq: number | null }>;
  /** #297: newest-first metadata-only trail entries across all of `ownerId`'s agents since `sinceMs` (zero `was_doc`/`was_config` reads). */
  listOwnerAgentTrailSince(ownerId: Id, sinceMs: number, nowMs: number, limit?: number): Promise<{ entries: AgentTrailLightEntry[]; truncated: boolean }>;
  /** AG13: point lookup of one unexpired `agent_trail` entry by `(agentId, seq)`. */
  getAgentTrailEntry(agentId: Id, seq: number, nowMs: number): Promise<AgentTrailEntry | null>;
  /** AG13: counts distinct post-write revisions recorded by `agentId` on `atomId` in `(afterRevision, upToRevision]`. */
  countAgentTrailRevisions(agentId: Id, atomId: Id, afterRevision: number, upToRevision: number): Promise<number>;
  /** AG13: per-agent 30-day change counts (and latest timestamp) for one owner, or all agents when `ownerId === null`. */
  agentTrailCountsByAgent(ownerId: Id | null, nowMs: number): Promise<Map<Id, { count: number; lastAt: string | null }>>;
  /** AG13: persisted approximate daily read counts (`day >= cutoffDay`) for one agent, newest day first. */
  listAgentReads(agentId: Id, cutoffDay: string): Promise<AgentReadDay[]>;
  /** AG13: persisted 30-day total read counts per agent (`day >= cutoffDay`) for one owner, or all agents when `ownerId === null`. */
  agentReadTotalsByAgent(ownerId: Id | null, cutoffDay: string): Promise<Map<Id, number>>;
  /** #297: bounded subtree count, byte size, and eligibility probe without loading docs into memory. */
  subtreeBinStats(atomId: Id, maxAtoms: number, maxBytes: number): Promise<SubtreeBinStats | null>;
  /** #297: point lookup of an unexpired Bin entry by id (`null` if missing or expired). */
  getBinEntry(binId: Id, nowMs: number): Promise<BinEntry | null>;
  /** #297: newest-first paginated unexpired Bin entries for `ownerId` (`null` = administrators' bin). */
  listBin(ownerId: Id | null, nowMs: number, page?: PageRequest): Promise<{ entries: BinEntry[]; next: string | null }>;
  /** #297: atoms stored inside a Bin entry in strict `path ASC` order. */
  binAtoms(binId: Id): Promise<BinAtomRow[]>;
  /** #297: saved grant-list markers and grants for a Bin entry. */
  binGrants(binId: Id): Promise<BinGrantRow[]>;
  /** #297: bulk snapshot of grant lists and their user/group grants for `listedAtomIds` (ordered `atom_id asc`). */
  binGrantSnapshot(listedAtomIds: readonly Id[]): Promise<BinGrantRow[]>;
  /** GR1–GR3 (Format 18): batch reads `atom_edge` rows whose `from_id` is in `fromIds`. */
  edgesFrom(fromIds: readonly Id[], kind?: EdgeKind): Promise<EdgeRow[]>;
  /** GR4/GR5 (d5): doc-free batch metadata lookup including `updated_at` (ordered by caller). */
  atomPlacesMeta(ids: readonly Id[]): Promise<Map<Id, PlaceMeta>>;
  /** GR4/GR5 (d5): bounded outgoing `atom_edge` scan by PK for one `fromId`. */
  edgesFromBounded(fromId: Id, limit: number, kinds?: readonly EdgeKind[]): Promise<EdgeRow[]>;
  /** GR4/GR5 (d5): index-only distinct `from_id` keyset page over `atom_edge_ix_to` for one `(toId, kind)`. */
  backlinkFromIdsPage(toId: Id, kind: EdgeKind, afterFromId: string, limit: number): Promise<Id[]>;
  /** GR10/SM16: bounded round-robin incoming `'supersedes'` candidates per target (`GROUP BY to_id, from_id`). */
  supersedesIncomingBatch(targetIds: readonly Id[], capPerTarget?: number, capTotal?: number): Promise<SupersedesIncomingBatch>;
  /** GR10/SM16: exact outgoing `'supersedes'` pairs restricted to `(fromIds x toIds)` for mutual 2-cycle detection. */
  supersedesOutgoingPairs(fromIds: readonly Id[], toIds: readonly Id[]): Promise<Set<string>>;
  /** GR8 (Format 20): PK-ordered tags of one atom. */
  tagsOfAtom(atomId: Id): Promise<Array<{ tag_key: string; display: string; source: TagSource }>>;
  /** GR8 (Format 20): batched PK-ordered tags of multiple atoms (chunked by 500). */
  tagsOfAtoms(atomIds: readonly Id[]): Promise<AtomTagRow[]>;
  /** GR8 (Format 20): index-only keyset scan over `atom_tag_ix_key` for one folded `tagKey`. */
  tagAtomIdsPage(tagKey: string, afterAtomId: string, limit: number, afterSource?: string): Promise<Array<{ atom_id: Id; display: string; source: TagSource }>>;
  /** GR8 (Format 20): index-only keyset scan over `atom_tag_ix_key` across tags (optional folded prefix). */
  tagKeyPage(opts: { prefix?: string; afterKey: string; afterAtomId: string; afterSource?: string; limit: number }): Promise<AtomTagRow[]>;
  /** GR8 (Format 20): names of `atom.file.markdown` and all subtypes inheriting its `fields` search path. */
  markdownTypeNames(): Promise<string[]>;
  /** GR8 (Format 20): bounded keyset page of atom IDs matching `types`, strictly after `afterId`. */
  atomIdsByTypesPage(types: readonly string[], afterId: string, limit: number): Promise<Id[]>;
  /** GR1–GR3 (Format 18): batch reads `atom_link_pending` rows whose `from_id` is in `fromIds`. */
  pendingLinksFrom(fromIds: readonly Id[]): Promise<PendingLinkRow[]>;
  /** GR1–GR2 (Format 18): returns `"from_id\0key"` strings for pairs that currently exist in `atom_link_pending`. */
  pendingLinksExist(pairs: readonly { from_id: Id; key: string }[]): Promise<Set<string>>;
  /** GR1–GR2 (Format 18): reads saved `bin_link` rows for `binId` (`to_id === ""` means waiting link). */
  binLinks(binId: Id): Promise<BinLinkRow[]>;
  /** Batch URN lookup returning found `Place` rows keyed by `urn` (one SQL statement). */
  placesByUrn(urns: readonly string[]): Promise<Map<string, Place>>;
  /** GR2 (Format 18): exact `(parent_id, name)` lookup hitting `atom_ix_sibling` directly (`null` = root). */
  childrenByExactNames(pairs: readonly { parent_id: Id | null; name: string }[]): Promise<Place[]>;
  /** GR2 (Format 18): IDs of all folders currently excluded from the name index (`SC12`). */
  unindexedIds(): Promise<ReadonlySet<Id>>;
  /** GR2 (Format 18): bounded folded-name lookup restricted to `parentIds` (`null` = root). Limits `name_key` rows per normalized key before parent filter. */
  childrenByFoldedKeys(parentIds: readonly (Id | null)[], foldedKeys: readonly string[], perKeyLimit: number): Promise<FoldedLookupResult>;
  /** GR2 (Format 18): bounded global folded-name lookup ordered deterministically (`q.ord ASC, id ASC`) with SQL `LIMIT totalLimit`. */
  atomsByFoldedKeys(foldedKeys: readonly string[], perKeyLimit: number, totalLimit: number): Promise<FoldedLookupResult>;
  /** GR2 (Format 18): reads children of `parentIds` through `atom_ix_sibling` (bounded per parent and total) for in-memory folding when a key hits its limit. */
  childrenPlacesBounded(parentIds: readonly (Id | null)[], perParentLimit: number, totalLimit: number): Promise<FolderScanResult>;
  /** GR1–GR2 (d3b, d4): batch-reads internal `text_by`/`text_via`/`updated_by`/`updated_via` authors for `ids` (one SQL statement). */
  textAuthorsByIds(ids: readonly Id[]): Promise<Map<Id, AtomTextAuthorRow>>;
  /** GR2 (d3b): whether `link_wake` holds any active `"/running"` row not in `skipKeys`. */
  hasLinkWake(skipKeys?: ReadonlySet<string>): Promise<boolean>;
  /** GR2 (d3b): next `atom_link_pending` source IDs (plus raw `doc` byte length) for `key` strictly after `afterFromId`. */
  pendingLinksForKey(key: string, afterFromId: string, limit: number): Promise<{ from_id: Id; doc_bytes: number }[]>;
  /** GR2 (d3b): next `"/running"` wake key strictly after `afterKey` (excluding `skipKeys`), wrapping to the first key. */
  linkWakeCursor(afterKey: string, skipKeys?: ReadonlySet<string>): Promise<{ key: string; after_from_id: string } | null>;
  /** GR2–GR3 (d4): reads durable link sweep and daily-round state from `store`. */
  linkSweepState(): Promise<LinkSweepState>;
  /** GR3 (d4): next atoms for link sweep strictly after `afterId` with UTF-8 `doc_bytes`. */
  atomsForLinkSweep(afterId: string, limit: number): Promise<{ id: Id; doc_bytes: number }[]>;
  /** GR2 (d4): whether `atom_link_pending` holds any waiting row. */
  hasPendingLinks(): Promise<boolean>;
  /** GR2 (d4): next `atom_link_pending` rows ordered by `(from_id, key)` skipping `bin_link` rows with `to_id <> ''`. */
  pendingLinksPage(afterFromId: string, afterKey: string, limit: number): Promise<{ from_id: Id; key: string; doc_bytes: number }[]>;
  /** GR2 (d4): subset of `foldedKeys` for which `name_key` holds at least one entry (exact or `.md`). */
  existingFoldedNameKeys(foldedKeys: readonly string[]): Promise<Set<string>>;
  /** #297: whether any atom id stored in `binId` already exists in live `atom`. */
  binIdsTaken(binId: Id): Promise<boolean>;
  /** #297: unexpired Bin usage (entry count and bytes) for an owner (`null` = administrators' bin). */
  binUsage(ownerId: Id | null, nowMs: number): Promise<{ entries: number; bytes: number }>;
  /** #297: subset of `atomIds` currently held in unexpired Bin entries of any owner in `ownerIds` (`null` = administrators' bin). */
  binAtomIds(ownerIds: readonly (Id | null)[], atomIds: readonly Id[], nowMs: number): Promise<ReadonlySet<Id>>;
  /** #297: reads a user's draft for `atomId` (and optional `app`; latest if omitted). */
  getDraft(userId: Id, atomId: Id, app?: string): Promise<DraftEntry | null>;
  /** #297: lists a user's draft metadata + UTF-8 byte size newest first without loading draft text. */
  listDraftMetas(userId: Id, limit?: number): Promise<DraftMeta[]>;
  /** #297: lists a user's recently opened atoms newest first (up to `limit`, default 50). */
  listOpened(userId: Id, limit?: number): Promise<OpenedEntry[]>;
  isMember(user_id: Id, group_id: Id): Promise<boolean>;
  keyFingerprint(): Promise<string | null>;
  seedRevision(): Promise<number | null>;
  /** SM11: reads non-secret meaning endpoint config and durable metadata-only audit log from `store`. */
  vecMeaningConfig(): Promise<VecMeaningConfig>;
  searchPathsOf(typeName: string): Promise<SearchPath[]>;
  reading<T>(work: (tx: ReadTx) => T | Promise<T>): Promise<T>;
}

/** CL1: a read-only transaction handle; supports `changes()` and refuses writes (ST18). */
export interface ReadTx extends KernelReader {
  changes(after?: number, limit?: number): Promise<Changes>;
}

/** CL1: read/write kernel operations shared by `WriteTx` and `Kernel`; refuses `changes()` inside a transaction (C7). */
export interface KernelWriter extends KernelReader {
  create(atom: NewAtom, by?: Asked): Promise<Atom>;
  update(id: Id, change: AtomChange, by?: Asked): Promise<Atom>;
  move(id: Id, parent_id: Id | null, by?: Asked): Promise<Atom>;
  remove(id: Id, by?: Asked): Promise<number>;
  setKeyFingerprint(fingerprint: string): Promise<void>;
  setSeedRevision(revision: number): Promise<void>;
  /** SM9, SM11, SM12: atomically sets/clears `store['vec_model']`, optional `store['vec_endpoint']`, and appends a metadata-only audit entry. */
  vecSetModel(model: VecModelState | null, options?: VecSetModelOptions): Promise<{ gen: number; seq: number }>;
  /** AG13: records one agent write into `agent_trail` inside the active write tx (expires >30d rows, enforces 10,000 / 256 MiB cap -> `agent.trail_full`). */
  recordAgentTrail(entry: AgentTrailInput, limits?: AgentTrailLimits): Promise<number>;
  /** AG11, AG13: removes all `agent_trail` and `agent_reads` rows for an agent or owner inside the active write tx. */
  deleteAgentTrailAndReads(filter: { agentId: Id } | { ownerId: Id }): Promise<void>;
  /** #297: removes up to 5,000 `bin_atom` rows / 32 MiB of oldest expired Bin entries (+ matching drafts/opened) in one tx. */
  purgeExpiredBinStep(nowMs: number, limits?: BinPurgeLimits): Promise<BinPurgeResult>;
  /** #297: moves an eligible subtree into `bin`/`bin_atom`/`bin_grant` via `INSERT ... SELECT` and removes live atoms (keeping drafts/opened). */
  moveToBin(input: MoveToBinInput): Promise<{ removed: number; binId: Id }>;
  /** #297: deletes one unexpired Bin entry for good along with its `bin_atom`, `bin_grant`, and matching `draft`/`opened` rows. */
  deleteBinEntry(binId: Id, ownerId: Id | null, nowMs: number): Promise<boolean>;
  /** #297: empties up to 5,000 `bin_atom` rows / 32 MiB of an owner's Bin in one tx (+ matching `draft`/`opened` rows). */
  emptyBinStep(ownerId: Id | null, nowMs: number, limits?: BinPurgeLimits): Promise<{ removedEntries: number; more: boolean }>;
  /** #297, A50, A51: moves a removed user's Bin entries to the administrators' Bin (`owner_id = NULL`, preserving `was_owner`). */
  transferBinToAdmin(removedUserId: Id): Promise<number>;
  /** #297, A50: clears a removed user's `draft` and `opened` rows inside the active write transaction. */
  clearUserDraftsAndOpened(userId: Id): Promise<void>;
  /** #297: inserts a bulk subtree + optional grant lists, rebuilds search indexes, writes ONE `created` change (`atoms: n`), and optionally deletes `deleteBinId`. */
  insertBulkSubtree(input: BulkSubtreeInsertInput): Promise<Atom>;
  /** GR1–GR2 (Format 18): applies a minimal diff for one atom; executes zero SQL statements when all arrays are empty. */
  applyEdgeDiff(diff: EdgeDiff): Promise<void>;
  /** GR1–GR2 (Format 18): applies batched bulk edge/pending mutations; executes zero SQL statements when all arrays are empty. */
  applyBulkEdgeOps(ops: BulkEdgeOps): Promise<void>;
  /** GR2 (d3b): enqueues `"/running"` (or `"/again"`) wake rows for distinct keys that currently wait in `atom_link_pending`. */
  enqueueLinkWakes(keys: readonly string[]): Promise<number>;
  /** GR2 (d3b): advances a `"/running"` wake cursor or removes it and promotes `"/again"` when finished. */
  finishLinkWake(key: string, afterFromId: string, done: boolean): Promise<void>;
  /** GR2–GR3 (d4): updates provided link sweep / daily-round keys in `store`. */
  setLinkSweepState(patch: { parser?: string; cursor?: string; dailyAt?: number; dailyCursor?: string }): Promise<void>;
  /** GR1/GR3 (d4): one-time author backfill strictly where `text_by IS NULL` (no revision, change, or `updated_at` change). */
  backfillTextAuthors(rows: readonly { id: Id; text_by: string; text_via: string | null }[]): Promise<void>;
  /** GR3 (d4): marks the link sweep to run again (`store['link_parser'] = ''`, `store['link_sweep_cursor'] = ''`) and notifies `onLinkSweepNeeded` after commit. */
  markLinkSweepNeeded(): Promise<void>;
  transaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T>;
  tryTransaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T>;
}

/** CL1: a write transaction handle; omits `close()` and `changes()`. */
export interface WriteTx extends KernelWriter {}

/** CL1: shared async kernel contract implemented by both `SqliteKernel` and `PostgresKernel`. */
export interface Kernel extends ReadTx, WriteTx {
  readonly kind: "sqlite" | "postgres";
  /** Where the copy of the store went, when opening it meant an upgrade (SQLite). */
  readonly copy: string | null;
  /** CL9: PostgreSQL operational `ephemeral` backend (`null` on SQLite). */
  readonly ephemeral: EphemeralBackend | null;
  /** CL10: PostgreSQL operational `process_state` backend (`null` on SQLite). */
  readonly processState: ProcessStateBackend | null;
  /** AG17: PostgreSQL operational `agent_rate` backend (`null` on SQLite, which counts in-process). */
  readonly agentRate: AgentRateBackend | null;
  /** AG13: atomically adds approximate daily read counts into `agent_reads` (zero C1 changes, skips deleted agents, no `STORE_WRITE_LOCK` on PostgreSQL). */
  addAgentReads(batch: readonly AgentReadBatch[], cutoffDay: string): Promise<void>;
  /** #297: saves a draft (<= 1 MiB, <= 50/user else `draft.full`; outside `STORE_WRITE_LOCK` on PostgreSQL). */
  putDraft(entry: DraftEntry): Promise<void>;
  /** #297: deletes a draft for `(userId, atomId, app?)` (outside `STORE_WRITE_LOCK` on PostgreSQL). */
  deleteDraft(userId: Id, atomId: Id, app?: string): Promise<boolean>;
  /**
   * FL15: atomically reconciles a draft after its app commits a save (outside `STORE_WRITE_LOCK` on PostgreSQL):
   * deletes the draft when its text equals `savedText`, else rebases `(revision, base)` to `(newRevision, newBase)`
   * when `prevBase` and `newBase` are non-null and the draft's `base` matches `prevBase`, else leaves it untouched.
   */
  reconcileDraftAfterSave(
    userId: Id,
    atomId: Id,
    app: string,
    savedText: string,
    prevBase: string | null,
    newRevision: number,
    newBase: string | null,
  ): Promise<"deleted" | "rebased" | "none">;
  /** #297: records recently opened atoms (pruning to last 50/user; outside `STORE_WRITE_LOCK` on PostgreSQL). */
  recordOpened(entries: readonly OpenedEntry[]): Promise<void>;
  /** SM6, SM8b, SM9, SM10, SM12 (Format 19): reads `store['vec_*']` metadata. */
  vecMeta(): Promise<VecConfigState>;
  /** SM9, SM12 (Format 19): sets or clears `store['vec_model']`, advancing monotonic `vec_gen` and resetting backfill cursor. */
  vecSetModel(model: VecModelState | null, options?: VecSetModelOptions): Promise<{ gen: number; seq: number }>;
  /** SM13: single-winner CAS patch adding `door_mid`/`door_spread` without bumping `vec_gen` and starting a `recheck:` backfill. */
  vecPatchDoorCalibration(expectedGen: number, doorMid: number | null, doorSpread: number | null): Promise<boolean>;
  /** SM6 (Format 19): diffs and replaces one atom's `atom_vec` rows inside one tx (deletes stale rows before inserts). */
  vecWriteAtom(input: VecWriteAtomInput): Promise<VecWriteAtomResult>;
  /** SM10 (Format 19): keyset-paginated first-load slice over `atom_vec_ix_gen` (<= 2,000 SQLite / <= 5,000 PG). */
  vecReadSlice(gen: number, after: VecSliceCursor | null, limit?: number): Promise<VecSlicePage>;
  /** SM10 (Format 19): keyset-paginated `vec_state` changes strictly after `afterSeq`. */
  vecReadStateSince(afterSeq: number, limit: number): Promise<VecStateRow[]>;
  /** SM10 (Format 19): reads all `atom_vec` rows of `atomIds` for `gen`. */
  vecReadAtomRows(atomIds: readonly Id[], gen: number): Promise<Map<Id, VecRowRecord[]>>;
  /** CL1: backing store engine (`"sqlite"` single-process vs `"postgres"` multi-replica). */
  readonly storeKind: "sqlite" | "postgres";
  /** SM8b, SM11 (Format 19): reads live `gen`, `enabled`, and eligible searchable atoms in one batch before any text leaves the kernel. */
  vecReadEligible(atomIds: readonly Id[]): Promise<VecEligibleResult>;
  /** SM8b, DI14 (Format 19): earliest non-parked `max(updated_at + quietMs, retry_at)` in `vec_queue`, or `null`. */
  vecNextWakeAt(nowMs: number, quietMs?: number): Promise<number | null>;
  /** SM8b (Format 19): pending and parked `vec_queue` counts (called rate-limited when Settings looks). */
  vecQueueCounts(nowMs: number): Promise<VecQueueCounts>;
  /** Format 19: total allocated disk bytes for vector tables and indexes (called rate-limited by Settings while on). */
  vecDiskBytes(): Promise<number>;
  /** SM8b, DI14 (Format 19): fires post-commit only when rows were actually put into `vec_queue` (never fires while meaning is off). */
  onVecQueued(listener: () => void): () => void;
  /** SM9, SM12 (Format 19): deletes up to `limit` (<= 2,000) `atom_vec` rows strictly older than `currentGen` (`gen < currentGen`). */
  vecDrainOldGen(currentGen: number, limit?: number): Promise<{ deleted: number; more: boolean }>;
  /** SM10 (Format 19): prunes ONLY `rows = 0` entries from `vec_state` up to `maxSeq` and advances `store['vec_floor']`. */
  vecPruneFloor(maxSeq: number, limit?: number): Promise<{ pruned: number; floor: number }>;
  /** SM8b (Format 19): claims quiet, due `vec_queue` rows and pushes `retry_at` ahead by `leaseMs` (default 60 s). */
  vecClaimQueue(options: { nowMs: number; quietMs?: number; leaseMs?: number; limit?: number }): Promise<VecQueueItem[]>;
  /** SM8b (Format 19): reschedules a claimed `vec_queue` row if its claim `token` still matches. */
  vecFailQueue(atomId: Id, token: string, nextRetryAtMs: number): Promise<boolean>;
  /** SM8b (Format 19): fills `vec_queue` with up to `limit` (<= 500) unindexed atoms and advances `store['vec_fill_after']` atomically. */
  vecAdvanceBackfill(limit?: number): Promise<VecBackfillResult>;
  onCommit(listener: (paths: readonly string[]) => void): () => void;
  onTypeChange(listener: () => void): () => void;
  onLinkWake(listener: (keys: readonly string[]) => void): () => void;
  onLinkPending(listener: () => void): () => void;
  onLinkSweepNeeded(listener: () => void): () => void;
  sweepPending(): Promise<string[]>;
  sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }>;
  sweep(): Promise<number>;
  exportSnapshot(
    onHeader: (meta: ExportMeta, tx: ReadTx) => void | Promise<void>,
    onAtom: (row: ExportRow, tx: ReadTx) => void | Promise<void>,
    onLink?: (row: ExportLinkRow, tx: ReadTx) => void | Promise<void>,
  ): Promise<void>;
  importSnapshot(input: ImportOptions): Promise<{ atoms: number; links: number }>;
  /** CL5: runs server startup steps under PostgreSQL's `UPGRADE_LOCK_KEY` (direct passthrough on SQLite). */
  withUpgradeLock<T>(work: () => Promise<T>, options?: { seconds?: number }): Promise<T>;
  /** CL14: fast read-only probe confirming the store answers with `format <= FORMAT`. */
  ping(): Promise<boolean>;
  /** SQLite diagnostic pragma (throws `store.unsupported` on PostgreSQL). */
  pragma(name: "synchronous" | "fullfsync" | "journal_mode" | "user_version" | "busy_timeout"): unknown;
  /** ST13 / CL1: lets go of the store; refuses while any transaction or reading is active. */
  close(): Promise<void>;
}

/** CL1: opens either a SQLite store (file path or `:memory:`) or a PostgreSQL 16+ store (`postgres://`/`postgresql://`). */
export const Kernel = {
  async open(file = ":memory:", options?: StoreOptions): Promise<Kernel> {
    if (typeof file === "string" && isPostgresUrl(file)) {
      return await PostgresKernel.open(file, options);
    }
    return await SqliteKernel.open(file, options);
  },
};

/** Per-outermost-write-transaction mutable state, snapshotted in O(1) across nested savepoints. */
interface WriteState {
  by: Maker | null;
  committedPaths: string[];
  typesTouched: boolean;
  linkWakeKeys: string[];
  linkPendingAdded: boolean;
  linkSweepNeeded: boolean;
  /** SC12: append-only log of atom ids whose `name_text` row needs syncing at commit (O(1) savepoint rollback). */
  textOps: Id[];
  /** SR5, SR7: append-only log of atom ids whose `atom_text` row needs syncing in last-written order (O(1) savepoint rollback). */
  bodyOps: Id[];
  /** SM8b (Format 19): append-only log of atom ids to enqueue into `vec_queue` at commit (O(1) savepoint rollback). */
  vecOps: Id[];
  /** SM8b (Format 19): set true when a write tx actually enqueues rows into `vec_queue` (fires `onVecQueued` post-commit). */
  vecQueued: boolean;
  /** ST19: whether this write tx has already checked `store['sorting']` against `SORTING`. */
  sortingChecked: boolean;
}

/** Transaction/reading handle context carried through `AsyncLocalStorage` (CL1, ST18, C7). */
interface TxContext {
  readonly owner: Kernel;
  readonly parent: TxContext | null;
  readonly kind: "read" | "write";
  readonly inWrite: boolean;
  readonly writeState: WriteState | null;
  active: boolean;
  subLocked: boolean;
  subWaiters: Array<() => void>;
}

/** What the roots are children of, where the store needs a value. Also what every name comes after. */
const ROOTS = "";

/** T14: how many a read of the types asks for: a whole number from 1 to 1,000, the most a count may say (T7). */
export const TYPE_READS_AT_MOST = 1000;
function counted(n: unknown, most: number = TYPE_READS_AT_MOST): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > most) throw new AtomError("input.invalid", `a whole number from 1 to ${most}`);
  return n;
}
/** T14: how many the two counts (`ofTypeAtLeast`, `childrenOfTypeAtLeast`) may be asked for: as many runs as an Atom keeps at most (RN14). */
export const COUNTED_AT_MOST = 100_000;

/**
 * W23: how many atoms with a grant list of their own one answer of `listsBelow` / remove check looks at.
 */
export const LOOK_AT_MOST = 10_000;
/**
 * P11, SR11, FL12: how many atoms one answer of `childrenAs`, `childrenAsLight`, or `subtreeAs`
 * looks at, and how many closed permission answers or non-visible rows a search or walk looks at.
 */
export const LIST_LOOK_AT_MOST = 2_000;

/**
 * P14: how many grants to groups one answer of `childrenAs` or `subtreeAs` asks at most. A folder whose
 * children have long grant lists of their own gets short pages, not an answer that takes
 * as long as all of those lists together. A list is asked whole or not at all, so the
 * number is never passed: a list that does not fit into what is left is for the next answer.
 */
export const ASK_AT_MOST = 10_000;

/** How many atoms are read whole at a time for a page of what a user may see. */
const WHOLE_AT_A_TIME = 16;

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
/**
 * P17: the folders a permission is read from, found by their urns, where the seed puts them:
 * directly under the root `system`. They keep their urn, name, type, system mark and place,
 * and are not removed; nor is what they lie in moved or removed. Another atom in their
 * place would decide who may do what.
 */
const KEPT = ["rbac", "roles", "groups", "permissions"];
const SYSTEM = "system";

/** P16: the types of what says who may do what. An atom is made one of these, and stays it, where it was made. */
const FIXED = new Set([GRANT_LIST, GRANT_TO_USER, "atom.rbac.group"]);

const GRANT_TO_GROUP = "atom.rbac.group";

const inSubtree = (n: number) => `(path = ?${n} or (path >= ?${n + 1} and path < ?${n + 2}))`;

/**
 * Every statement the kernel runs. Each is one search in an index: a test asks the store
 * for its plan of each and fails when one of them reads the whole table. None of them
 * reads into a doc: what a doc says is read in code, where a doc that the store's own
 * reader of JSON would refuse cannot stop a question.
 */
export const STATEMENTS = {
  format: "PRAGMA user_version",
  get: "select * from atom where id = ?",
  place: "select id, parent_id, path, name, type, system from atom where id = ?",
  child: "select * from atom where coalesce(parent_id, '') = ? and name = ?",
  // H14: the children of ?1 whose `(sort_key, name)` come after (?2, ?3), in order.
  children: "select * from atom where coalesce(parent_id, '') = ?1 and (sort_key, name) > (?2, ?3) order by sort_key, name limit ?4",
  // H14: same, resuming from the stored `sort_key` of ?2 (falling back to computed ?3 if deleted/renamed).
  childrenFrom:
    "select * from atom where coalesce(parent_id, '') = ?1 and (sort_key, name) > (coalesce((select sort_key from atom where coalesce(parent_id, '') = ?1 and name = ?2), ?3), ?2) order by sort_key, name limit ?4",
  // Plain name order, without docs: kept for `placesOfChildren` and `scanPlacesAs` `hasChildren` probing.
  look: "select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  // H14, P11: ordered without docs (selecting `sort_key` internally only for in-call continuation).
  lookByOrder:
    "select id, parent_id, path, name, type, system, sort_key from atom where coalesce(parent_id, '') = ?1 and (sort_key, name) > (?2, ?3) order by sort_key, name limit ?4",
  lookByOrderFrom:
    "select id, parent_id, path, name, type, system, sort_key from atom where coalesce(parent_id, '') = ?1 and (sort_key, name) > (coalesce((select sort_key from atom where coalesce(parent_id, '') = ?1 and name = ?2), ?3), ?2) order by sort_key, name limit ?4",
  // The same for a subtree: the paths after ?1 and before ?2, without their docs. P20.
  lookBelow: "select id, parent_id, path, name, type, system from atom where path > ?1 and path < ?2 order by path limit ?3",
  // FL12, ST9: inclusive-lower subtree place scan on atom_ix_path after skipping hidden/excluded ranges.
  lookBelowFrom: "select id, parent_id, path, name, type, system from atom where path >= ?1 and path < ?2 order by path limit ?3",
  // H16: the paths after ?1 and before ?2, in their order. Everything below an atom is such a range.
  range: "select * from atom where path > ?1 and path < ?2 order by path limit ?3",
  // The atoms whose ids are in the JSON array ?1.
  byIds: "select * from atom where id in (select value from json_each(?1))",
  // #297: lightweight atom columns without doc or config.
  lightByIds: LIGHT_ATOM_SQL_SQLITE,
  byUrn: "select * from atom where urn = ?",
  placeByUrn: "select id, parent_id, path, name, type, system from atom where urn = ?",
  childPlace: "select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name = ?2",
  insert: `insert into atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
           values ($id, $parent_id, $path, $name, $sort_key, $type, $system, $doc, $config, $urn, $revision, $created_at, $updated_at, $created_by, $updated_by, $created_via, $updated_via, $text_by, $text_via)`,
  write: "update atom set name = ?, sort_key = ?, type = ?, system = ?, doc = ?, config = ?, urn = ?, revision = ?, updated_at = ?, updated_by = ?, updated_via = ?, text_by = ?, text_via = ? where id = ?",
  reparent: "update atom set parent_id = ?, revision = ?, updated_at = ?, updated_by = ?, updated_via = ? where id = ?",
  // H7: the new path of the moved atom, then what followed the old one.
  repath: `update atom set path = ?1 || substr(path, ?2) where ${inSubtree(3)}`,
  count: `select count(*) as n from atom where ${inSubtree(1)}`,
  // H17: how many separators the longest path of a subtree has.
  deepest: `select max(length(path) - length(replace(path, '${SEPARATOR}', ''))) as n from atom where ${inSubtree(1)}`,
  delete: `delete from atom where ${inSubtree(1)}`,
  // P9: the grant lists (children of the rbac folder ?1) of the atoms of a subtree.
  listsOf: `select path from atom where coalesce(parent_id, '') = ?1 and name in (select id from atom where ${inSubtree(2)})`,
  // The grant lists (children of the rbac folder ?1) of the atoms whose ids are in the JSON array ?2.
  listsFor: `select id, name from atom
             where coalesce(parent_id, '') = ?1 and type = 'atom.rbac' and name in (select value from json_each(?2))`,
  // P2, P3, P12, P13. A permission is answered with these, step by step in #holds: the
  // grant a list has for a name, the names of the grants to groups of a list, the child
  // of a group that holds its members, whether a parent has a child of a name and a type.
  // Each is one search. Written as one statement with joins, the same rule was planned by
  // the store as a read of the whole index, and a question took longer the larger the store was.
  // The grant of the type ?2 that a list has for the name ?3. Found by its type, so that
  // the doc that is read is a grant's, which is small (P15), whatever else lies in the list.
  grant: "select doc from atom indexed by atom_ix_kind where coalesce(parent_id, '') = ?1 and type = ?2 and name = ?3",
  // Only the names: read from the index alone, whatever the grants hold.
  grantsOfKind: "select name from atom where coalesce(parent_id, '') = ?1 and type = ?2 order by name limit ?3",
  // P13: the child of ?1 of the type ?2 that has ?3 others of that type before it, when there are so many.
  nthOfKind: "select name from atom where coalesce(parent_id, '') = ?1 and type = ?2 order by name limit 1 offset ?3",
  nthOfType: "select 1 as one from atom indexed by atom_ix_type_id where type = ?1 limit 1 offset ?2",
  nextChildType: "select type from atom indexed by atom_ix_kind where coalesce(parent_id, '') = ?1 and type > ?2 order by type limit 1",
  // H20: the names of the children of ?1 after ?2, in their order, read from the index of names alone.
  names: "select name from atom indexed by atom_ix_sibling where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  kid: "select id, type from atom where coalesce(parent_id, '') = ? and name = ?",
  has: "select 1 as yes from atom where coalesce(parent_id, '') = ? and name = ? and type = ?",
  setting: "select value from store where name = ?",
  clearStaleSorting: "delete from store where name = 'sorting' and value <> ?",
  // ST2: the fingerprint of the key of the installation, which a server keeps here (A45).
  fingerprint: "select value from store where name = 'key_fingerprint'",
  setFingerprint: "insert into store (name, value) values ('key_fingerprint', ?1) on conflict (name) do update set value = excluded.value",
  // ST2, SU2: the revision of the seed the store has, which a server keeps here.
  seedRevision: "select value from store where name = 'seed_revision'",
  setSeedRevision: "insert into store (name, value) values ('seed_revision', ?1) on conflict (name) do update set value = excluded.value",
  // C1, C2: what the record says of one operation that held.
  record: `insert into change (kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms, for_user, allowed_by)
           values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
  // C6: the changes whose number is at or below ?1 are not kept.
  forget: "delete from change where number <= ?1",
  // C7: the changes after ?1, in the order of their numbers.
  changesAfter: "select * from change where number > ?1 order by number limit ?2",
  // AG9, AG10: reverse primary-key search for the newest change touching a subtree (1 query, zero SCAN/TEMP B-TREE).
  subtreeNewestChange: "select number from change where number < ?1 and (path = ?2 or (path >= ?3 and path < ?4) or from_path = ?2 or (from_path >= ?3 and from_path < ?4)) order by number desc limit 1",
  // AG9, AG10: bounded covering-index scan of descendants below a path.
  subtreeBelow: "select 1 as one from atom where path >= ?1 and path < ?2 limit ?3",
  lastChange: "select max(number) as n from change",
  // C7: the oldest change the record keeps.
  firstChange: "select min(number) as n from change",
  // P22: the atoms of a subtree that have a grant list of their own: the names of the lists under ?1, at most ?5.
  listedBelow: `select name from atom where coalesce(parent_id, '') = ?1 and type = 'atom.rbac' and name in (select id from atom where ${inSubtree(2)}) order by name limit ?5`,
  // SC12, SR1, SR2: what finds an atom by its name, written with the name, removed with the atom.
  nameKeyPut: "insert or ignore into name_key (word, key, id) values (?1, ?2, ?3)",
  nameTextPut: "insert into name_text (name, plain) values (?1, ?2)",
  nameRowPut: "insert into name_row (id, row) values (?1, ?2)",
  nameRowOf: "select row from name_row where id = ?1",
  nameKeyDrop: "delete from name_key where word = ?1 and key = ?2 and id = ?3",
  nameTextDrop: "delete from name_text where rowid = ?1",
  nameRowDrop: "delete from name_row where id = ?1",
  nameDelPut: "insert or ignore into name_del (del, id) values (?1, ?2)",
  nameDelDrop: "delete from name_del where del = ?1 and id = ?2",
  // SR5: the word table of atoms' text, its row map, and per-type fingerprints.
  atomTextPut: "insert into atom_text (body) values (?1)",
  atomTextDrop: "delete from atom_text where rowid = ?1",
  atomTextRowPut: "insert into atom_text_row (id, row) values (?1, ?2)",
  atomTextRowOf: "select row from atom_text_row where id = ?1",
  atomTextRowDrop: "delete from atom_text_row where id = ?1",
  bodyTextedBelow: `select id from atom_text_row where id in (select id from atom where ${inSubtree(1)})`,
  bodyOf: "select id, path, type, doc, urn from atom where id = ?1",
  typeChild: "select id, name, type, doc, urn from atom indexed by atom_ix_kind where coalesce(parent_id, '') = ?1 and type = 'atom.type' and name = ?2",
  typeChildren: "select id, name, type, doc, urn from atom indexed by atom_ix_kind where coalesce(parent_id, '') = ?1 and type = 'atom.type' and name > ?2 order by name limit ?3",
  typeSearchGet: "select fingerprint from type_search where type = ?1",
  typeSearchPut: "insert into type_search (type, fingerprint) values (?1, ?2) on conflict (type) do update set fingerprint = excluded.fingerprint",
  typeSearchDrop: "delete from type_search where type = ?1",
  typeSearchList: "select type, fingerprint from type_search where type > ?1 order by type limit ?2",
  sweepSlice: "select id, revision, path, urn, doc, updated_at from atom indexed by atom_ix_type_at where type = ?1 and (updated_at, id) > (?2, ?3) order by updated_at asc, id asc limit ?4",
  sweepCheck: "select revision, path, urn, type from atom where id = ?1",
  // SR13: two-statement text lookup for places and small-folder `first_in` searches so the
  // asker's text rows are always read before walking the word index.
  atomTextRowsByIds: "select id, row from atom_text_row where id in (select value from json_each($ids))",
  docBytesByIds: "select id, octet_length(doc) as bytes from atom where id in (select value from json_each($ids))",
  atomsByIds:
    "select id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via from atom where id in (select value from json_each($ids))",
  findTextByRows:
    "select value as row from json_each($rows) where +value in (select rowid from atom_text where atom_text match $q) order by value desc limit $n",
  findTextByRowsUnordered:
    "select value as row from json_each($rows) where +value in (select rowid from atom_text where atom_text match $q)",
  nameIndex: "select value from store where name = 'name_index'",
  // SC12: the ids below an atom whose names are in the full-text table, to take them out of it.
  textedBelow: `select id from name_row where id in (select id from atom where ${inSubtree(1)})`,
  // SC12: what the full-text table is written from, for one atom.
  nameOf: "select id, path, name, urn from atom where id = ?1",
  // SC9, SC10: what a search looks at of an atom it read: no doc.
  seen: "select id, parent_id, path, name, type, system, updated_at from atom where id = ?1",
  // SC12: the names of an atom and of what is below it, to put them into the index.
  subtreeNames: `select id, path, name, urn from atom where ${inSubtree(1)}`,
  setNameIndex: "insert into store (name, value) values ('name_index', ?1) on conflict (name) do update set value = excluded.value",
  // CL6 (ST8): keyset-paginated export in strict parent-before-child UTF-8 path order, and empty-store checks.
  exportBatch:
    "select id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via from atom where path > ?1 order by path limit ?2",
  // GR1 (ST8): keyset-paginated `'link'` edge export in PK order.
  exportLinksBatch:
    "select from_id, anchor_key, to_id from atom_edge where kind = 'link' and (from_id, kind, anchor_key, to_id) > (?1, 'link', ?2, ?3) order by from_id, kind, anchor_key, to_id limit ?4",
  insertLinkEdgeIgnored:
    "insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', ?2, ?3, 1) on conflict do nothing",
  atomDocsByIds:
    "select id, path, doc from atom where id in (select value from json_each(?1))",
  anyAtom: "select 1 as one from atom indexed by atom_ix_path where path > '' limit 1",
  anyChange: "select 1 as one from change where number > 0 limit 1",
} as const;

interface FileWriteWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface FileWriteLock {
  locked: boolean;
  readonly waiters: FileWriteWaiter[];
  refs: number;
}

/**
 * In-process async write locks keyed by canonical SQLite file path.
 * Prevents two `Kernel` instances in the same JS process from deadlocking when one holds
 * `BEGIN IMMEDIATE` across an `await` and the other calls synchronous `BEGIN IMMEDIATE`
 * (which would otherwise block the single JS event loop inside SQLite's C `busy_timeout`).
 */
const FILE_WRITE_LOCKS = new Map<string, FileWriteLock>();

function canonicalFileKey(file: string): string | null {
  if (file === ":memory:") return null;
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
}

function retainFileWriteLock(key: string | null): FileWriteLock | null {
  if (key === null) return null;
  let lock = FILE_WRITE_LOCKS.get(key);
  if (lock === undefined) {
    lock = { locked: false, waiters: [], refs: 0 };
    FILE_WRITE_LOCKS.set(key, lock);
  }
  lock.refs++;
  return lock;
}

function releaseFileWriteLockRef(key: string | null, lock: FileWriteLock | null): void {
  if (key === null || lock === null) return;
  lock.refs--;
  if (lock.refs <= 0 && !lock.locked && lock.waiters.length === 0) {
    FILE_WRITE_LOCKS.delete(key);
  }
}

export class SqliteKernel implements Kernel {
  readonly kind = "sqlite" as const;
  readonly ephemeral: EphemeralBackend | null = null;
  readonly processState: ProcessStateBackend | null = null;
  readonly agentRate: AgentRateBackend | null = null;
  /** Where the copy of the store went, when opening it meant an upgrade. */
  readonly copy: string | null;
  readonly #db: Database;
  readonly #format: number;
  readonly #marks: Marks;
  readonly #als = new AsyncLocalStorage<TxContext>();
  readonly #fileKey: string | null;
  readonly #fileWriteLock: FileWriteLock | null;
  readonly #waitMs: number;
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;
  /** In-process async mutex serializing SQLite transactions on this connection. */
  #locked = false;
  readonly #waiters: Array<() => void> = [];
  /** ST13: number of active outermost transactions/readings. */
  #activeTx = 0;
  /** Monotonic sequence for nested SQLite savepoint names. */
  #spSeq = 0;
  /** C6: how many changes the record keeps. */
  readonly #remembers: number;
  /** LV9: listeners notified after an outermost write transaction that recorded a change commits. */
  readonly #onCommit = new Set<(paths: readonly string[]) => void>();
  /** SR5: listeners notified after an outermost write transaction that touched a type commits. */
  readonly #onTypeChange = new Set<() => void>();
  /** GR2 (d3b): listeners notified after an outermost write transaction enqueues `link_wake` rows. */
  readonly #onLinkWake = new Set<(keys: readonly string[]) => void>();
  /** GR2 (d4): listeners notified after an outermost write transaction adds `atom_link_pending` rows. */
  readonly #onLinkPending = new Set<() => void>();
  /** GR3 (d4): listeners notified after an outermost write transaction marks the link sweep needed. */
  readonly #onLinkSweepNeeded = new Set<() => void>();
  /** SM8b (Format 19): listeners notified after an outermost write transaction enqueues rows into `vec_queue`. */
  readonly #onVecQueued = new Set<() => void>();
  readonly storeKind = "sqlite" as const;
  /** SR5: in-memory cursor for chunked sweeping of a type whose search paths changed. */
  #sweepCursor: SqliteSweepCursor | null = null;

  readonly #beginDeferred: Statement<unknown, []>;
  readonly #beginImmediate: Statement<unknown, []>;
  readonly #commit: Statement<unknown, []>;
  readonly #rollback: Statement<unknown, []>;
  readonly #opSavepoint: Statement<unknown, []>;
  readonly #opRelease: Statement<unknown, []>;
  readonly #opRollback: Statement<unknown, []>;
  readonly #exportBatch: Statement<Row, [string, number]>;
  readonly #exportLinksBatch: Statement<{ from_id: string; anchor_key: string; to_id: string }, [string, string, string, number]>;
  readonly #insertLinkEdgeIgnored: Statement<unknown, [string, string, string]>;
  readonly #atomDocsByIds: Statement<{ id: string; path: string; doc: string }, [string]>;
  readonly #anyAtom: Statement<{ one: number }, []>;
  readonly #anyChange: Statement<{ one: number }, []>;

  readonly #formatNow: Statement<{ user_version: number }, []>;
  readonly #get: Statement<Row, [string]>;
  readonly #place: Statement<Place, [string]>;
  readonly #child: Statement<Row, [string, string]>;
  readonly #children: Statement<Row, [string, string, string, number]>;
  readonly #childrenFrom: Statement<Row, [string, string, string, number]>;
  readonly #look: Statement<Place, [string, string, number]>;
  readonly #lookByOrder: Statement<OrderedPlace, [string, string, string, number]>;
  readonly #lookByOrderFrom: Statement<OrderedPlace, [string, string, string, number]>;
  readonly #lookBelow: Statement<Place, [string, string, number]>;
  readonly #lookBelowFrom: Statement<Place, [string, string, number]>;
  readonly #range: Statement<Row, [string, string, number]>;
  readonly #byIds: Statement<Row, [string]>;
  readonly #lightByIds: Statement<
    {
      id: string;
      parent_id: string | null;
      path: string;
      name: string;
      type: string;
      system: number;
      urn: string | null;
      updated_at: string;
      updated_by: string | null;
      updated_via: string | null;
    },
    [string]
  >;
  readonly #byUrn: Statement<Row, [string]>;
  readonly #placeByUrn: Statement<Place, [string]>;
  readonly #childPlace: Statement<Place, [string, string]>;
  readonly #insert: Statement<unknown, [Row & { sort_key: string }]>;
  readonly #write: Statement<unknown, [string, string, string, number, string, string | null, string | null, number, string, string | null, string | null, string | null, string | null, string]>;
  readonly #reparent: Statement<unknown, [string | null, number, string, string | null, string | null, string]>;
  readonly #repath: Statement<unknown, [string, number, string, string, string]>;
  readonly #count: Statement<{ n: number }, [string, string, string]>;
  readonly #deepest: Statement<{ n: number | null }, [string, string, string]>;
  readonly #delete: Statement<unknown, [string, string, string]>;
  readonly #listsOf: Statement<{ path: string }, [string, string, string, string]>;
  readonly #listedBelow: Statement<{ name: string }, [string, string, string, string, number]>;
  readonly #fingerprint: Statement<{ value: string }, []>;
  readonly #clearStaleSorting: Statement<unknown, [string]>;
  readonly #setFingerprint: Statement<unknown, [string]>;
  readonly #seedRevision: Statement<{ value: string }, []>;
  readonly #setSeedRevision: Statement<unknown, [string]>;
  readonly #listsFor: Statement<{ id: string; name: string }, [string, string]>;
  readonly #grant: Statement<{ doc: string }, [string, string, string]>;
  readonly #grantsOfKind: Statement<{ name: string }, [string, string, number]>;
  readonly #nthOfKind: Statement<{ name: string }, [string, string, number]>;
  readonly #nthOfType: Statement<{ one: number }, [string, number]>;
  readonly #nextChildType: Statement<{ type: string }, [string, string]>;
  readonly #names: Statement<{ name: string }, [string, string, number]>;
  readonly #kid: Statement<{ id: string; type: string }, [string, string]>;
  readonly #has: Statement<{ yes: number }, [string, string, string]>;
  readonly #record: Statement<unknown, Recorded>;
  readonly #forget: Statement<unknown, [number]>;
  readonly #changesAfter: Statement<ChangeRow, [number, number]>;
  readonly #subtreeNewestChange: Statement<{ number: number }, [number, string, string, string]>;
  readonly #subtreeBelow: Statement<{ one: number }, [string, string, number]>;
  readonly #lastChange: Statement<{ n: number | null }, []>;
  readonly #firstChange: Statement<{ n: number | null }, []>;
  readonly #nameKeyPut: Statement<unknown, [number, string, string]>;
  readonly #nameTextPut: Statement<unknown, [string, string]>;
  readonly #nameRowPut: Statement<unknown, [string, number]>;
  readonly #nameRowOf: Statement<{ row: number }, [string]>;
  readonly #nameKeyDrop: Statement<unknown, [number, string, string]>;
  readonly #nameTextDrop: Statement<unknown, [number]>;
  readonly #nameRowDrop: Statement<unknown, [string]>;
  readonly #nameDelPut: Statement<unknown, [string, string]>;
  readonly #nameDelDrop: Statement<unknown, [string, string]>;
  readonly #atomTextPut: Statement<unknown, [string]>;
  readonly #atomTextDrop: Statement<unknown, [number]>;
  readonly #atomTextRowPut: Statement<unknown, [string, number]>;
  readonly #atomTextRowOf: Statement<{ row: number }, [string]>;
  readonly #atomTextRowDrop: Statement<unknown, [string]>;
  readonly #bodyTextedBelow: Statement<{ id: string }, [string, string, string]>;
  readonly #bodyOf: Statement<{ id: string; path: string; type: string; doc: string; urn: string | null }, [string]>;
  readonly #typeChild: Statement<{ id: string; name: string; type: string; doc: string; urn: string | null }, [string, string]>;
  readonly #typeChildren: Statement<{ id: string; name: string; type: string; doc: string; urn: string | null }, [string, string, number]>;
  readonly #typeSearchGet: Statement<{ fingerprint: string }, [string]>;
  readonly #typeSearchPut: Statement<unknown, [string, string]>;
  readonly #typeSearchDrop: Statement<unknown, [string]>;
  readonly #typeSearchList: Statement<{ type: string; fingerprint: string }, [string, number]>;
  readonly #sweepSlice: Statement<{ id: string; revision: number; path: string; urn: string | null; doc: string; updated_at: string }, [string, string, string, number]>;
  readonly #sweepCheck: Statement<{ revision: number; path: string; urn: string | null; type: string }, [string]>;
  readonly #nameIndexNow: Statement<{ value: string }, []>;
  readonly #textedBelow: Statement<{ id: string }, [string, string, string]>;
  readonly #nameOf: Statement<{ id: string; path: string; name: string; urn: string | null }, [string]>;
  readonly #seen: Statement<Place & { updated_at: string }, [string]>;
  /** SC12: the list of folders kept out of the index of names as the store has it, and the text it was read from. */
  #listRead: { text: string | null; list: readonly string[] } = { text: null, list: [] };
  readonly #subtreeNames: Statement<{ id: string; path: string; name: string; urn: string | null }, [string, string, string]>;
  /** SC12: the urns of the folders whose atoms are not in the index of names, as the store keeps them. */
  #unindexed: readonly string[] = [];

  constructor(
    db: Database,
    format: number,
    copy: string | null = null,
    kept: number = CHANGES_KEPT,
    unindexed?: readonly string[],
    file = ":memory:",
    waitMs = 5000,
  ) {
    if (!Number.isInteger(kept) || kept < 1) throw new AtomError("input.invalid", "kept: a whole number, 1 or more");
    this.#db = db;
    this.#format = format;
    this.#remembers = kept;
    this.copy = copy;
    this.#fileKey = canonicalFileKey(file);
    this.#waitMs = waitMs === Infinity ? Infinity : Math.min(Math.trunc(waitMs), 2 ** 31 - 1);

    this.#beginDeferred = db.prepare("BEGIN DEFERRED");
    this.#beginImmediate = db.prepare("BEGIN IMMEDIATE");
    this.#commit = db.prepare("COMMIT");
    this.#rollback = db.prepare("ROLLBACK");
    this.#opSavepoint = db.prepare("SAVEPOINT _op");
    this.#opRelease = db.prepare("RELEASE SAVEPOINT _op");
    this.#opRollback = db.prepare("ROLLBACK TO SAVEPOINT _op");
    this.#exportBatch = db.prepare(STATEMENTS.exportBatch);
    this.#exportLinksBatch = db.prepare(STATEMENTS.exportLinksBatch);
    this.#insertLinkEdgeIgnored = db.prepare(STATEMENTS.insertLinkEdgeIgnored);
    this.#atomDocsByIds = db.prepare(STATEMENTS.atomDocsByIds);
    this.#anyAtom = db.prepare(STATEMENTS.anyAtom);
    this.#anyChange = db.prepare(STATEMENTS.anyChange);

    this.#formatNow = db.prepare(STATEMENTS.format);
    this.#get = db.prepare(STATEMENTS.get);
    this.#place = db.prepare(STATEMENTS.place);
    this.#child = db.prepare(STATEMENTS.child);
    this.#children = db.prepare(STATEMENTS.children);
    this.#childrenFrom = db.prepare(STATEMENTS.childrenFrom);
    this.#look = db.prepare(STATEMENTS.look);
    this.#lookByOrder = db.prepare(STATEMENTS.lookByOrder);
    this.#lookByOrderFrom = db.prepare(STATEMENTS.lookByOrderFrom);
    this.#lookBelow = db.prepare(STATEMENTS.lookBelow);
    this.#lookBelowFrom = db.prepare(STATEMENTS.lookBelowFrom);
    this.#range = db.prepare(STATEMENTS.range);
    this.#byIds = db.prepare(STATEMENTS.byIds);
    this.#lightByIds = db.prepare(STATEMENTS.lightByIds);
    this.#byUrn = db.prepare(STATEMENTS.byUrn);
    this.#placeByUrn = db.prepare(STATEMENTS.placeByUrn);
    this.#childPlace = db.prepare(STATEMENTS.childPlace);
    this.#insert = db.prepare(STATEMENTS.insert);
    this.#write = db.prepare(STATEMENTS.write);
    this.#reparent = db.prepare(STATEMENTS.reparent);
    this.#repath = db.prepare(STATEMENTS.repath);
    this.#count = db.prepare(STATEMENTS.count);
    this.#deepest = db.prepare(STATEMENTS.deepest);
    this.#delete = db.prepare(STATEMENTS.delete);
    this.#listsOf = db.prepare(STATEMENTS.listsOf);
    this.#listedBelow = db.prepare(STATEMENTS.listedBelow);
    this.#fingerprint = db.prepare(STATEMENTS.fingerprint);
    this.#clearStaleSorting = db.prepare(STATEMENTS.clearStaleSorting);
    this.#setFingerprint = db.prepare(STATEMENTS.setFingerprint);
    this.#seedRevision = db.prepare(STATEMENTS.seedRevision);
    this.#setSeedRevision = db.prepare(STATEMENTS.setSeedRevision);
    this.#listsFor = db.prepare(STATEMENTS.listsFor);
    this.#grant = db.prepare(STATEMENTS.grant);
    this.#grantsOfKind = db.prepare(STATEMENTS.grantsOfKind);
    this.#nthOfKind = db.prepare(STATEMENTS.nthOfKind);
    this.#nthOfType = db.prepare(STATEMENTS.nthOfType);
    this.#nextChildType = db.prepare(STATEMENTS.nextChildType);
    this.#names = db.prepare(STATEMENTS.names);
    this.#kid = db.prepare(STATEMENTS.kid);
    this.#has = db.prepare(STATEMENTS.has);
    this.#record = db.prepare(STATEMENTS.record);
    this.#forget = db.prepare(STATEMENTS.forget);
    this.#changesAfter = db.prepare(STATEMENTS.changesAfter);
    this.#subtreeNewestChange = db.prepare(STATEMENTS.subtreeNewestChange);
    this.#subtreeBelow = db.prepare(STATEMENTS.subtreeBelow);
    this.#lastChange = db.prepare(STATEMENTS.lastChange);
    this.#firstChange = db.prepare(STATEMENTS.firstChange);
    this.#nameKeyPut = db.prepare(STATEMENTS.nameKeyPut);
    this.#nameTextPut = db.prepare(STATEMENTS.nameTextPut);
    this.#nameRowPut = db.prepare(STATEMENTS.nameRowPut);
    this.#nameRowOf = db.prepare(STATEMENTS.nameRowOf);
    this.#nameKeyDrop = db.prepare(STATEMENTS.nameKeyDrop);
    this.#nameTextDrop = db.prepare(STATEMENTS.nameTextDrop);
    this.#nameRowDrop = db.prepare(STATEMENTS.nameRowDrop);
    this.#nameDelPut = db.prepare(STATEMENTS.nameDelPut);
    this.#nameDelDrop = db.prepare(STATEMENTS.nameDelDrop);
    this.#atomTextPut = db.prepare(STATEMENTS.atomTextPut);
    this.#atomTextDrop = db.prepare(STATEMENTS.atomTextDrop);
    this.#atomTextRowPut = db.prepare(STATEMENTS.atomTextRowPut);
    this.#atomTextRowOf = db.prepare(STATEMENTS.atomTextRowOf);
    this.#atomTextRowDrop = db.prepare(STATEMENTS.atomTextRowDrop);
    this.#bodyTextedBelow = db.prepare(STATEMENTS.bodyTextedBelow);
    this.#bodyOf = db.prepare(STATEMENTS.bodyOf);
    this.#typeChild = db.prepare(STATEMENTS.typeChild);
    this.#typeChildren = db.prepare(STATEMENTS.typeChildren);
    this.#typeSearchGet = db.prepare(STATEMENTS.typeSearchGet);
    this.#typeSearchPut = db.prepare(STATEMENTS.typeSearchPut);
    this.#typeSearchDrop = db.prepare(STATEMENTS.typeSearchDrop);
    this.#typeSearchList = db.prepare(STATEMENTS.typeSearchList);
    this.#sweepSlice = db.prepare(STATEMENTS.sweepSlice);
    this.#sweepCheck = db.prepare(STATEMENTS.sweepCheck);
    this.#subtreeNames = db.prepare(STATEMENTS.subtreeNames);
    this.#textedBelow = db.prepare(STATEMENTS.textedBelow);
    this.#nameIndexNow = db.prepare(STATEMENTS.nameIndex);
    this.#nameOf = db.prepare(STATEMENTS.nameOf);
    this.#seen = db.prepare(STATEMENTS.seen);

    const key = db.prepare<{ value: string }, [string]>(STATEMENTS.setting).get("mark_key");
    if (!key) throw new AtomError("store.failed", "the store has no key for its marks");
    this.#marks = new Marks(key.value);
    this.#settleSorting();
    this.#settleNames(unindexed);
    this.#fileWriteLock = retainFileWriteLock(this.#fileKey);
  }

  /** Opens the store in `file`, or a store in memory when no file is given. */
  static async open(file = ":memory:", options?: StoreOptions): Promise<SqliteKernel> {
    const { db, format, copy } = openStore(file, options);
    try {
      return new SqliteKernel(db, format, copy, options?.plan?.kept, options?.unindexed, file, options?.wait ?? 5000);
    } catch (error) {
      db.close(true);
      throw unopened(error, file);
    }
  }

  /** CL5: direct passthrough on SQLite (file locking handles local startup upgrades). */
  async withUpgradeLock<T>(work: () => Promise<T>, _options?: { seconds?: number }): Promise<T> {
    return await work();
  }

  /** CL14: fast read-only probe confirming SQLite answers with `format <= FORMAT`. */
  async ping(): Promise<boolean> {
    if (this.#isClosed) return false;
    try {
      await this.reading(async () => {});
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Runs several operations as one: either all of them hold or none. One inside another
   * is whole in itself: when it fails and the outer one goes on, nothing of it stays.
   * C3: with `by`, the operations in it that say no user are by that one, those of a
   * transaction inside it too, unless it says another. An operation in it cannot say that
   * it is by nobody: what is to be by nobody is written outside it.
   */
  transaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T> {
    return this.#runTransaction(work, by, false, undefined);
  }

  /**
   * VT7: a best-effort transaction that fails immediately with `store.busy` when another
   * connection or in-process transaction holds the write lock (`PRAGMA busy_timeout = 0`),
   * rather than delaying the caller.
   */
  tryTransaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T> {
    return this.#runTransaction(work, by, true, undefined);
  }

  /**
   * Several reads answered from one state of the store, as each read alone is: what one of
   * them says still holds for the next. Takes no lock for writing; inside a transaction it
   * is part of it. For reads only: a write inside it is refused with `input.invalid`, as
   * it could neither wait for another Atom (ST11) nor see what was written since it began.
   */
  reading<T>(work: (tx: ReadTx) => T | Promise<T>): Promise<T> {
    return this.#runReading(work, undefined);
  }

  create(atom: NewAtom, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, ws => this.#createSync(ws, atom, by));
  }

  get(id: Id): Promise<Atom | null> {
    return this.#readOp(undefined, () => this.#getSync(id));
  }

  getMany(ids: readonly Id[]): Promise<Atom[]> {
    return this.#readOp(undefined, () => this.#getManySync(ids));
  }

  child(parent_id: Id | null, name: string): Promise<Atom | null> {
    return this.#readOp(undefined, () => this.#childSync(parent_id, name));
  }

  /** H14, H15. A page of the children of `parent_id`, in H14's order. */
  children(parent_id: Id | null, page?: PageRequest): Promise<Page> {
    return this.#readOp(undefined, () => this.#childrenSync(parent_id, page));
  }

  /** H16. A page of the atom and everything below it: each atom after the one it is in. */
  subtree(id: Id, page?: PageRequest): Promise<Page> {
    return this.#readOp(undefined, () => this.#subtreeSync(id, page));
  }

  /** R8, R11. */
  byUrn(urn: string): Promise<Atom | null> {
    return this.#readOp(undefined, () => this.#byUrnSync(urn));
  }

  update(id: Id, change: AtomChange, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, ws => this.#updateSync(ws, id, change, by));
  }

  move(id: Id, parent_id: Id | null, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, ws => this.#moveSync(ws, id, parent_id, by));
  }

  remove(id: Id, by?: Asked): Promise<number> {
    return this.#writeOp(undefined, ws => this.#removeSync(ws, id, by));
  }

  /**
   * C7. The changes after `after`, in the order of their numbers, at most `limit`; the
   * numbers of the oldest the record keeps and of the newest; and whether the record cannot
   * have given this reader all there was, in which case it is given none.
   */
  changes(after?: number, limit?: number): Promise<Changes> {
    return this.#changesOp(undefined, after, limit);
  }

  /** P21. The atom whose grant list decides for this one: itself, an atom above it, or nothing. */
  governing(atom_id: Id): Promise<Id | null> {
    return this.#readOp(undefined, () => this.#governingPublicSync(atom_id));
  }

  /**
   * P22. The atoms at or below this one that have a grant list of their own: at most `limit`,
   * so who asks for one more than it wants learns whether there are more. Finding them reads
   * the subtree whole, however few are asked for.
   */
  listedBelow(atom_id: Id, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, () => this.#listedBelowSync(atom_id, limit));
  }

  /** T14: whether the store holds at least `n` atoms of this type, read from the index of types up to the nth. */
  ofTypeAtLeast(type: string, n: number): Promise<boolean> {
    return this.#readOp(undefined, () => this.#ofTypeAtLeastSync(type, n));
  }

  /** T14: whether the parent (null: the roots) holds at least `n` children of this type. */
  childrenOfTypeAtLeast(parent_id: Id | null, type: string, n: number): Promise<boolean> {
    return this.#readOp(undefined, () => this.#childrenOfTypeAtLeastSync(parent_id, type, n));
  }

  /** T14: the types of the parent's children (null: the roots), each once, in order, at most `limit`: one search for each. */
  typesOfChildren(parent_id: Id | null, limit: number): Promise<string[]> {
    return this.#readOp(undefined, () => this.#typesOfChildrenSync(parent_id, limit));
  }

  /**
   * H20: the names of the parent's children (null: the roots) alone, by the bytes of their
   * names (not H14's order), those after `after`, at most `limit`: read from the index of names,
   * whatever the children hold.
   */
  namesOfChildren(parent_id: Id | null, limit: number, after?: string): Promise<string[]> {
    return this.#readOp(undefined, () => this.#namesOfChildrenSync(parent_id, limit, after));
  }

  /** ST2, A45. The fingerprint of the key of the installation that a server keeps in the store, when there is one. */
  keyFingerprint(): Promise<string | null> {
    return this.#readOp(undefined, () => this.#keyFingerprintSync());
  }

  /** ST2, A45. */
  setKeyFingerprint(fingerprint: string): Promise<void> {
    return this.#writeOp(undefined, () => this.#setKeyFingerprintSync(fingerprint));
  }

  /** ST2, SU2. The revision of the seed the store has, when there is one. */
  seedRevision(): Promise<number | null> {
    return this.#readOp(undefined, () => this.#seedRevisionSync());
  }

  /** ST2, SU2. */
  setSeedRevision(revision: number): Promise<void> {
    return this.#writeOp(undefined, () => this.#setSeedRevisionSync(revision));
  }

  can(user_id: Id, permission: string, atom_id: Id): Promise<boolean> {
    return this.#readOp(undefined, () => this.#canSync(user_id, permission, atom_id));
  }

  canMany(user_id: Id, permissions: readonly string[], atom_ids: readonly Id[]): Promise<Map<Id, ReadonlySet<string>>> {
    return this.#readOp(undefined, () => this.#canManySync(user_id, permissions, atom_ids));
  }

  /**
   * LV5, LV10: `can` with a shared verdict cache (`user\0list\0permission`) and a P14-style
   * group-grant budget (`asking.left`). Returns `null` when checking the list's group grants
   * would exceed `asking.left`, so the caller can fall back to `reset` instead of blocking.
   */
  canBudgeted(
    user_id: Id,
    permission: string,
    atom_id: Id,
    asking: { left: number },
    cache?: Map<string, boolean>,
  ): Promise<boolean | null> {
    return this.#readOp(undefined, () => this.#canBudgetedSync(user_id, permission, atom_id, asking, cache));
  }

  /** LV3, LV5: an atom's metadata without reading its doc; null where not found. */
  place(id: Id): Promise<Place | null> {
    return this.#readOp(undefined, () => this.#placeSync(id));
  }

  /** #297: fetches atom metadata (without doc/config) for a batch of IDs in one pass. */
  places(ids: readonly Id[]): Promise<Map<Id, Place>> {
    return this.#readOp(undefined, () => this.#placesSync(ids));
  }

  /** LV3, LV5: an atom's metadata by urn without reading its doc; null where not found. */
  placeByUrn(urn: string): Promise<Place | null> {
    return this.#readOp(undefined, () => this.#placeByUrnSync(urn));
  }

  /** AC4: a child's metadata by parent and name without reading its doc; null where not found. */
  childPlace(parent_id: Id | null, name: string): Promise<Place | null> {
    return this.#readOp(undefined, () => this.#childPlaceSync(parent_id, name));
  }

  /** AC4: the metadata of a parent's children (without docs), in byte (`"name"`, default) or H14 (`"sort"`) order after `after`, at most `limit`. */
  placesOfChildren(parent_id: Id | null, limit: number, after?: string, options?: { order?: "name" | "sort" }): Promise<Place[]> {
    return this.#readOp(undefined, () => this.#placesOfChildrenSync(parent_id, limit, after, options));
  }

  scanPlacesAs(user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions): Promise<ScanPlacesResult> {
    return this.#readOp(undefined, () => this.#scanPlacesAsSync(user_id, root_id, options));
  }

  /** AG9, AG10: bounded subtree atom count (default cap 10,000) and newest change number touching it. */
  subtreeSummary(id: Id, limit?: number): Promise<SubtreeSummary | null> {
    return this.#readOp(undefined, () => this.#subtreeSummarySync(id, limit));
  }

  agentTrailUsage(ownerId: Id, nowMs: number, limits?: AgentTrailLimits): Promise<AgentTrailUsage> {
    return this.#readOp(undefined, () => this.#agentTrailUsageSync(ownerId, nowMs, limits));
  }

  listAgentTrail(agentId: Id, nowMs: number, options?: { afterSeq?: number; limit?: number }): Promise<{ entries: AgentTrailEntry[]; nextSeq: number | null }> {
    return this.#readOp(undefined, () => this.#listAgentTrailSync(agentId, nowMs, options));
  }

  listOwnerAgentTrailSince(ownerId: Id, sinceMs: number, nowMs: number, limit?: number): Promise<{ entries: AgentTrailLightEntry[]; truncated: boolean }> {
    return this.#readOp(undefined, () => this.#listOwnerAgentTrailSinceSync(ownerId, sinceMs, nowMs, limit));
  }

  getAgentTrailEntry(agentId: Id, seq: number, nowMs: number): Promise<AgentTrailEntry | null> {
    return this.#readOp(undefined, () => this.#getAgentTrailEntrySync(agentId, seq, nowMs));
  }

  countAgentTrailRevisions(agentId: Id, atomId: Id, afterRevision: number, upToRevision: number): Promise<number> {
    return this.#readOp(undefined, () => this.#countAgentTrailRevisionsSync(agentId, atomId, afterRevision, upToRevision));
  }

  agentTrailCountsByAgent(ownerId: Id | null, nowMs: number): Promise<Map<Id, { count: number; lastAt: string | null }>> {
    return this.#readOp(undefined, () => this.#agentTrailCountsByAgentSync(ownerId, nowMs));
  }

  listAgentReads(agentId: Id, cutoffDay: string): Promise<AgentReadDay[]> {
    return this.#readOp(undefined, () => this.#listAgentReadsSync(agentId, cutoffDay));
  }

  agentReadTotalsByAgent(ownerId: Id | null, cutoffDay: string): Promise<Map<Id, number>> {
    return this.#readOp(undefined, () => this.#agentReadTotalsByAgentSync(ownerId, cutoffDay));
  }

  recordAgentTrail(entry: AgentTrailInput, limits?: AgentTrailLimits): Promise<number> {
    return this.#writeOp(undefined, () => this.#recordAgentTrailSync(entry, limits));
  }

  deleteAgentTrailAndReads(filter: { agentId: Id } | { ownerId: Id }): Promise<void> {
    return this.#writeOp(undefined, () => this.#deleteAgentTrailAndReadsSync(filter));
  }

  subtreeBinStats(atomId: Id, maxAtoms: number, maxBytes: number): Promise<SubtreeBinStats | null> {
    return this.#readOp(undefined, () => this.#subtreeBinStatsSync(atomId, maxAtoms, maxBytes));
  }

  getBinEntry(binId: Id, nowMs: number): Promise<BinEntry | null> {
    return this.#readOp(undefined, () => this.#getBinEntrySync(binId, nowMs));
  }

  listBin(ownerId: Id | null, nowMs: number, page?: PageRequest): Promise<{ entries: BinEntry[]; next: string | null }> {
    return this.#readOp(undefined, () => this.#listBinSync(ownerId, nowMs, page));
  }

  binAtoms(binId: Id): Promise<BinAtomRow[]> {
    return this.#readOp(undefined, () => this.#binAtomsSync(binId));
  }

  binGrants(binId: Id): Promise<BinGrantRow[]> {
    return this.#readOp(undefined, () => this.#binGrantsSync(binId));
  }

  binGrantSnapshot(listedAtomIds: readonly Id[]): Promise<BinGrantRow[]> {
    return this.#readOp(undefined, () => this.#binGrantSnapshotSync(listedAtomIds));
  }

  edgesFrom(fromIds: readonly Id[], kind?: EdgeKind): Promise<EdgeRow[]> {
    return this.#readOp(undefined, () => this.#edgesFromSync(fromIds, kind));
  }

  atomPlacesMeta(ids: readonly Id[]): Promise<Map<Id, PlaceMeta>> {
    return this.#readOp(undefined, () => this.#atomPlacesMetaSync(ids));
  }

  edgesFromBounded(fromId: Id, limit: number, kinds?: readonly EdgeKind[]): Promise<EdgeRow[]> {
    return this.#readOp(undefined, () => this.#edgesFromBoundedSync(fromId, limit, kinds));
  }

  backlinkFromIdsPage(toId: Id, kind: EdgeKind, afterFromId: string, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, () => this.#backlinkFromIdsPageSync(toId, kind, afterFromId, limit));
  }

  supersedesIncomingBatch(targetIds: readonly Id[], capPerTarget = 64, capTotal = 2_000): Promise<SupersedesIncomingBatch> {
    return this.#readOp(undefined, () => this.#supersedesIncomingBatchSync(targetIds, capPerTarget, capTotal));
  }

  supersedesOutgoingPairs(fromIds: readonly Id[], toIds: readonly Id[]): Promise<Set<string>> {
    return this.#readOp(undefined, () => this.#supersedesOutgoingPairsSync(fromIds, toIds));
  }

  tagsOfAtom(atomId: Id): Promise<Array<{ tag_key: string; display: string; source: TagSource }>> {
    return this.#readOp(undefined, () => this.#tagsOfAtomSync(atomId));
  }

  tagsOfAtoms(atomIds: readonly Id[]): Promise<AtomTagRow[]> {
    return this.#readOp(undefined, () => this.#tagsOfAtomsSync(atomIds));
  }

  tagAtomIdsPage(tagKey: string, afterAtomId: string, limit: number, afterSource?: string): Promise<Array<{ atom_id: Id; display: string; source: TagSource }>> {
    return this.#readOp(undefined, () => this.#tagAtomIdsPageSync(tagKey, afterAtomId, limit, afterSource));
  }

  tagKeyPage(opts: { prefix?: string; afterKey: string; afterAtomId: string; afterSource?: string; limit: number }): Promise<AtomTagRow[]> {
    return this.#readOp(undefined, () => this.#tagKeyPageSync(opts));
  }

  markdownTypeNames(): Promise<string[]> {
    return this.#readOp(undefined, () => this.#markdownTypeNamesSync());
  }

  atomIdsByTypesPage(types: readonly string[], afterId: string, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, () => this.#atomIdsByTypesPageSync(types, afterId, limit));
  }

  pendingLinksFrom(fromIds: readonly Id[]): Promise<PendingLinkRow[]> {
    return this.#readOp(undefined, () => this.#pendingLinksFromSync(fromIds));
  }

  pendingLinksExist(pairs: readonly { from_id: Id; key: string }[]): Promise<Set<string>> {
    return this.#readOp(undefined, () => this.#pendingLinksExistSync(pairs));
  }

  binLinks(binId: Id): Promise<BinLinkRow[]> {
    return this.#readOp(undefined, () => this.#binLinksSync(binId));
  }

  placesByUrn(urns: readonly string[]): Promise<Map<string, Place>> {
    return this.#readOp(undefined, () => this.#placesByUrnSync(urns));
  }

  childrenByExactNames(pairs: readonly { parent_id: Id | null; name: string }[]): Promise<Place[]> {
    return this.#readOp(undefined, () => this.#childrenByExactNamesSync(pairs));
  }

  unindexedIds(): Promise<ReadonlySet<Id>> {
    return this.#readOp(undefined, () => this.#unindexedIdsSync());
  }

  childrenByFoldedKeys(parentIds: readonly (Id | null)[], foldedKeys: readonly string[], perKeyLimit: number): Promise<FoldedLookupResult> {
    return this.#readOp(undefined, () => this.#childrenByFoldedKeysSync(parentIds, foldedKeys, perKeyLimit));
  }

  atomsByFoldedKeys(foldedKeys: readonly string[], perKeyLimit: number, totalLimit: number): Promise<FoldedLookupResult> {
    return this.#readOp(undefined, () => this.#atomsByFoldedKeysSync(foldedKeys, perKeyLimit, totalLimit));
  }

  childrenPlacesBounded(parentIds: readonly (Id | null)[], perParentLimit: number, totalLimit: number): Promise<FolderScanResult> {
    return this.#readOp(undefined, () => this.#childrenPlacesBoundedSync(parentIds, perParentLimit, totalLimit));
  }

  textAuthorsByIds(ids: readonly Id[]): Promise<Map<Id, AtomTextAuthorRow>> {
    return this.#readOp(undefined, () => this.#textAuthorsByIdsSync(ids));
  }

  hasLinkWake(skipKeys?: ReadonlySet<string>): Promise<boolean> {
    return this.#readOp(undefined, () => this.#hasLinkWakeSync(skipKeys));
  }

  pendingLinksForKey(key: string, afterFromId: string, limit: number): Promise<{ from_id: Id; doc_bytes: number }[]> {
    return this.#readOp(undefined, () => this.#pendingLinksForKeySync(key, afterFromId, limit));
  }

  linkWakeCursor(afterKey: string, skipKeys?: ReadonlySet<string>): Promise<{ key: string; after_from_id: string } | null> {
    return this.#readOp(undefined, () => this.#linkWakeCursorSync(afterKey, skipKeys));
  }

  linkSweepState(): Promise<LinkSweepState> {
    return this.#readOp(undefined, () => this.#linkSweepStateSync());
  }

  atomsForLinkSweep(afterId: string, limit: number): Promise<{ id: Id; doc_bytes: number }[]> {
    return this.#readOp(undefined, () => this.#atomsForLinkSweepSync(afterId, limit));
  }

  hasPendingLinks(): Promise<boolean> {
    return this.#readOp(undefined, () => this.#hasPendingLinksSync());
  }

  pendingLinksPage(afterFromId: string, afterKey: string, limit: number): Promise<{ from_id: Id; key: string; doc_bytes: number }[]> {
    return this.#readOp(undefined, () => this.#pendingLinksPageSync(afterFromId, afterKey, limit));
  }

  existingFoldedNameKeys(foldedKeys: readonly string[]): Promise<Set<string>> {
    return this.#readOp(undefined, () => this.#existingFoldedNameKeysSync(foldedKeys));
  }

  applyEdgeDiff(diff: EdgeDiff): Promise<void> {
    return this.#writeOp(undefined, ws => this.#applyEdgeDiffSync(ws, diff));
  }

  applyBulkEdgeOps(ops: BulkEdgeOps): Promise<void> {
    return this.#writeOp(undefined, ws => this.#applyBulkEdgeOpsSync(ws, ops));
  }

  enqueueLinkWakes(keys: readonly string[]): Promise<number> {
    return this.#writeOp(undefined, ws => this.#enqueueLinkWakesSync(ws, keys));
  }

  finishLinkWake(key: string, afterFromId: string, done: boolean): Promise<void> {
    return this.#writeOp(undefined, () => this.#finishLinkWakeSync(key, afterFromId, done));
  }

  setLinkSweepState(patch: { parser?: string; cursor?: string; dailyAt?: number; dailyCursor?: string }): Promise<void> {
    return this.#writeOp(undefined, () => this.#setLinkSweepStateSync(patch));
  }

  backfillTextAuthors(rows: readonly { id: Id; text_by: string; text_via: string | null }[]): Promise<void> {
    return this.#writeOp(undefined, () => this.#backfillTextAuthorsSync(rows));
  }

  markLinkSweepNeeded(): Promise<void> {
    return this.#writeOp(undefined, ws => this.#markLinkSweepNeededSync(ws));
  }

  binIdsTaken(binId: Id): Promise<boolean> {
    return this.#readOp(undefined, () => this.#binIdsTakenSync(binId));
  }

  binUsage(ownerId: Id | null, nowMs: number): Promise<{ entries: number; bytes: number }> {
    return this.#readOp(undefined, () => this.#binUsageSync(ownerId, nowMs));
  }

  binAtomIds(ownerIds: readonly (Id | null)[], atomIds: readonly Id[], nowMs: number): Promise<ReadonlySet<Id>> {
    return this.#readOp(undefined, () => this.#binAtomIdsSync(ownerIds, atomIds, nowMs));
  }

  getDraft(userId: Id, atomId: Id, app?: string): Promise<DraftEntry | null> {
    return this.#readOp(undefined, () => this.#getDraftSync(userId, atomId, app));
  }

  listDraftMetas(userId: Id, limit?: number): Promise<DraftMeta[]> {
    return this.#readOp(undefined, () => this.#listDraftMetasSync(userId, limit));
  }

  listOpened(userId: Id, limit?: number): Promise<OpenedEntry[]> {
    return this.#readOp(undefined, () => this.#listOpenedSync(userId, limit));
  }

  purgeExpiredBinStep(nowMs: number, limits?: BinPurgeLimits): Promise<BinPurgeResult> {
    return this.#writeOp(undefined, () => this.#purgeExpiredBinStepSync(nowMs, limits));
  }

  moveToBin(input: MoveToBinInput): Promise<{ removed: number; binId: Id }> {
    return this.#writeOp(undefined, ws => this.#moveToBinSync(ws, input));
  }

  deleteBinEntry(binId: Id, ownerId: Id | null, nowMs: number): Promise<boolean> {
    return this.#writeOp(undefined, () => this.#deleteBinEntrySync(binId, ownerId, nowMs));
  }

  emptyBinStep(ownerId: Id | null, nowMs: number, limits?: BinPurgeLimits): Promise<{ removedEntries: number; more: boolean }> {
    return this.#writeOp(undefined, () => this.#emptyBinStepSync(ownerId, nowMs, limits));
  }

  transferBinToAdmin(removedUserId: Id): Promise<number> {
    return this.#writeOp(undefined, () => this.#transferBinToAdminSync(removedUserId));
  }

  clearUserDraftsAndOpened(userId: Id): Promise<void> {
    return this.#writeOp(undefined, () => this.#clearUserDraftsAndOpenedSync(userId));
  }

  insertBulkSubtree(input: BulkSubtreeInsertInput): Promise<Atom> {
    return this.#writeOp(undefined, ws => this.#insertBulkSubtreeSync(ws, input));
  }

  putDraft(entry: DraftEntry): Promise<void> {
    return this.#writeOp(undefined, () => this.#putDraftSync(entry));
  }

  deleteDraft(userId: Id, atomId: Id, app?: string): Promise<boolean> {
    return this.#writeOp(undefined, () => this.#deleteDraftSync(userId, atomId, app));
  }

  reconcileDraftAfterSave(
    userId: Id,
    atomId: Id,
    app: string,
    savedText: string,
    prevBase: string | null,
    newRevision: number,
    newBase: string | null,
  ): Promise<"deleted" | "rebased" | "none"> {
    return this.#writeOp(undefined, () =>
      this.#reconcileDraftAfterSaveSync(userId, atomId, app, savedText, prevBase, newRevision, newBase),
    );
  }

  recordOpened(entries: readonly OpenedEntry[]): Promise<void> {
    if (this.#closed || this.#closing) return Promise.reject(new AtomError("store.closed"));
    if (entries.length === 0) return Promise.resolve();
    return this.#writeOp(undefined, () => this.#recordOpenedSync(entries));
  }

  #vecHost(): SqliteVecHost {
    return {
      db: this.#db,
      getAtomPlace: id =>
        this.#db
          .query<{ id: string; path: string; type: string; urn: string | null }, [string]>(
            `select id, path, type, urn from atom where id = ?1`,
          )
          .get(id),
      indexed: (path, urn) => this.#indexed(path, urn),
      searchPathsOf: typeName => this.#searchPathsOf(typeName),
      newId,
    };
  }

  vecMeta(): Promise<VecConfigState> {
    return this.#readOp(undefined, () => vecMetaSqlite(this.#vecHost()));
  }

  vecMeaningConfig(): Promise<VecMeaningConfig> {
    return this.#readOp(undefined, () => vecMeaningConfigSqlite(this.#vecHost()));
  }

  async vecSetModel(model: VecModelState | null, options?: VecSetModelOptions): Promise<{ gen: number; seq: number }> {
    return this.#writeOp(undefined, ws => {
      const res = vecSetModelSqlite(this.#vecHost(), model, options);
      if (model !== null) ws.vecQueued = true;
      return res;
    });
  }

  vecPatchDoorCalibration(expectedGen: number, doorMid: number | null, doorSpread: number | null): Promise<boolean> {
    if (!Number.isInteger(expectedGen) || expectedGen < 0) {
      throw new AtomError("input.invalid", "expectedGen must be a non-negative integer");
    }
    return this.#writeOp(undefined, ws => {
      const patched = vecPatchDoorCalibrationSqlite(this.#vecHost(), expectedGen, doorMid, doorSpread);
      if (patched) ws.vecQueued = true;
      return patched;
    });
  }

  async vecWriteAtom(input: VecWriteAtomInput): Promise<VecWriteAtomResult> {
    const atomId = text(input.atomId, "atom_id");
    const token = text(input.token, "token");
    if (!Number.isInteger(input.gen) || input.gen < 0) {
      throw new AtomError("input.invalid", "gen must be a non-negative integer");
    }
    return await this.#writeOp(undefined, () => vecWriteAtomSqlite(this.#vecHost(), { ...input, token }, atomId));
  }

  vecReadSlice(gen: number, after: VecSliceCursor | null, limit?: number): Promise<VecSlicePage> {
    if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
    const cursor = after === null ? null : { atomId: text(after.atomId, "atom_id"), chunkNo: after.chunkNo };
    return this.#readOp(undefined, () => vecReadSliceSqlite(this.#vecHost(), gen, cursor, limit));
  }

  vecReadStateSince(afterSeq: number, limit: number): Promise<VecStateRow[]> {
    return this.#readOp(undefined, () => vecReadStateSinceSqlite(this.#vecHost(), afterSeq, limit));
  }

  vecReadAtomRows(atomIds: readonly Id[], gen: number): Promise<Map<Id, VecRowRecord[]>> {
    if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
    if (atomIds.length === 0) return Promise.resolve(new Map());
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, () => vecReadAtomRowsSqlite(this.#vecHost(), clean, gen));
  }

  vecStateByAtomIds(atomIds: readonly Id[]): Promise<Map<Id, { seq: number; gen: number; rows: number }>> {
    if (atomIds.length === 0) return Promise.resolve(new Map());
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, () => vecStateByAtomIdsSqlite(this.#vecHost(), clean));
  }

  vecQueueIdsInPaths(
    spans: readonly [string, string][] | null,
    outRange: readonly [string, string] | null,
    limit: number,
  ): Promise<Id[]> {
    const cap = whole(limit, 65, 1, 200, "limit");
    return this.#readOp(undefined, () => vecQueueIdsInPathsSqlite(this.#vecHost(), spans, outRange, cap));
  }

  vecReadEligible(atomIds: readonly Id[]): Promise<VecEligibleResult> {
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, () => vecReadEligibleSqlite(this.#vecHost(), clean));
  }

  vecDiskBytes(): Promise<number> {
    return this.#readOp(undefined, () => vecDiskBytesSqlite(this.#vecHost()));
  }

  vecNextWakeAt(nowMs: number, quietMs?: number): Promise<number | null> {
    return this.#readOp(undefined, () => vecNextWakeAtSqlite(this.#vecHost(), nowMs, quietMs));
  }

  vecQueueCounts(nowMs: number): Promise<VecQueueCounts> {
    return this.#readOp(undefined, () => vecQueueCountsSqlite(this.#vecHost(), nowMs));
  }

  onVecQueued(listener: () => void): () => void {
    this.#onVecQueued.add(listener);
    return () => {
      this.#onVecQueued.delete(listener);
    };
  }

  vecDrainOldGen(currentGen: number, limit?: number): Promise<{ deleted: number; more: boolean }> {
    if (!Number.isInteger(currentGen) || currentGen < 0) {
      throw new AtomError("input.invalid", "currentGen must be a non-negative integer");
    }
    return this.#writeOp(undefined, () => vecDrainOldGenSqlite(this.#vecHost(), currentGen, limit));
  }

  vecPruneFloor(maxSeq: number, limit?: number): Promise<{ pruned: number; floor: number }> {
    return this.#writeOp(undefined, () => vecPruneFloorSqlite(this.#vecHost(), maxSeq, limit));
  }

  vecClaimQueue(options: { nowMs: number; quietMs?: number; leaseMs?: number; limit?: number }): Promise<VecQueueItem[]> {
    return this.#writeOp(undefined, () => vecClaimQueueSqlite(this.#vecHost(), options));
  }

  vecFailQueue(atomId: Id, token: string, nextRetryAtMs: number): Promise<boolean> {
    const aid = text(atomId, "atom_id");
    const tok = text(token, "token");
    return this.#writeOp(undefined, () => vecFailQueueSqlite(this.#vecHost(), aid, tok, nextRetryAtMs));
  }

  vecAdvanceBackfill(limit?: number): Promise<VecBackfillResult> {
    return this.#writeOp(undefined, ws => {
      const res = vecAdvanceBackfillSqlite(this.#vecHost(), limit);
      if (res.enqueued > 0) ws.vecQueued = true;
      return res;
    });
  }

  #vecEnqueueSync(ws: WriteState, atomId: Id): void {
    ws.vecOps.push(atomId);
  }

  #vecDropSubtreeSync(rootPath: string, lower: string, upper: string): void {
    vecDropSubtreeSqlite(this.#vecHost(), rootPath, lower, upper);
  }

  async addAgentReads(batch: readonly AgentReadBatch[], cutoffDay: string): Promise<void> {
    if (batch.length === 0 || this.#closed || this.#closing) return;
    await this.#writeOp(undefined, () => {
      const upsert = this.#db.query<
        unknown,
        [string, string, string, number, string]
      >(
        `insert into agent_reads (agent_id, owner_id, day, count)
         select ?, ?, ?, ?
         where exists (select 1 from atom where id = ? and type = 'atom.agent')
         on conflict (agent_id, day) do update set count = agent_reads.count + excluded.count`,
      );
      for (const item of batch) {
        if (!Number.isInteger(item.count) || item.count <= 0) continue;
        upsert.run(item.agentId, item.ownerId, item.day, item.count, item.agentId);
      }
      this.#db.query(`delete from agent_reads where day < ?`).run(cutoffDay);
    });
  }

  /** LV5: whether `user_id` is a member of `group_id` (P12), without reading docs. */
  isMember(user_id: Id, group_id: Id): Promise<boolean> {
    return this.#readOp(undefined, () => this.#isMemberPublicSync(user_id, group_id));
  }

  /** LV9: registers a callback invoked with committed paths after an outermost write transaction commits. */
  onCommit(listener: (paths: readonly string[]) => void): () => void {
    this.#onCommit.add(listener);
    return () => {
      this.#onCommit.delete(listener);
    };
  }

  /** SR5: registers a callback invoked after an outermost write transaction that touched a type commits. */
  onTypeChange(listener: () => void): () => void {
    this.#onTypeChange.add(listener);
    return () => {
      this.#onTypeChange.delete(listener);
    };
  }

  onLinkWake(listener: (keys: readonly string[]) => void): () => void {
    this.#onLinkWake.add(listener);
    return () => {
      this.#onLinkWake.delete(listener);
    };
  }

  onLinkPending(listener: () => void): () => void {
    this.#onLinkPending.add(listener);
    return () => {
      this.#onLinkPending.delete(listener);
    };
  }

  onLinkSweepNeeded(listener: () => void): () => void {
    this.#onLinkSweepNeeded.add(listener);
    return () => {
      this.#onLinkSweepNeeded.delete(listener);
    };
  }

  /** SR4, SR5: the effective `search: true` paths of `typeName` and what it extends, as the store has them now. */
  searchPathsOf(typeName: string): Promise<SearchPath[]> {
    return this.#readOp(undefined, () => this.#searchPathsOf(text(typeName, "type")));
  }

  /** SR5: type names whose current search-path fingerprint differs from `type_search`, in name order. */
  sweepPending(): Promise<string[]> {
    return this.#readOp(undefined, () => this.#pendingSweepTypes().map(entry => entry.type));
  }

  /**
   * SR5: runs one bounded sweep batch (<= 1,000 atoms, <= 4 MiB of text, <= 64 MiB of docs read
   * before the write transaction begins, oldest first).
   */
  sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }> {
    return sweepBatchSqlite(
      this.#wordsHost(),
      { get: () => this.#sweepCursor, set: next => (this.#sweepCursor = next) },
      {
        readOp: fn => this.#readOp(undefined, fn),
        writeOp: fn => this.#writeOp(undefined, fn),
        sweepPending: () => this.sweepPending(),
        onSwept: (items, ws) => {
          if (vecEnqueueSweptSqlite(this.#vecHost(), items) && ws !== undefined) {
            (ws as WriteState).vecQueued = true;
          }
        },
      },
      options,
    );
  }

  /** SR5: sweeps all pending types in bounded transactions, yielding between each so other requests run. */
  sweep(): Promise<number> {
    return sweepSqlite(() => this.#closed, () => this.sweepBatch());
  }

  /**
   * SC8 to SC11, SR1 to SR3, SR6, SR7, SR11, SR12. Finds atoms by name and/or text, best first,
   * on which the user holds the permission and on every atom above them, and of which `also` holds
   * where given (A33), each asked before anything is counted; at most `limit` (1 to 50, 20 when
   * not said), and whether there may be more, within SR11's bounds. `from` (SC10, UX9, SR3): the user's own directory, found by the server from
   * who asks, never from a request. `within` (SR6): `"names"`, `"text"`, or `"all"` (default).
   */
  findAs(
    user_id: Id,
    permission: string,
    sought: string,
    limit?: number,
    also?: (place: Place) => boolean | Promise<boolean>,
    from?: Id,
    within: SearchIn = "all",
    place?: FindPlace,
    filters?: FindFilters,
  ): Promise<Found> {
    return this.#findAsOp(undefined, user_id, permission, sought, limit, also, from, within, place, filters);
  }

  /** SM1, SM2c, SM3, SM5a: any-of content-word passage search with caller-safe local BM25 over heading passages. */
  queryWordSearchAs(
    user_id: Id,
    permission: string,
    question: string,
    options?: {
      readonly limit?: number;
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
      readonly filters?: FindFilters;
    },
  ): Promise<QueryWordSearchResult> {
    return this.#queryWordSearchAsOp(undefined, user_id, permission, question, options);
  }

  queryScopeOf(
    user_id: Id,
    permission: string,
    options?: {
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
    },
  ): Promise<QueryScope> {
    return this.#queryScopeOfOp(undefined, user_id, permission, options);
  }

  async #queryScopeOfOp(
    explicit: TxContext | undefined,
    user_id: Id,
    permission: string,
    options?: {
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
    },
  ): Promise<QueryScope> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null) {
      try {
        return await queryScopeOfSqlite(this.#searchHost(ctx.writeState), user_id, permission, options);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(
      async () => {
        try {
          return await queryScopeOfSqlite(this.#searchHost(null), user_id, permission, options);
        } catch (error) {
          throw nameOf(error);
        }
      },
      undefined,
    );
  }

  /**
   * P5, P10, P11, P19. A page of the children of `parent_id` on which the user holds the
   * permission. A page can hold fewer atoms than were asked for, even none, and not be the
   * end; only a `next` of null says the list has ended.
   */
  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<PageAs> {
    return this.#readOp(undefined, () => this.#childrenAsSync(user_id, permission, parent_id, page, also));
  }

  /** #297: lightweight children listing reading zero `doc`/`config` columns from `atom`. */
  childrenAsLight(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<LightPageAs> {
    return this.#readOp(undefined, () => this.#childrenAsLightSync(user_id, permission, parent_id, page, also));
  }

  /**
   * P20. A page of the atom and what is below it on which the user holds the permission,
   * each after the one it is in. An atom that is not shown hides what is below it. One answer
   * looks at as many atoms as listing children does, and says where to go on.
   */
  subtreeAs(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): Promise<PageAs> {
    return this.#readOp(undefined, () => this.#subtreeAsSync(user_id, permission, id, page, also, closing));
  }

  /**
   * CL6 (ST8): streams every atom of the store in strict parent-before-child UTF-8 path order
   * inside one `reading()` snapshot (`ORDER BY path` keyset-paginated so concurrent writes never
   * tear the export), passing the snapshot's `ReadTx` to callbacks so callers never reach back to
   * the outer `kernel` (`CL1`).
   */
  async exportSnapshot(
    onHeader: (meta: ExportMeta, tx: ReadTx) => void | Promise<void>,
    onAtom: (row: ExportRow, tx: ReadTx) => void | Promise<void>,
    onLink?: (row: ExportLinkRow, tx: ReadTx) => void | Promise<void>,
  ): Promise<void> {
    await this.reading(async tx => {
      let meta: ExportMeta;
      try {
        meta = {
          format: this.#format,
          seed_revision: this.#seedRevisionSync(),
          unindexed: [...this.#listed()],
        };
      } catch (error) {
        throw nameOf(error);
      }
      await onHeader(meta, tx);
      let after = "";
      for (;;) {
        let batch: ExportRow[];
        try {
          batch = this.#exportBatch.all(after, PAGE_LIMIT);
        } catch (error) {
          throw nameOf(error);
        }
        if (batch.length === 0) break;
        for (const row of batch) {
          await onAtom(row, tx);
          after = row.path;
        }
        if (batch.length < PAGE_LIMIT) break;
      }
      if (onLink) {
        let afterFrom = "";
        let afterKey = "";
        let afterTo = "";
        for (;;) {
          let batch: { from_id: string; anchor_key: string; to_id: string }[];
          try {
            batch = this.#exportLinksBatch.all(afterFrom, afterKey, afterTo, LINK_EXPORT_BATCH);
          } catch (error) {
            throw nameOf(error);
          }
          if (batch.length === 0) break;
          for (const row of batch) {
            await onLink({ from: row.from_id, key: row.anchor_key, to: row.to_id }, tx);
            afterFrom = row.from_id;
            afterKey = row.anchor_key;
            afterTo = row.to_id;
          }
          if (batch.length < LINK_EXPORT_BATCH) break;
        }
      }
    });
  }

  /**
   * CL6, CL7 (ST8): atomically bulk-loads a verified stream into an empty store in one write
   * transaction, preserving atom IDs and metadata, leaving `change` empty (`last = 0`), writing
   * no `key_fingerprint`, recording `seed_revision` when non-null, setting `unindexed`, and
   * rebuilding all derived search indexes (`SC12`, `SR5`).
   */
  async importSnapshot(input: ImportOptions): Promise<{ atoms: number; links: number }> {
    return await this.transaction(async () => {
      let empty: boolean;
      try {
        empty =
          this.#anyAtom.get() === null &&
          this.#anyChange.get() === null &&
          this.#fingerprint.get() === null &&
          this.#seedRevision.get() === null;
      } catch (error) {
        throw nameOf(error);
      }
      if (!empty) {
        throw new AtomError("store.failed", "target store is not empty");
      }
      let atoms = 0;
      let links = 0;
      let insertActive = true;
      const bulkInsert = (row: ExportRow): void => {
        if (!insertActive) throw new AtomError("input.invalid", "transaction has ended");
        try {
          this.#writeAtomRow(this.#als.getStore()!.writeState!, {
            kind: "insert",
            row: {
              ...row,
              created_via: row.created_via ?? null,
              updated_via: row.updated_via ?? null,
              text_by: row.text_by ?? null,
              text_via: row.text_via ?? null,
            },
          });
        } catch (error) {
          throw nameOf(error);
        }
        atoms++;
      };
      const prevUnindexed = this.#unindexed;
      const prevListRead = this.#listRead;
      try {
        for await (const row of input.rows) {
          bulkInsert(row);
        }
        if (input.links) {
          const unindexedFolderIds = new Set<Id>();
          if (input.unindexed.length > 0) {
            for (const p of this.#placesByUrnSync(input.unindexed).values()) unindexedFolderIds.add(p.id);
          }
          const seenKeysByFrom = new Map<Id, Set<string>>();
          const linkBatch: ExportLinkRow[] = [];
          for await (const link of input.links) {
            if (
              (typeof link.from === "string" && link.from.includes("\u0000")) ||
              (typeof link.key === "string" && link.key.includes("\u0000")) ||
              (typeof link.to === "string" && link.to.includes("\u0000"))
            ) {
              throw new AtomError("input.invalid", "link row contains NUL byte");
            }
            if (!isValidImportedLinkRow(link)) continue;
            const seen = seenKeysByFrom.get(link.from);
            if (seen !== undefined && (seen.has(link.key) || seen.size >= EDGE_CAP_PER_KIND)) continue;
            linkBatch.push(link);
            if (linkBatch.length >= LINK_IMPORT_BATCH) {
              links += this.#applyImportedLinksSync(linkBatch.splice(0, linkBatch.length), seenKeysByFrom, unindexedFolderIds);
            }
          }
          if (linkBatch.length > 0) {
            links += this.#applyImportedLinksSync(linkBatch, seenKeysByFrom, unindexedFolderIds);
          }
        }
        if (input.onBeforeCommit) {
          await input.onBeforeCommit(bulkInsert);
        }
        try {
          if (input.seed_revision !== null) {
            this.#setSeedRevisionSync(input.seed_revision);
          }
          this.#rebuildSearchIndexes(input.unindexed);
        } catch (error) {
          throw nameOf(error);
        }
        return { atoms, links };
      } catch (error) {
        this.#unindexed = prevUnindexed;
        this.#listRead = prevListRead;
        throw error;
      } finally {
        insertActive = false;
      }
    });
  }

  // ---- Synchronous internal operation helpers (invoked inside an active SQLite transaction) ----

  #createSync(ws: WriteState, atom: NewAtom, by?: Asked): Atom {
    if (typeof atom !== "object" || atom === null) throw new AtomError("input.invalid", "an atom to create: an object");
    const parent_id = textOrNull(atom.parent_id, "parent_id");
    const said = readDoc(atom.doc);
    const config = readConfig(atom.config);
    const urn = readUrn(atom.urn);
    const maker = makerOf(by) ?? ws.by;

    let parent: Place | null = null;
    if (parent_id !== null) {
      parent = this.#place.get(parent_id);
      if (!parent) throw new AtomError("atom.parent_not_found", parent_id);
      if (levelOf(parent.path) >= DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);
    }
    if (this.#child.get(parent_id ?? ROOTS, said.name)) throw new AtomError("atom.name_taken", said.name);
    if (urn !== null && this.#placeByUrn.get(urn)) throw new AtomError("atom.urn_taken", urn);
    small(said);
    this.#placed(parent, said.type);
    this.#room(parent, said.type);

    const id = newId();
    const now = new Date().toISOString();
    const row: Row = {
      id,
      parent_id,
      path: pathUnder(parent?.path ?? null, id),
      name: said.name,
      type: said.type,
      system: said.system ? 1 : 0,
      doc: said.json,
      config,
      urn,
      revision: 1,
      created_at: now,
      updated_at: now,
      created_by: maker?.user ?? null,
      updated_by: maker?.user ?? null,
      created_via: maker?.via ?? null,
      updated_via: maker?.via ?? null,
      // GR1: `text_by` is `""` for a system writer (no rights), `null` when there is no string text.
      text_by: said.text !== null ? (maker?.user ?? "") : null,
      text_via: said.text !== null ? (maker?.via ?? null) : null,
    };
    this.#writeAtomRow(ws, { kind: "insert", row });
    if (this.#indexed(row.path, urn)) {
      this.#index(ws, id, row.name);
      if (this.#searchPathsOf(row.type).length > 0) this.#vecEnqueueSync(ws, id);
      if (row.doc.includes('"tags"') && this.#isMarkdownType(row.type)) {
        this.#replaceFrontmatterTagsSync(id, extractFrontmatterTagsFromDocJson(row.doc));
      }
    }
    if (this.#touchesTypes(parent_id, row.type, urn)) ws.typesTouched = true;
    this.#changed(ws, "created", row, maker);
    return toAtom(row);
  }

  #getSync(id: Id): Atom | null {
    const row = this.#get.get(text(id, "id"));
    return row ? toAtom(row) : null;
  }

  #getManySync(ids: readonly Id[]): Atom[] {
    if (!Array.isArray(ids)) throw new AtomError("input.invalid", "ids: an array of atom ids");
    if (ids.length > PAGE_LIMIT) throw new AtomError("input.invalid", `ids: at most ${PAGE_LIMIT}`);
    if (ids.length === 0) return [];
    const clean: Id[] = [];
    for (let i = 0; i < ids.length; i++) {
      clean.push(text(ids[i], "id"));
    }
    const unique = [...new Set(clean)];
    const byId = new Map(this.#byIds.all(JSON.stringify(unique)).map(row => [row.id, toAtom(row)]));
    const out: Atom[] = [];
    for (const id of clean) {
      const found = byId.get(id);
      if (found !== undefined) out.push(found);
    }
    return out;
  }

  #childSync(parent_id: Id | null, name: string): Atom | null {
    const row = this.#child.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name"));
    return row ? toAtom(row) : null;
  }

  /** Opens a `:2` H14 page mark; a valid legacy v1 mark restarts at page 1 (`null`). */
  #openOrderedMark(newList: string, oldList: string, after: string | null): string | null {
    if (after === null) return null;
    try {
      return this.#marks.open(newList, after);
    } catch (error) {
      if (error instanceof AtomError && error.code === "page.invalid") {
        try {
          this.#marks.open(oldList, after);
          return null;
        } catch {
          throw error;
        }
      }
      throw error;
    }
  }

  #childrenSync(parent_id: Id | null, page?: PageRequest): Page {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const list = listOf("children:2", parent);
    const oldList = listOf("children", parent);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    const rows =
      from === null
        ? this.#children.iterate(parent, "", "", limit + 1)
        : this.#childrenFrom.iterate(parent, from, sortKey(from), limit + 1);
    return this.#page(rows, limit, row => this.#marks.seal(list, row.name));
  }

  #subtreeSync(id: Id, page?: PageRequest): Page {
    const top = this.#get.get(text(id, "id"));
    const { after, limit } = asked(page);
    if (!top) {
      if (after !== null) throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
      return { atoms: [], next: null };
    }
    // H18: a mark is for the subtree where it lay when the mark was given. After a move
    // the paths are others, and the mark is good for nothing.
    const list = listOf("subtree", top.path);
    const { lower, upper } = below(top.path);
    const from = after === null ? null : this.#marks.open(list, after);

    const rows = (function* (range: Statement<Row, [string, string, number]>) {
      // The atom itself opens the list; what is below it is the range that follows.
      if (from === null) yield top;
      yield* range.iterate(from === null || from < lower ? lower : from, upper, limit + 1);
    })(this.#range);
    return this.#page(rows, limit, row => this.#marks.seal(list, row.path));
  }

  #byUrnSync(urn: string): Atom | null {
    const row = this.#byUrn.get(text(urn, "urn"));
    return row ? toAtom(row) : null;
  }

  #updateSync(ws: WriteState, id: Id, change: AtomChange, by?: Asked): Atom {
    if (typeof change !== "object" || change === null) throw new AtomError("input.invalid", "a change: an object");
    // Each part of the change is looked at once.
    const given: { doc?: unknown; config?: unknown; urn?: unknown; expecting?: unknown } = change;
    const { doc, config: newConfig, urn: newUrn } = given;
    const expecting = readExpecting(given.expecting);
    const maker = makerOf(by) ?? ws.by;
    const row = this.#existing(text(id, "id"));
    if (expecting !== null && expecting !== row.revision) throw new AtomError("atom.changed", id);

    const said = doc === undefined ? null : readDoc(doc);
    if (said) small(said);
    if (said && said.name !== row.name && this.#child.get(row.parent_id ?? ROOTS, said.name)) {
      throw new AtomError("atom.name_taken", said.name);
    }
    const config = newConfig === undefined ? row.config : readConfig(newConfig);
    const urn = newUrn === undefined ? row.urn : readUrn(newUrn);
    if (urn !== null && urn !== row.urn && this.#placeByUrn.get(urn)) throw new AtomError("atom.urn_taken", urn);
    // P16: nothing becomes a grant list or a grant by a change, nor stops being one; a grant
    // list keeps its name, which is the id of the atom it governs.
    if (said && said.type !== row.type && (FIXED.has(row.type) || FIXED.has(said.type))) throw fixed("is made as what it is, and stays it");
    if (said && row.type === GRANT_LIST && said.name !== row.name) throw fixed("a grant list keeps its name");
    if (row.urn !== null && this.#kept().some(place => place.id === row.id)) {
      if (urn !== row.urn || (said && (said.name !== row.name || said.type !== row.type || (said.system ? 1 : 0) !== row.system))) {
        throw kept(row.urn, "keeps its urn, its name, its type and its system mark");
      }
    }

    // SC12, SR12: read the store's live secret-folder list (`#listed()`), and unindex the
    // subtree *before* `#write.run` overwrites `name` so simultaneous rename + secret-URN toggle
    // drops the old `row.name` keys without leaving orphans in `name_key` or `name_del`.
    const listed = this.#listed();
    const listedNow = urn !== null && listed.includes(urn);
    const listedBefore = row.urn !== null && listed.includes(row.urn);
    const wasIndexed = this.#indexed(row.path, row.urn);
    const docUnchanged = said === null || said.json === row.doc;
    const textChanged = !docUnchanged && said.text !== docTextOf(row.doc);
    const updated: Row = {
      ...row,
      name: said ? said.name : row.name,
      type: said ? said.type : row.type,
      system: said ? (said.system ? 1 : 0) : row.system,
      doc: said ? said.json : row.doc,
      config,
      urn,
      revision: row.revision + 1,
      updated_at: later(row.updated_at),
      // R10, AG12: where nobody is said, who wrote it last with a name stays, the agent with them.
      updated_by: maker === null ? row.updated_by : maker.user,
      updated_via: maker === null ? row.updated_via : maker.via,
      // GR1: `text_by`/`text_via` change only when `doc.text` changes; system writer writes `""`/`null`; removing text writes `null`/`null`.
      text_by: textChanged ? (said.text !== null ? (maker?.user ?? "") : null) : (row.text_by ?? null),
      text_via: textChanged ? (said.text !== null ? (maker?.via ?? null) : null) : (row.text_via ?? null),
    };
    const renamed = updated.name !== row.name;
    const typeChanged = updated.type !== row.type;
    const retypedIntoMd =
      typeChanged &&
      said !== null &&
      said.text !== null &&
      this.#isMarkdownType(updated.type) &&
      !this.#isMarkdownType(row.type);
    if (retypedIntoMd) {
      // GR10: retyping into Markdown re-attributes `text_by`/`text_via` to the retyper so
      // frontmatter `supersedes:` can never resolve under a previous non-Markdown author's rights.
      updated.text_by = maker?.user ?? "";
      updated.text_via = maker?.via ?? null;
    }
    if (listedNow !== listedBefore) {
      const { lower: under, upper: over } = below(row.path);
      this.#unindexBelow(ws, row.path, under, over);
      if (listedNow) {
        // SM7 (Format 19): drop queued/stored vectors for the kept-out subtree.
        this.#vecDropSubtreeSync(row.path, under, over);
        // GR3, SC12: coming under a kept-out folder clears outgoing edges/pending/wake and demotes incoming `'link'` rows to pending.
        const goneIds = this.#db
          .query<{ id: string }, [string, string, string]>(`select id from atom where path = ?1 or (path >= ?2 and path < ?3)`)
          .all(row.path, under, over)
          .map(r => r.id);
        this.#cleanGoingLinksSync(ws, goneIds);
      }
      this.#writeAtomRow(ws, { kind: "update", row: updated });
      for (const atom of this.#subtreeNames.iterate(row.path, under, over)) {
        if (this.#indexed(atom.path, atom.urn)) {
          this.#index(ws, atom.id, atom.name);
        }
      }
      if (listedBefore) {
        const subTypes = this.#db
          .query<{ id: string; path: string; type: string; urn: string | null }, [string, string, string]>(
            `select id, path, type, urn from atom where path = ?1 or (path >= ?2 and path < ?3)`,
          )
          .all(row.path, under, over);
        const tagCandidateIds: string[] = [];
        for (const s of subTypes) {
          if (this.#indexed(s.path, s.urn)) {
            if (this.#searchPathsOf(s.type).length > 0) this.#vecEnqueueSync(ws, s.id);
            if (this.#isMarkdownType(s.type)) tagCandidateIds.push(s.id);
          }
        }
        if (tagCandidateIds.length > 0) {
          const readTagDocs = this.#db.prepare<{ id: string; doc: string }, [string]>(
            `select id, doc from atom where id in (select value from json_each(?1)) and instr(doc, '"tags"') > 0`,
          );
          for (let i = 0; i < tagCandidateIds.length; i += 500) {
            for (const r of readTagDocs.all(JSON.stringify(tagCandidateIds.slice(i, i + 500)))) {
              this.#replaceFrontmatterTagsSync(r.id, extractFrontmatterTagsFromDocJson(r.doc));
            }
          }
        }
      }
    } else {
      this.#writeAtomRow(ws, { kind: "update", row: updated });
      const isIndexed = this.#indexed(row.path, urn);
      if (wasIndexed && (!isIndexed || renamed)) this.#unindexName(ws, id, row.name);
      if (isIndexed && (!wasIndexed || renamed)) this.#indexName(ws, id, updated.name);
      // SR5: every revision-bumping write on an indexed (or formerly indexed) atom keeps `atom_text`
      // current so a concurrent sweep batch that skips this atom by `revision` never leaves stale text.
      if (wasIndexed || isIndexed) this.#touchBodyText(ws, id);
      if (
        isIndexed &&
        (renamed || !docUnchanged || typeChanged || !wasIndexed) &&
        (this.#searchPathsOf(updated.type).length > 0 || this.#searchPathsOf(row.type).length > 0)
      ) {
        this.#vecEnqueueSync(ws, id);
      }
      if (wasIndexed && !isIndexed) {
        const { lower: under, upper: over } = below(row.path);
        this.#vecDropSubtreeSync(row.path, under, over);
        const goneIds = this.#db
          .query<{ id: string }, [string, string, string]>(`select id from atom where path = ?1 or (path >= ?2 and path < ?3)`)
          .all(row.path, under, over)
          .map(r => r.id);
        this.#deleteAllTagsSync(goneIds);
      } else if (isIndexed && (!docUnchanged || typeChanged || !wasIndexed)) {
        this.#syncTagsOnSaveSync(id, row.doc, row.type, updated.doc, updated.type, wasIndexed, isIndexed);
      }
    }
    if (this.#touchesTypes(row.parent_id, row.type, row.urn) || this.#touchesTypes(row.parent_id, updated.type, urn)) ws.typesTouched = true;
    // C2: what it was, where its name or its type is another now.
    const was = updated.name !== row.name || updated.type !== row.type ? { name: row.name, type: row.type } : undefined;
    this.#changed(ws, "updated", updated, maker, { was });
    return toAtom(updated);
  }

  #moveSync(ws: WriteState, id: Id, parent_id: Id | null, by?: Asked): Atom {
    const to = textOrNull(parent_id, "parent_id");
    const maker = makerOf(by) ?? ws.by;
    const row = this.#existing(text(id, "id"));
    const { lower, upper } = below(row.path);

    let parent: Place | null = null;
    if (to !== null) {
      parent = this.#place.get(to);
      if (!parent) throw new AtomError("atom.parent_not_found", to);
      if (isAtOrUnder(parent.path, row.path)) throw new AtomError("atom.cycle", `${id} under ${to}`);
    }
    // H17: the deepest atom of what is moved, where it would come to lie.
    const levels = (this.#deepest.get(row.path, lower, upper)!.n ?? 0) + 1 - levelOf(row.path);
    const level = (parent === null ? 0 : levelOf(parent.path)) + 1;
    if (level + levels > DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);

    const sibling = this.#child.get(to ?? ROOTS, row.name);
    if (sibling && sibling.id !== id) throw new AtomError("atom.name_taken", row.name);
    // P16: a grant list stays under the folder of the lists, and a grant in its list.
    if (FIXED.has(row.type) && to !== row.parent_id) throw fixed("is not moved");
    if (to !== row.parent_id) {
      // P17: neither they nor what they lie in.
      const held = this.#kept().find(place => isAtOrUnder(place.path, row.path));
      if (held) throw kept(held.urn, "is not moved, nor what it lies in");
    }

    const path = pathUnder(parent?.path ?? null, id);
    // SC12: a move writes nothing to the index of names, and so takes nothing into or out of a folder kept out of it.
    if (this.#indexed(row.path, row.urn) !== this.#indexed(path, row.urn)) {
      throw new AtomError("input.invalid", "nothing is moved into or out of a folder kept out of the index of names");
    }
    this.#repath.run(path, row.path.length + 1, row.path, lower, upper);
    const revision = row.revision + 1;
    const updated_at = later(row.updated_at);
    const updated_by = maker === null ? row.updated_by : maker.user;
    const updated_via = maker === null ? row.updated_via : maker.via;
    this.#reparent.run(to, revision, updated_at, updated_by, updated_via, id);
    // SR5: `move` increments `revision` on the moved atom; if a sweep skips it by revision, keep `atom_text` current.
    if (this.#indexed(path, row.urn) && (this.#atomTextRowOf.get(id) !== null || this.#searchPathsOf(row.type).length > 0)) {
      this.#touchBodyText(ws, id);
    }
    if (this.#touchesTypes(row.parent_id, row.type, row.urn) || this.#touchesTypes(to, row.type, row.urn)) ws.typesTouched = true;
    const moved: Row = { ...row, parent_id: to, path, revision, updated_at, updated_by, updated_via };
    this.#changed(ws, "moved", moved, maker, { from: { parent_id: row.parent_id, path: row.path } });
    return toAtom(moved);
  }

  #removeSync(ws: WriteState, id: Id, by?: Asked, keepDraftsAndOpened = false): number {
    const maker = makerOf(by) ?? ws.by;
    const row = this.#existing(text(id, "id"));
    const { lower, upper } = below(row.path);
    // P17: what a permission is read from does not go, nor anything it lies in.
    const held = this.#kept().find(place => isAtOrUnder(place.path, row.path));
    if (held) throw kept(held.urn, "is not removed, nor what it lies in");
    const removed = this.#count.get(row.path, lower, upper)!.n;

    // #297: permanent deletes remove drafts and opened rows; moves to Bin keep them for Undo/Restore.
    if (!keepDraftsAndOpened) {
      this.#db
        .query(`delete from draft where atom_id in (select id from atom where path = ?1 or (path >= ?2 and path < ?3))`)
        .run(row.path, lower, upper);
      this.#db
        .query(`delete from opened where atom_id in (select id from atom where path = ?1 or (path >= ?2 and path < ?3))`)
        .run(row.path, lower, upper);
    }

    // P9: the grant lists of what goes, go too.
    const lists = this.#placeByUrn.get("rbac");
    if (lists && !isAtOrUnder(lists.path, row.path)) {
      for (const list of this.#listsOf.all(lists.id, row.path, lower, upper)) {
        const range = below(list.path);
        this.#unindexBelow(ws, list.path, range.lower, range.upper);
        this.#delete.run(list.path, range.lower, range.upper);
      }
    }

    const typesFolder = this.#placeByUrn.get("types");
    if (this.#touchesTypes(row.parent_id, row.type, row.urn) || (typesFolder !== null && isAtOrUnder(typesFolder.path, row.path))) {
      ws.typesTouched = true;
    }
    this.#unindexBelow(ws, row.path, lower, upper);
    // SM7 (Format 19): delete `vec_queue` + `atom_vec` and bump `vec_state` (rows = 0) with monotonic `vec_seq` in one statement.
    this.#vecDropSubtreeSync(row.path, lower, upper);
    // GR1–GR2 (Format 18): clean wake cursors, outgoing edges, pending rows, demote incoming `'link'` rows to pending, and remove remaining incoming edges in one tx.
    const goneIds = this.#db
      .query<{ id: string }, [string, string, string]>(`select id from atom where path = ?1 or (path >= ?2 and path < ?3)`)
      .all(row.path, lower, upper)
      .map(r => r.id);
    this.#cleanGoingLinksSync(ws, goneIds);
    this.#delete.run(row.path, lower, upper);
    // C2, C4: one change for all that went. Its time is the clock's, and after the atom's last, as any change's is (R10).
    this.#changed(ws, "removed", { ...row, updated_at: later(row.updated_at) }, maker, { atoms: removed });
    return removed;
  }

  #changesSync(from: number, most: number): Changes {
    const last = this.#lastChange.get()!.n ?? 0;
    // The oldest it keeps: what the record has itself, whatever any Atom on the store was told to keep.
    const first = this.#firstChange.get()!.n ?? last + 1;
    // What came after `after` was forgotten (C6), or it was not this record that gave it.
    if (from > last || from < first - 1) return { changes: [], first, last, missed: true };
    return { changes: this.#changesAfter.all(from, most).map(toChange), first, last, missed: false };
  }

  #governingPublicSync(atom_id: Id): Id | null {
    const atom = this.#place.get(text(atom_id, "atom_id"));
    const who = this.#who();
    if (!atom || !who) return null;
    const list = this.#governing(who, atom.path);
    return list === null ? null : this.#place.get(list)!.name;
  }

  #listedBelowSync(atom_id: Id, limit: number): Id[] {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LOOK_AT_MOST) {
      throw new AtomError("input.invalid", `limit: a whole number from 1 to ${LOOK_AT_MOST}`);
    }
    const atom = this.#place.get(text(atom_id, "atom_id"));
    const who = this.#who();
    if (!atom || !who) return [];
    const { lower, upper } = below(atom.path);
    return this.#listedBelow.all(who.lists, atom.path, lower, upper, limit).map(list => list.name);
  }

  #ofTypeAtLeastSync(type: string, n: number): boolean {
    return this.#nthOfType.get(text(type, "type"), counted(n, COUNTED_AT_MOST) - 1) !== null;
  }

  #childrenOfTypeAtLeastSync(parent_id: Id | null, type: string, n: number): boolean {
    return this.#nthOfKind.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(type, "type"), counted(n, COUNTED_AT_MOST) - 1) !== null;
  }

  #typesOfChildrenSync(parent_id: Id | null, limit: number): string[] {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const most = counted(limit);
    const types: string[] = [];
    for (let next = this.#nextChildType.get(parent, ""); next !== null && types.length < most; next = this.#nextChildType.get(parent, next.type)) types.push(next.type);
    return types;
  }

  #namesOfChildrenSync(parent_id: Id | null, limit: number, after?: string): string[] {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const from = after === undefined ? "" : text(after, "after");
    return this.#names.all(parent, from, counted(limit)).map(row => row.name);
  }

  #keyFingerprintSync(): string | null {
    return this.#fingerprint.get()?.value ?? null;
  }

  #setKeyFingerprintSync(fingerprint: string): void {
    this.#setFingerprint.run(text(fingerprint, "fingerprint"));
  }

  #seedRevisionSync(): number | null {
    const value = this.#seedRevision.get()?.value;
    if (value === undefined) return null;
    if (!/^(0|[1-9]\d*)$/.test(value)) throw new AtomError("store.failed", "seed_revision in store is not a whole number");
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw new AtomError("store.failed", "seed_revision in store is out of range");
    return n;
  }

  #setSeedRevisionSync(revision: number): void {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw new AtomError("input.invalid", "revision: a whole number, 0 or more");
    }
    this.#setSeedRevision.run(String(revision));
  }

  #canSync(user_id: Id, permission: string, atom_id: Id): boolean {
    const user = text(user_id, "user_id");
    const id = text(atom_id, "atom_id");
    const ask = this.#asker(permission);
    const atom = this.#place.get(id);
    if (!atom) return false;
    const who = this.#who();
    if (!who) return false;
    const list = this.#governing(who, atom.path);
    const permission_id = ask(atom);
    return list !== null && permission_id !== null && this.#holds(who, list, user, permission_id) === true;
  }

  #canManySync(user_id: Id, permissions: readonly string[], atom_ids: readonly Id[]): Map<Id, ReadonlySet<string>> {
    const user = text(user_id, "user_id");
    const asks = permissions.map(p => ({ name: p, ask: this.#asker(p) }));
    const result = new Map<Id, Set<string>>();
    const uniqueIds: Id[] = [];
    for (const rawId of atom_ids) {
      const id = text(rawId, "atom_id");
      if (!result.has(id)) {
        result.set(id, new Set<string>());
        uniqueIds.push(id);
      }
    }
    if (uniqueIds.length === 0 || asks.length === 0) return result;
    const who = this.#who();
    if (!who) return result;

    // Decide using the exact same `#governing`, `#asker`, and `#holds` methods as `#canSync`, caching by `(list, permission_id)`.
    const verdicts = new Map<string, boolean>();
    for (const id of uniqueIds) {
      const atom = this.#place.get(id);
      if (!atom) continue;
      const list = this.#governing(who, atom.path);
      if (list === null) continue;
      const heldSet = result.get(id)!;
      for (const { name, ask } of asks) {
        const permission_id = ask(atom);
        if (permission_id === null) continue;
        const key = `${list}\0${permission_id}`;
        let ok = verdicts.get(key);
        if (ok === undefined) {
          ok = this.#holds(who, list, user, permission_id) === true;
          verdicts.set(key, ok);
        }
        if (ok) heldSet.add(name);
      }
    }
    return result;
  }

  #canBudgetedSync(
    user_id: Id,
    permission: string,
    atom_id: Id,
    asking: { left: number },
    cache?: Map<string, boolean>,
  ): boolean | null {
    if (typeof asking !== "object" || asking === null || typeof asking.left !== "number" || !Number.isInteger(asking.left) || asking.left < 0) {
      throw new AtomError("input.invalid", "asking.left: a whole number >= 0");
    }
    const user = text(user_id, "user_id");
    const id = text(atom_id, "atom_id");
    const ask = this.#asker(permission);
    const atom = this.#place.get(id);
    if (!atom) return false;
    const who = this.#who();
    if (!who) return false;
    const list = this.#governing(who, atom.path);
    const permission_id = ask(atom);
    if (list === null || permission_id === null) return false;
    const key = JSON.stringify([user, list, permission_id]);
    const cached = cache?.get(key);
    if (cached !== undefined) return cached;
    const held = this.#holds(who, list, user, permission_id, asking);
    if (held === null) return null;
    cache?.set(key, held);
    return held;
  }

  #placeSync(id: Id): Place | null {
    return this.#place.get(text(id, "id")) ?? null;
  }

  #placesSync(ids: readonly Id[]): Map<Id, Place> {
    const out = new Map<Id, Place>();
    for (const rawId of ids) {
      const id = text(rawId, "id");
      if (out.has(id)) continue;
      const p = this.#place.get(id);
      if (p) out.set(id, p);
    }
    return out;
  }

  #placeByUrnSync(urn: string): Place | null {
    return this.#placeByUrn.get(text(urn, "urn")) ?? null;
  }

  #childPlaceSync(parent_id: Id | null, name: string): Place | null {
    return this.#childPlace.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name")) ?? null;
  }

  #placesOfChildrenSync(parent_id: Id | null, limit: number, after?: string, options?: { order?: "name" | "sort" }): Place[] {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const step = counted(limit);
    if (options?.order === "sort") {
      const rows =
        after === undefined
          ? this.#lookByOrder.all(parent, "", "", step)
          : (() => {
              const from = text(after, "after");
              return this.#lookByOrderFrom.all(parent, from, sortKey(from), step);
            })();
      return rows.map(({ sort_key: _sortKey, ...place }) => place);
    }
    const from = after === undefined ? "" : text(after, "after");
    return this.#look.all(parent, from, step);
  }

  #subtreeSummarySync(id: Id, limit = 10_000): SubtreeSummary | null {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
      throw new AtomError("input.invalid", "limit: a whole number from 1 to 100000");
    }
    const place = this.#placeSync(id);
    if (place === null) return null;
    const { lower, upper } = below(place.path);
    const desc = this.#subtreeBelow.all(lower, upper, limit).length;
    const more = desc >= limit;
    const count = more ? limit : 1 + desc;
    const last = this.#lastChange.get()?.n ?? 0;
    const newest = last === 0 ? null : this.#subtreeNewestChange.get(last + 1, place.path, lower, upper);
    return { count, more, newestChange: newest?.number ?? 0 };
  }

  #mapAgentTrailRow(row: {
    seq: number;
    owner_id: string;
    agent_id: string;
    atom_id: string;
    kind: string;
    at_ms: number;
    at: string;
    allowed_by: string | null;
    revision: number;
    name: string;
    type: string;
    parent_id: string | null;
    from_parent: string | null;
    atoms: number | null;
    was_doc: string | null;
    was_config: string | null;
    was_urn: string | null;
    bytes: number;
  }): AgentTrailEntry {
    return {
      seq: row.seq,
      ownerId: row.owner_id,
      agentId: row.agent_id,
      atomId: row.atom_id,
      kind: row.kind as AgentTrailKind,
      atMs: row.at_ms,
      at: row.at,
      allowedBy: row.allowed_by,
      revision: row.revision,
      name: row.name,
      type: row.type,
      parentId: row.parent_id,
      fromParent: row.from_parent,
      atoms: row.atoms,
      wasDoc: row.was_doc,
      wasConfig: row.was_config,
      wasUrn: row.was_urn,
      bytes: row.bytes,
    };
  }

  #agentTrailUsageSync(ownerId: Id, nowMs: number, limits?: AgentTrailLimits): AgentTrailUsage {
    const countLimit = limits?.maxCount ?? AGENT_TRAIL_MAX_COUNT;
    const bytesLimit = limits?.maxBytes ?? AGENT_TRAIL_MAX_BYTES;
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const row = this.#db
      .query<{ n: number; total: number }, [string, number]>(
        `select count(*) as n, coalesce(sum(bytes), 0) as total from agent_trail where owner_id = ? and at_ms > ?`,
      )
      .get(text(ownerId, "owner_id"), cutoff);
    const count = row?.n ?? 0;
    const bytes = row?.total ?? 0;
    return { count, bytes, countLimit, bytesLimit, full: count >= countLimit || bytes >= bytesLimit };
  }

  #listAgentTrailSync(
    agentId: Id,
    nowMs: number,
    options?: { afterSeq?: number; limit?: number },
  ): { entries: AgentTrailEntry[]; nextSeq: number | null } {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const id = text(agentId, "agent_id");
    const rows =
      options?.afterSeq !== undefined
        ? this.#db
            .query<any, [string, number, number, number]>(
              `select seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
               from agent_trail
               where agent_id = ? and at_ms > ? and seq < ?
               order by seq desc
               limit ?`,
            )
            .all(id, cutoff, options.afterSeq, limit + 1)
        : this.#db
            .query<any, [string, number, number]>(
              `select seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
               from agent_trail
               where agent_id = ? and at_ms > ?
               order by seq desc
               limit ?`,
            )
            .all(id, cutoff, limit + 1);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const entries = slice.map(r => this.#mapAgentTrailRow(r));
    return { entries, nextSeq: hasMore && entries.length > 0 ? entries.at(-1)!.seq : null };
  }

  #listOwnerAgentTrailSinceSync(
    ownerId: Id,
    sinceMs: number,
    nowMs: number,
    limit = 500,
  ): { entries: AgentTrailLightEntry[]; truncated: boolean } {
    if (!Number.isFinite(sinceMs)) throw new AtomError("input.invalid", "sinceMs: must be a finite number");
    if (!Number.isFinite(nowMs)) throw new AtomError("input.invalid", "nowMs: must be a finite number");
    if (!Number.isFinite(limit)) throw new AtomError("input.invalid", "limit: must be a finite number");
    const cap = Math.max(1, Math.min(1_000, Math.floor(limit)));
    const cutoff = Math.floor(nowMs) - AGENT_TRAIL_RETENTION_MS;
    const floor = Math.max(Math.floor(sinceMs), cutoff + 1);
    const id = text(ownerId, "owner_id");
    const rows = this.#db
      .query<any, [string, number, number]>(
        `select seq, owner_id, agent_id, atom_id, kind, at_ms, at, name, type, parent_id, atoms
         from agent_trail
         where owner_id = ? and at_ms >= ?
         order by at_ms desc, seq desc
         limit ?`,
      )
      .all(id, floor, cap + 1);
    const truncated = rows.length > cap;
    const slice = truncated ? rows.slice(0, cap) : rows;
    const entries: AgentTrailLightEntry[] = slice.map(r => ({
      seq: Number(r.seq),
      ownerId: r.owner_id,
      agentId: r.agent_id,
      atomId: r.atom_id,
      kind: r.kind as AgentTrailKind,
      atMs: Number(r.at_ms),
      at: r.at,
      name: r.name,
      type: r.type,
      parentId: r.parent_id ?? null,
      atoms: r.atoms === null || r.atoms === undefined ? null : Number(r.atoms),
    }));
    return { entries, truncated };
  }

  #getAgentTrailEntrySync(agentId: Id, seq: number, nowMs: number): AgentTrailEntry | null {
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const row = this.#db
      .query<any, [number, string, number]>(
        `select seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
         from agent_trail
         where seq = ? and agent_id = ? and at_ms > ?`,
      )
      .get(seq, text(agentId, "agent_id"), cutoff);
    return row ? this.#mapAgentTrailRow(row) : null;
  }

  #countAgentTrailRevisionsSync(agentId: Id, atomId: Id, afterRevision: number, upToRevision: number): number {
    if (upToRevision <= afterRevision) return 0;
    const row = this.#db
      .query<{ n: number }, [string, string, number, number]>(
        `select count(distinct revision) as n
         from agent_trail
         where agent_id = ? and atom_id = ? and revision > ? and revision <= ?`,
      )
      .get(text(agentId, "agent_id"), text(atomId, "atom_id"), afterRevision, upToRevision);
    return row?.n ?? 0;
  }

  #agentTrailCountsByAgentSync(ownerId: Id | null, nowMs: number): Map<Id, { count: number; lastAt: string | null }> {
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const rows =
      ownerId !== null
        ? this.#db
            .query<{ agent_id: string; n: number; last_at: string | null }, [string, number]>(
              `select agent_id, count(*) as n, max(at) as last_at
               from agent_trail
               where owner_id = ? and at_ms > ?
               group by agent_id`,
            )
            .all(text(ownerId, "owner_id"), cutoff)
        : this.#db
            .query<{ agent_id: string; n: number; last_at: string | null }, [number]>(
              `select agent_id, count(*) as n, max(at) as last_at
               from agent_trail
               where at_ms > ?
               group by agent_id`,
            )
            .all(cutoff);
    const out = new Map<Id, { count: number; lastAt: string | null }>();
    for (const r of rows) out.set(r.agent_id, { count: r.n, lastAt: r.last_at });
    return out;
  }

  #listAgentReadsSync(agentId: Id, cutoffDay: string): AgentReadDay[] {
    const rows = this.#db
      .query<{ day: string; count: number }, [string, string]>(
        `select day, count from agent_reads where agent_id = ? and day >= ? order by day desc`,
      )
      .all(text(agentId, "agent_id"), text(cutoffDay, "cutoff_day"));
    return rows.map(r => ({ day: r.day, count: r.count }));
  }

  #agentReadTotalsByAgentSync(ownerId: Id | null, cutoffDay: string): Map<Id, number> {
    const day = text(cutoffDay, "cutoff_day");
    const rows =
      ownerId !== null
        ? this.#db
            .query<{ agent_id: string; total: number }, [string, string]>(
              `select agent_id, coalesce(sum(count), 0) as total
               from agent_reads
               where owner_id = ? and day >= ?
               group by agent_id`,
            )
            .all(text(ownerId, "owner_id"), day)
        : this.#db
            .query<{ agent_id: string; total: number }, [string]>(
              `select agent_id, coalesce(sum(count), 0) as total
               from agent_reads
               where day >= ?
               group by agent_id`,
            )
            .all(day);
    const out = new Map<Id, number>();
    for (const r of rows) out.set(r.agent_id, r.total);
    return out;
  }

  #recordAgentTrailSync(entry: AgentTrailInput, limits?: AgentTrailLimits): number {
    const maxCount = limits?.maxCount ?? AGENT_TRAIL_MAX_COUNT;
    const maxBytes = limits?.maxBytes ?? AGENT_TRAIL_MAX_BYTES;
    const ownerId = text(entry.ownerId, "owner_id");
    const agentId = text(entry.agentId, "agent_id");
    const atomId = text(entry.atomId, "atom_id");
    const cutoff = entry.atMs - AGENT_TRAIL_RETENTION_MS;
    this.#db.query(`delete from agent_trail where owner_id = ? and at_ms <= ?`).run(ownerId, cutoff);
    const entryBytes = agentTrailEntryBytes(entry);
    const cur = this.#db
      .query<{ n: number; total: number }, [string]>(
        `select count(*) as n, coalesce(sum(bytes), 0) as total from agent_trail where owner_id = ?`,
      )
      .get(ownerId);
    const count = cur?.n ?? 0;
    const bytes = cur?.total ?? 0;
    if (count + 1 > maxCount || bytes + entryBytes > maxBytes) {
      throw new AtomError("agent.trail_full");
    }
    const inserted = this.#db
      .query<
        { seq: number },
        [
          string,
          string,
          string,
          string,
          number,
          string,
          string | null,
          number,
          string,
          string,
          string | null,
          string | null,
          number | null,
          string | null,
          string | null,
          string | null,
          number,
        ]
      >(
        `insert into agent_trail (
           owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision,
           name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         returning seq`,
      )
      .get(
        ownerId,
        agentId,
        atomId,
        entry.kind,
        entry.atMs,
        entry.at,
        entry.allowedBy,
        entry.revision,
        entry.name,
        entry.type,
        entry.parentId,
        entry.fromParent,
        entry.atoms,
        entry.wasDoc,
        entry.wasConfig,
        entry.wasUrn,
        entryBytes,
      );
    return inserted!.seq;
  }

  #deleteAgentTrailAndReadsSync(filter: { agentId: Id } | { ownerId: Id }): void {
    if ("agentId" in filter) {
      const id = text(filter.agentId, "agent_id");
      this.#db.query(`delete from agent_trail where agent_id = ?`).run(id);
      this.#db.query(`delete from agent_reads where agent_id = ?`).run(id);
    } else {
      const id = text(filter.ownerId, "owner_id");
      this.#db.query(`delete from agent_trail where owner_id = ?`).run(id);
      this.#db.query(`delete from agent_reads where owner_id = ?`).run(id);
    }
  }

  #mapBinRow(row: {
    id: string;
    owner_id: string | null;
    was_owner: string | null;
    by: string | null;
    by_via: string | null;
    by_allowed_by: string | null;
    from_parent: string | null;
    name: string;
    root_id: string;
    root_type: string;
    at: number;
    atoms: number;
    bytes: number;
    share_count: number;
  }): BinEntry {
    return {
      id: row.id,
      ownerId: row.owner_id,
      wasOwner: row.was_owner,
      by: row.by,
      byVia: row.by_via,
      byAllowedBy: row.by_allowed_by,
      fromParent: row.from_parent,
      name: row.name,
      rootId: row.root_id,
      rootType: row.root_type,
      at: row.at,
      atoms: row.atoms,
      bytes: row.bytes,
      shareCount: row.share_count,
    };
  }

  #subtreeBinStatsSync(atomId: Id, maxAtoms: number, maxBytes: number): SubtreeBinStats | null {
    const place = this.#place.get(text(atomId, "id"));
    if (!place) return null;
    const { lower, upper } = below(place.path);
    const rows = this.#db
      .query<
        { system: number; type: string; urn: string | null; bytes: number },
        [string, string, string, number]
      >(
        `select system, type, urn, (length(cast(doc as blob)) + coalesce(length(cast(config as blob)), 0)) as bytes
         from atom
         where path = ?1 or (path >= ?2 and path < ?3)
         limit ?4`,
      )
      .all(place.path, lower, upper, maxAtoms + 1);
    let bytes = 0;
    let hasSystem = false;
    let hasUserDir = false;
    const typeSet = new Set<string>();
    const urns: string[] = [];
    for (const r of rows) {
      bytes += r.bytes;
      if (r.system === 1) hasSystem = true;
      if (r.type === "atom.user.directory") hasUserDir = true;
      typeSet.add(r.type);
      if (r.urn !== null) urns.push(r.urn);
    }
    const exceeded = rows.length > maxAtoms || bytes > maxBytes;
    return { atoms: rows.length, bytes, exceeded, hasSystem, hasUserDir, types: [...typeSet], urns };
  }

  #getBinEntrySync(binId: Id, nowMs: number): BinEntry | null {
    const cutoff = nowMs - BIN_RETENTION_MS;
    const row = this.#db
      .query<any, [string, number]>(
        `select id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
         from bin
         where id = ? and at > ?`,
      )
      .get(text(binId, "id"), cutoff);
    return row ? this.#mapBinRow(row) : null;
  }

  #listBinSync(ownerId: Id | null, nowMs: number, page?: PageRequest): { entries: BinEntry[]; next: string | null } {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const list = listOf("bin", ownerKey);
    const { after, limit } = asked(page);
    const cutoff = nowMs - BIN_RETENTION_MS;
    let rows: any[];
    if (after === null) {
      rows = this.#db
        .query<any, [string, number, number]>(
          `select id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
           from bin
           where coalesce(owner_id, '') = ?1 and at > ?2
           order by at desc, id desc
           limit ?3`,
        )
        .all(ownerKey, cutoff, limit + 1);
    } else {
      const opened = this.#marks.open(list, after);
      const sep = opened.indexOf("|");
      const cursorAt = Number(opened.slice(0, sep));
      const cursorId = opened.slice(sep + 1);
      rows = this.#db
        .query<any, [string, number, number, string, number]>(
          `select id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
           from bin
           where coalesce(owner_id, '') = ?1 and at > ?2 and (at < ?3 or (at = ?3 and id < ?4))
           order by at desc, id desc
           limit ?5`,
        )
        .all(ownerKey, cutoff, cursorAt, cursorId, limit + 1);
    }
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const entries = slice.map(r => this.#mapBinRow(r));
    const last = entries.at(-1);
    const next = hasMore && last !== undefined ? this.#marks.seal(list, `${last.at}|${last.id}`) : null;
    return { entries, next };
  }

  #binAtomsSync(binId: Id): BinAtomRow[] {
    const rows = this.#db
      .query<any, [string, number]>(
        `select id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
         from bin_atom
         where bin_id = ?
         order by path asc
         limit ?`,
      )
      .all(text(binId, "bin_id"), BIN_MAX_ATOMS);
    return rows.map(r => ({ ...r, system: r.system === 1 }));
  }

  #binGrantsSync(binId: Id): BinGrantRow[] {
    const rows = this.#db
      .query<{ atom_id: string; kind: string; principal_id: string; role_id: string }, [string]>(
        `select atom_id, kind, principal_id, role_id
         from bin_grant
         where bin_id = ?
         order by atom_id asc`,
      )
      .all(text(binId, "bin_id"));
    return rows.map(r => ({
      atomId: r.atom_id,
      kind: r.kind as BinGrantRow["kind"],
      principalId: r.principal_id,
      roleId: r.role_id,
    }));
  }

  #binGrantSnapshotSync(listedAtomIds: readonly Id[]): BinGrantRow[] {
    if (listedAtomIds.length === 0) return [];
    const rbac = this.#placeByUrn.get("rbac");
    if (!rbac) return [];
    const uniqueSorted = [...new Set(listedAtomIds.map(id => text(id, "atom_id")))].sort();
    const grantsStmt = this.#db.query<{ type: string; name: string; doc: string }, [string]>(
      `select type, name, doc from atom
       where coalesce(parent_id, '') = ? and type in ('atom.rbac.user', 'atom.rbac.group')
       order by name asc`,
    );
    const out: BinGrantRow[] = [];
    for (const atomId of uniqueSorted) {
      const list = this.#child.get(rbac.id, atomId);
      if (!list || list.type !== GRANT_LIST) continue;
      out.push({ atomId, kind: "list", principalId: "", roleId: "" });
      for (const g of grantsStmt.all(list.id)) {
        const roleId = roleOf(g.doc) ?? "";
        if (g.type === GRANT_TO_USER) {
          out.push({ atomId, kind: "user", principalId: g.name, roleId });
        } else if (g.type === GRANT_TO_GROUP) {
          out.push({ atomId, kind: "group", principalId: g.name, roleId });
        }
      }
    }
    return out;
  }

  #binIdsTakenSync(binId: Id): boolean {
    const found = this.#db
      .query<{ one: number }, [string]>(
        `select 1 as one from bin_atom ba
         where ba.bin_id = ? and exists (select 1 from atom a where a.id = ba.id)
         limit 1`,
      )
      .get(text(binId, "bin_id"));
    return found !== null;
  }

  #binUsageSync(ownerId: Id | null, nowMs: number): { entries: number; bytes: number } {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const cutoff = nowMs - BIN_RETENTION_MS;
    const row = this.#db
      .query<{ n: number; total: number }, [string, number]>(
        `select count(*) as n, coalesce(sum(bytes), 0) as total
         from bin
         where coalesce(owner_id, '') = ?1 and at > ?2`,
      )
      .get(ownerKey, cutoff);
    return { entries: row?.n ?? 0, bytes: row?.total ?? 0 };
  }

  #deleteBinIdsSync(ids: readonly Id[]): void {
    if (ids.length === 0) return;
    const json = JSON.stringify(ids);
    // Remove drafts and opened rows of permanently purged/deleted Bin atoms first (uses draft_ix_atom / opened_ix_atom).
    this.#db
      .query(`delete from draft where atom_id in (select id from bin_atom where bin_id in (select value from json_each(?)))`)
      .run(json);
    this.#db
      .query(`delete from opened where atom_id in (select id from bin_atom where bin_id in (select value from json_each(?)))`)
      .run(json);
    // Remove bin rows first so an entry is never half-purged, then its grants, link anchors, and atoms (all in the same tx).
    this.#db.query(`delete from bin where id in (select value from json_each(?))`).run(json);
    this.#db.query(`delete from bin_grant where bin_id in (select value from json_each(?))`).run(json);
    this.#db.query(`delete from bin_link where bin_id in (select value from json_each(?))`).run(json);
    this.#db.query(`delete from bin_atom where bin_id in (select value from json_each(?))`).run(json);
  }

  #purgeExpiredBinStepSync(nowMs: number, limits?: BinPurgeLimits): BinPurgeResult {
    const cutoff = nowMs - BIN_RETENTION_MS;
    const maxAtoms = limits?.maxAtoms ?? BIN_PURGE_MAX_ATOMS;
    const maxBytes = limits?.maxBytes ?? BIN_PURGE_MAX_BYTES;
    const candidates = this.#db
      .query<{ id: string; atoms: number; bytes: number }, [number]>(
        `select id, atoms, bytes from bin where at <= ? order by at asc, id asc limit 200`,
      )
      .all(cutoff);
    if (candidates.length === 0) {
      return { purgedEntries: 0, purgedAtoms: 0, purgedBytes: 0, more: false };
    }
    const chosen: Id[] = [];
    let purgedAtoms = 0;
    let purgedBytes = 0;
    for (const c of candidates) {
      if (chosen.length > 0 && (purgedAtoms + c.atoms > maxAtoms || purgedBytes + c.bytes > maxBytes)) {
        break;
      }
      chosen.push(c.id);
      purgedAtoms += c.atoms;
      purgedBytes += c.bytes;
    }
    this.#deleteBinIdsSync(chosen);
    const remaining = this.#db.query<{ one: number }, [number]>(`select 1 as one from bin where at <= ? limit 1`).get(cutoff);
    return { purgedEntries: chosen.length, purgedAtoms, purgedBytes, more: remaining !== null };
  }

  #moveToBinSync(ws: WriteState, input: MoveToBinInput): { removed: number; binId: Id } {
    this.#purgeExpiredBinStepSync(input.at);
    const maxEntries = input.limits?.maxEntries ?? BIN_OWNER_MAX_ENTRIES;
    const maxBytes = input.limits?.maxBytes ?? BIN_OWNER_MAX_BYTES;
    const usage = this.#binUsageSync(input.ownerId, input.at);
    if (usage.entries + 1 > maxEntries || usage.bytes + input.bytes > maxBytes) {
      throw new AtomError("bin.full");
    }
    const row = this.#existing(text(input.atomId, "id"));
    const { lower, upper } = below(row.path);

    this.#db
      .query(
        `insert into bin (id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count)
         values (?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.binId,
        input.ownerId,
        input.by,
        input.byVia,
        input.byAllowedBy,
        input.fromParent,
        input.name,
        input.rootId,
        input.rootType,
        input.at,
        input.atoms,
        input.bytes,
        input.shareCount,
      );

    if (input.grants.length > 0) {
      const insertGrant = this.#db.query(
        `insert into bin_grant (bin_id, atom_id, kind, principal_id, role_id) values (?, ?, ?, ?, ?)`,
      );
      for (const g of input.grants) {
        insertGrant.run(input.binId, g.atomId, g.kind, g.principalId, g.roleId);
      }
    }

    // #297: copy subtree directly via INSERT ... SELECT — zero whole-subtree JSON built in memory.
    this.#db
      .query(
        `insert into bin_atom (bin_id, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
         select ?1, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
         from atom
         where path = ?2 or (path >= ?3 and path < ?4)`,
      )
      .run(input.binId, row.path, lower, upper);

    // GR1–GR2 (Format 18): snapshot outgoing & incoming `'link'` anchors AND waiting links (`to_id = ''`) BEFORE `#removeSync` deletes/demotes them.
    const goneIds = this.#db
      .query<{ id: string }, [string, string, string]>(`select id from atom where path = ?1 or (path >= ?2 and path < ?3)`)
      .all(row.path, lower, upper)
      .map(r => r.id);
    if (goneIds.length > 0) {
      const idsJson = JSON.stringify(goneIds);
      this.#db
        .query(
          `insert or ignore into bin_link (bin_id, from_id, key, to_id)
           select ?1, from_id, anchor_key, to_id from atom_edge
           where kind = 'link' and from_id in (select value from json_each(?2))
           union
           select ?1, from_id, anchor_key, to_id from atom_edge
           where kind = 'link' and to_id in (select value from json_each(?2))`,
        )
        .run(input.binId, idsJson);
      this.#db
        .query(
          `insert or ignore into bin_link (bin_id, from_id, key, to_id)
           select ?1, from_id, key, '' from atom_link_pending
           where from_id in (select value from json_each(?2))`,
        )
        .run(input.binId, idsJson);
    }

    // Keep drafts and opened rows while in Bin so Undo/Restore preserves them.
    const removed = this.#removeSync(ws, input.atomId, input.asked, true);
    return { removed, binId: input.binId };
  }

  // ---- GR1–GR3 (Format 18): edge, pending, bin_link, and set-based lookup helpers ----

  #cleanGoingLinksSync(ws: WriteState, goneIds: readonly string[]): void {
    if (goneIds.length === 0) return;
    const idsJson = JSON.stringify(goneIds);
    // Exact order (GR2, GR10): 1) wake cursors, 2) outgoing edges (all kinds, so internal links are not demoted),
    // 3) outgoing pending, 4) demote remaining incoming `'link'` and `'supersedes'` rows to pending, 5) delete remaining incoming edges.
    this.#db.query(`delete from link_wake where atom_id in (select value from json_each(?1))`).run(idsJson);
    this.#db.query(`delete from atom_edge where from_id in (select value from json_each(?1))`).run(idsJson);
    this.#db.query(`delete from atom_link_pending where from_id in (select value from json_each(?1))`).run(idsJson);
    const demoted = this.#db
      .query(
        `insert into atom_link_pending (from_id, key)
         select from_id, anchor_key from atom_edge
         where to_id in (select value from json_each(?1)) and kind in ('link', 'supersedes')
         on conflict do nothing`,
      )
      .run(idsJson);
    if (demoted.changes > 0) ws.linkPendingAdded = true;
    this.#db.query(`delete from atom_edge where to_id in (select value from json_each(?1))`).run(idsJson);
    this.#deleteAllTagsSync(goneIds);
  }

  #edgesFromSync(fromIds: readonly Id[], kind?: EdgeKind): EdgeRow[] {
    if (fromIds.length === 0) return [];
    const idsJson = JSON.stringify(fromIds);
    if (kind !== undefined) {
      return this.#db
        .query<EdgeRow, [string, string]>(
          `select from_id, kind, anchor_key, to_id, weight from atom_edge
           where from_id in (select value from json_each(?1)) and kind = ?2
           order by from_id asc, anchor_key asc, to_id asc`,
        )
        .all(idsJson, kind);
    }
    return this.#db
      .query<EdgeRow, [string]>(
        `select from_id, kind, anchor_key, to_id, weight from atom_edge
         where from_id in (select value from json_each(?1))
         order by from_id asc, kind asc, anchor_key asc, to_id asc`,
      )
      .all(idsJson);
  }

  #atomPlacesMetaSync(ids: readonly Id[]): Map<Id, PlaceMeta> {
    const out = new Map<Id, PlaceMeta>();
    if (ids.length === 0) return out;
    const unique: Id[] = [];
    const seen = new Set<Id>();
    for (const rawId of ids) {
      const id = text(rawId, "id");
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    const stmt = this.#db.query<PlaceMeta, [string]>(
      `select id, parent_id, path, name, type, system, updated_at from atom where id in (select value from json_each(?1))`,
    );
    const BATCH = 500;
    for (let i = 0; i < unique.length; i += BATCH) {
      const chunk = unique.slice(i, i + BATCH);
      for (const row of stmt.all(JSON.stringify(chunk))) {
        out.set(row.id, row);
      }
    }
    return out;
  }

  #edgesFromBoundedSync(fromId: Id, limit: number, kinds?: readonly EdgeKind[]): EdgeRow[] {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    if (kinds !== undefined && kinds.length === 0) return [];
    if (kinds !== undefined) {
      return this.#db
        .query<EdgeRow, [string, string, number]>(
          `select from_id, kind, anchor_key, to_id, weight from atom_edge
           where from_id = ?1 and kind in (select value from json_each(?2))
           order by kind asc, anchor_key asc, to_id asc
           limit ?3`,
        )
        .all(text(fromId, "from_id"), JSON.stringify(kinds), safeLimit);
    }
    return this.#db
      .query<EdgeRow, [string, number]>(
        `select from_id, kind, anchor_key, to_id, weight from atom_edge
         where from_id = ?1
         order by kind asc, anchor_key asc, to_id asc
         limit ?2`,
      )
      .all(text(fromId, "from_id"), safeLimit);
  }

  #backlinkFromIdsPageSync(toId: Id, kind: EdgeKind, afterFromId: string, limit: number): Id[] {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    const rows = this.#db
      .query<{ from_id: Id }, [string, string, string, number]>(
        `select from_id from atom_edge
         where to_id = ?1 and kind = ?2 and from_id > ?3
         group by from_id
         order by from_id asc
         limit ?4`,
      )
      .all(text(toId, "to_id"), kind, afterFromId, safeLimit);
    return rows.map(r => r.from_id);
  }

  #supersedesIncomingBatchSync(targetIds: readonly Id[], capPerTarget = 64, capTotal = 2_000): SupersedesIncomingBatch {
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
    const idsJson = JSON.stringify(unique);
    const safePerTarget = Math.floor(capPerTarget);
    const safeTotal = Math.floor(capTotal);
    const rows = this.#db
      .query<{ to_id: Id; from_id: Id; rn: number }, [string, number, number]>(
        `select to_id, from_id, rn from (
           select to_id, from_id,
                  row_number() over (partition by to_id order by from_id asc) as rn
           from (
             select to_id, from_id
             from atom_edge
             where kind = 'supersedes' and to_id in (select value from json_each(?1))
             group by to_id, from_id
           )
         )
         where rn <= ?2
         order by rn asc, to_id asc, from_id asc
         limit ?3`,
      )
      .all(idsJson, safePerTarget + 1, safeTotal + 1);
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

  #supersedesOutgoingPairsSync(fromIds: readonly Id[], toIds: readonly Id[]): Set<string> {
    const pairs = new Set<string>();
    if (fromIds.length === 0 || toIds.length === 0) return pairs;
    const rows = this.#db
      .query<{ from_id: Id; to_id: Id }, [string, string]>(
        `select distinct from_id, to_id
         from atom_edge
         where kind = 'supersedes'
           and from_id in (select value from json_each(?1))
           and to_id in (select value from json_each(?2))
         order by from_id asc, to_id asc`,
      )
      .all(JSON.stringify([...new Set(fromIds)]), JSON.stringify([...new Set(toIds)]));
    for (const r of rows) pairs.add(`${r.from_id}\0${r.to_id}`);
    return pairs;
  }

  // ---- GR8 (Format 20): tag sync and index-backed read helpers ----

  #isMarkdownType(typeName: string): boolean {
    if (typeName === "atom.file.markdown") return true;
    return this.#searchPathsOf(typeName).some(p => p.kind === "fields");
  }

  #replaceFrontmatterTagsSync(atomId: Id, tags: readonly ParsedTag[]): void {
    this.#db.query(`delete from atom_tag where atom_id = ?1 and source = 'frontmatter'`).run(atomId);
    if (tags.length === 0) return;
    const put = this.#db.prepare<unknown, [string, string, string]>(
      `insert or replace into atom_tag (atom_id, tag_key, display, source) values (?1, ?2, ?3, 'frontmatter')`,
    );
    for (const tag of tags) put.run(atomId, tag.tag_key, tag.display);
  }

  #syncTagsOnSaveSync(
    atomId: Id,
    prevDoc: string,
    prevType: string,
    nextDoc: string,
    nextType: string,
    wasIndexed: boolean,
    isIndexed: boolean,
  ): void {
    const prevMaybe = wasIndexed && prevDoc.includes('"tags"') && this.#isMarkdownType(prevType);
    const nextMaybe = isIndexed && nextDoc.includes('"tags"') && this.#isMarkdownType(nextType);
    if (!prevMaybe && !nextMaybe) return;
    const prevTags = prevMaybe ? extractFrontmatterTagsFromDocJson(prevDoc) : [];
    const nextTags = nextMaybe ? extractFrontmatterTagsFromDocJson(nextDoc) : [];
    if (sameParsedTags(prevTags, nextTags)) return;
    this.#replaceFrontmatterTagsSync(atomId, nextTags);
  }

  #deleteAllTagsSync(atomIds: readonly string[]): void {
    if (atomIds.length === 0) return;
    const del = this.#db.prepare<unknown, [string]>(`delete from atom_tag where atom_id in (select value from json_each(?1))`);
    for (let i = 0; i < atomIds.length; i += 500) {
      del.run(JSON.stringify(atomIds.slice(i, i + 500)));
    }
  }

  #tagsOfAtomSync(atomId: Id): Array<{ tag_key: string; display: string; source: TagSource }> {
    return this.#db
      .query<{ tag_key: string; display: string; source: TagSource }, [string]>(
        `select tag_key, display, source from atom_tag
         where atom_id = ?1
         order by tag_key asc, source asc`,
      )
      .all(text(atomId, "atom_id"));
  }

  #tagsOfAtomsSync(atomIds: readonly Id[]): AtomTagRow[] {
    if (atomIds.length === 0) return [];
    const unique: Id[] = [];
    const seen = new Set<Id>();
    for (const rawId of atomIds) {
      const id = text(rawId, "id");
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    const stmt = this.#db.query<AtomTagRow, [string]>(
      `select atom_id, tag_key, display, source from atom_tag
       where atom_id in (select value from json_each(?1))
       order by atom_id asc, tag_key asc, source asc`,
    );
    const out: AtomTagRow[] = [];
    for (let i = 0; i < unique.length; i += 500) {
      for (const row of stmt.all(JSON.stringify(unique.slice(i, i + 500)))) {
        out.push(row);
      }
    }
    return out;
  }

  #tagAtomIdsPageSync(tagKey: string, afterAtomId: string, limit: number, afterSource?: string): Array<{ atom_id: Id; display: string; source: TagSource }> {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    const key = text(tagKey, "tag_key");
    if (afterSource !== undefined && afterSource.length > 0) {
      return this.#db
        .query<{ atom_id: Id; display: string; source: TagSource }, [string, string, string, number]>(
          `select atom_id, display, source from atom_tag
           where tag_key = ?1 and (atom_id, source) > (?2, ?3)
           order by atom_id asc, source asc
           limit ?4`,
        )
        .all(key, afterAtomId, afterSource, safeLimit);
    }
    return this.#db
      .query<{ atom_id: Id; display: string; source: TagSource }, [string, string, number]>(
        `select atom_id, display, source from atom_tag
         where tag_key = ?1 and atom_id > ?2
         order by atom_id asc, source asc
         limit ?3`,
      )
      .all(key, afterAtomId, safeLimit);
  }

  #tagKeyPageSync(opts: { prefix?: string; afterKey: string; afterAtomId: string; afterSource?: string; limit: number }): AtomTagRow[] {
    if (opts.limit <= 0) return [];
    const safeLimit = Math.floor(opts.limit);
    const hasCursor = opts.afterKey.length > 0 || opts.afterAtomId.length > 0;
    const hasSource = opts.afterSource !== undefined && opts.afterSource.length > 0;
    if (opts.prefix !== undefined && opts.prefix.length > 0) {
      const upper = `${opts.prefix}\u{10FFFF}`;
      if (!hasCursor) {
        return this.#db
          .query<AtomTagRow, [string, string, number]>(
            `select tag_key, atom_id, display, source from atom_tag
             where tag_key >= ?1 and tag_key < ?2
             order by tag_key asc, atom_id asc, source asc
             limit ?3`,
          )
          .all(opts.prefix, upper, safeLimit);
      }
      if (hasSource) {
        return this.#db
          .query<AtomTagRow, [string, string, string, string, string, number]>(
            `select tag_key, atom_id, display, source from atom_tag
             where tag_key >= ?1 and tag_key < ?2 and (tag_key, atom_id, source) > (?3, ?4, ?5)
             order by tag_key asc, atom_id asc, source asc
             limit ?6`,
          )
          .all(opts.prefix, upper, opts.afterKey, opts.afterAtomId, opts.afterSource!, safeLimit);
      }
      return this.#db
        .query<AtomTagRow, [string, string, string, string, number]>(
          `select tag_key, atom_id, display, source from atom_tag
           where tag_key >= ?1 and tag_key < ?2 and (tag_key, atom_id) > (?3, ?4)
           order by tag_key asc, atom_id asc, source asc
           limit ?5`,
        )
        .all(opts.prefix, upper, opts.afterKey, opts.afterAtomId, safeLimit);
    }
    if (!hasCursor) {
      return this.#db
        .query<AtomTagRow, [number]>(
          `select tag_key, atom_id, display, source from atom_tag
           order by tag_key asc, atom_id asc, source asc
           limit ?1`,
        )
        .all(safeLimit);
    }
    if (hasSource) {
      return this.#db
        .query<AtomTagRow, [string, string, string, number]>(
          `select tag_key, atom_id, display, source from atom_tag
           where (tag_key, atom_id, source) > (?1, ?2, ?3)
           order by tag_key asc, atom_id asc, source asc
           limit ?4`,
        )
        .all(opts.afterKey, opts.afterAtomId, opts.afterSource!, safeLimit);
    }
    return this.#db
      .query<AtomTagRow, [string, string, number]>(
        `select tag_key, atom_id, display, source from atom_tag
         where (tag_key, atom_id) > (?1, ?2)
         order by tag_key asc, atom_id asc, source asc
         limit ?3`,
      )
      .all(opts.afterKey, opts.afterAtomId, safeLimit);
  }

  #markdownTypeNamesSync(): string[] {
    const out = new Set<string>(["atom.file.markdown"]);
    for (const [typeName, paths] of this.#allTypeSearchPaths()) {
      if (paths.some(p => p.kind === "fields")) out.add(typeName);
    }
    return [...out].sort();
  }

  #atomIdsByTypesPageSync(types: readonly string[], afterId: string, limit: number): Id[] {
    if (limit <= 0 || types.length === 0) return [];
    const safeLimit = Math.floor(limit);
    const stmt = this.#db.query<{ id: Id }, [string, string, number]>(
      `select id from atom where type = ?1 and id > ?2 order by id asc limit ?3`,
    );
    const ids = new Set<Id>();
    for (const t of types) {
      for (const row of stmt.all(t, afterId, safeLimit)) ids.add(row.id);
    }
    return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, safeLimit);
  }

  #pendingLinksFromSync(fromIds: readonly Id[]): PendingLinkRow[] {
    if (fromIds.length === 0) return [];
    return this.#db
      .query<PendingLinkRow, [string]>(
        `select from_id, key from atom_link_pending
         where from_id in (select value from json_each(?1))
         order by from_id asc, key asc`,
      )
      .all(JSON.stringify(fromIds));
  }

  #pendingLinksExistSync(pairs: readonly { from_id: Id; key: string }[]): Set<string> {
    const out = new Set<string>();
    if (pairs.length === 0) return out;
    const stmt = this.#db.prepare<{ one: number }, [string, string]>(
      `select 1 as one from atom_link_pending where from_id = ?1 and key = ?2`,
    );
    for (const p of pairs) {
      if (stmt.get(p.from_id, p.key) !== null) out.add(`${p.from_id}\0${p.key}`);
    }
    return out;
  }

  #binLinksSync(binId: Id): BinLinkRow[] {
    return this.#db
      .query<BinLinkRow, [string]>(
        `select bin_id, from_id, key, to_id from bin_link where bin_id = ?1 order by from_id asc, key asc, to_id asc`,
      )
      .all(text(binId, "bin_id"));
  }

  #placesByUrnSync(urns: readonly string[]): Map<string, Place> {
    const out = new Map<string, Place>();
    if (urns.length === 0) return out;
    const unique = [...new Set(urns)];
    const rows = this.#db
      .query<Place & { urn: string }, [string]>(
        `select id, parent_id, path, name, type, system, urn from atom where urn in (select value from json_each(?1))`,
      )
      .all(JSON.stringify(unique));
    for (const r of rows) out.set(r.urn, { id: r.id, parent_id: r.parent_id, path: r.path, name: r.name, type: r.type, system: r.system });
    return out;
  }

  #childrenByExactNamesSync(pairs: readonly { parent_id: Id | null; name: string }[]): Place[] {
    if (pairs.length === 0) return [];
    const seen = new Set<string>();
    const out: Place[] = [];
    for (const p of pairs) {
      const parentKey = p.parent_id ?? ROOTS;
      const dedup = `${parentKey}\0${p.name}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      const row = this.#childPlace.get(parentKey, p.name);
      if (row) out.push(row);
    }
    return out;
  }

  /** GR1 (ST8): validates and inserts a batch of imported `'link'` rows (first valid row wins per `(from, key)`). */
  #applyImportedLinksSync(
    batch: readonly ExportLinkRow[],
    seenKeysByFrom: Map<Id, Set<string>>,
    unindexedFolderIds: ReadonlySet<Id>,
  ): number {
    const candidates: ExportLinkRow[] = [];
    const fromIds = new Set<Id>();
    for (const row of batch) {
      if (
        (typeof row.from === "string" && row.from.includes("\u0000")) ||
        (typeof row.key === "string" && row.key.includes("\u0000")) ||
        (typeof row.to === "string" && row.to.includes("\u0000"))
      ) {
        throw new AtomError("input.invalid", "link row contains NUL byte");
      }
      if (!isValidImportedLinkRow(row)) continue;
      const seen = seenKeysByFrom.get(row.from);
      if (seen !== undefined && (seen.has(row.key) || seen.size >= EDGE_CAP_PER_KIND)) continue;
      candidates.push(row);
      fromIds.add(row.from);
    }
    if (candidates.length === 0) return 0;

    const isUnindexedPath = (p: string): boolean => {
      if (unindexedFolderIds.size === 0) return false;
      return p.split(SEPARATOR).some(seg => unindexedFolderIds.has(seg));
    };

    let inserted = 0;
    const fromById = new Map<Id, { path: string; keys: Set<string> }>();
    try {
      const docRows = this.#atomDocsByIds.all(JSON.stringify([...fromIds]));
      for (const r of docRows) {
        if (isUnindexedPath(r.path)) continue;
        fromById.set(r.id, { path: r.path, keys: extractLinkKeysFromDocJson(r.doc) });
      }
      for (const row of candidates) {
        const fromInfo = fromById.get(row.from);
        if (!fromInfo || !fromInfo.keys.has(row.key)) continue;
        const toPlace = this.#place.get(row.to);
        if (!toPlace || isUnindexedPath(toPlace.path)) continue;
        let seen = seenKeysByFrom.get(row.from);
        if (seen !== undefined && (seen.has(row.key) || seen.size >= EDGE_CAP_PER_KIND)) continue;
        if (seen === undefined) {
          seen = new Set<string>();
          seenKeysByFrom.set(row.from, seen);
        }
        seen.add(row.key);
        this.#insertLinkEdgeIgnored.run(row.from, row.key, row.to);
        inserted++;
      }
      return inserted;
    } catch (error) {
      throw nameOf(error);
    }
  }

  #unindexedIdsSync(): ReadonlySet<Id> {
    const out = new Set<Id>();
    const listed = this.#listed();
    if (listed.length === 0) return out;
    for (const p of this.#placesByUrnSync(listed).values()) out.add(p.id);
    return out;
  }

  #childrenByFoldedKeysSync(parentIds: readonly (Id | null)[], foldedKeys: readonly string[], perKeyLimit: number): FoldedLookupResult {
    const rawCountByNormKey = new Map<string, number>();
    if (parentIds.length === 0 || foldedKeys.length === 0 || perKeyLimit <= 0) return { rows: [], rawCountByNormKey, rawTotal: 0 };
    const parentSet = new Set(parentIds.map(p => p ?? ROOTS));
    const wanted = new Set(foldedKeys);
    const stmt = this.#db.prepare<LinkCandidate, [string, number]>(
      `select nk.key, a.id, a.parent_id, a.path, a.name, a.type, a.system
       from name_key nk
       join atom a on a.id = nk.id
       where nk.word = 0 and nk.key = ?1
       order by nk.id asc
       limit ?2`,
    );
    const out: LinkCandidate[] = [];
    const seenNorm = new Set<string>();
    let rawTotal = 0;
    for (const fk of foldedKeys) {
      const normKey = normalizeNameSep(fk);
      if (seenNorm.has(normKey)) continue;
      seenNorm.add(normKey);
      const rows = stmt.all(normKey, perKeyLimit);
      rawCountByNormKey.set(normKey, rows.length);
      rawTotal += rows.length;
      for (const r of rows) {
        if (!parentSet.has(r.parent_id ?? ROOTS)) continue;
        const rf = fold(r.name);
        if (wanted.has(rf)) out.push({ ...r, key: rf });
      }
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { rows: out, rawCountByNormKey, rawTotal };
  }

  #atomsByFoldedKeysSync(foldedKeys: readonly string[], perKeyLimit: number, totalLimit: number): FoldedLookupResult {
    const rawCountByNormKey = new Map<string, number>();
    if (foldedKeys.length === 0 || perKeyLimit <= 0 || totalLimit <= 0) return { rows: [], rawCountByNormKey, rawTotal: 0 };
    const wanted = new Set(foldedKeys);
    const stmt = this.#db.prepare<LinkCandidate, [string, number]>(
      `select nk.key, a.id, a.parent_id, a.path, a.name, a.type, a.system
       from name_key nk
       join atom a on a.id = nk.id
       where nk.word = 0 and nk.key = ?1
       order by nk.id asc
       limit ?2`,
    );
    const out: LinkCandidate[] = [];
    const seenNorm = new Set<string>();
    let rawTotal = 0;
    for (const fk of foldedKeys) {
      const normKey = normalizeNameSep(fk);
      if (seenNorm.has(normKey)) continue;
      seenNorm.add(normKey);
      const left = totalLimit - rawTotal;
      if (left <= 0) break;
      const rows = stmt.all(normKey, Math.min(perKeyLimit, left));
      rawCountByNormKey.set(normKey, rows.length);
      rawTotal += rows.length;
      for (const r of rows) {
        const rf = fold(r.name);
        if (wanted.has(rf)) out.push({ ...r, key: rf });
      }
    }
    return { rows: out, rawCountByNormKey, rawTotal };
  }

  #childrenPlacesBoundedSync(parentIds: readonly (Id | null)[], perParentLimit: number, totalLimit: number): FolderScanResult {
    const overflowedParents = new Set<Id | null>();
    if (parentIds.length === 0 || perParentLimit <= 0 || totalLimit <= 0) {
      return { rows: [], overflowedParents, hitTotalLimit: false };
    }
    const stmt = this.#db.prepare<Place, [string, number]>(
      `select id, parent_id, path, name, type, system
       from atom
       where coalesce(parent_id, '') = ?1
       order by name asc
       limit ?2`,
    );
    const out: Place[] = [];
    const seen = new Set<string>();
    let hitTotalLimit = false;
    for (let i = 0; i < parentIds.length; i++) {
      const p = parentIds[i]!;
      const parentKey = p ?? ROOTS;
      if (seen.has(parentKey)) continue;
      seen.add(parentKey);
      const remaining = totalLimit - out.length;
      if (remaining <= 0) {
        hitTotalLimit = true;
        for (let j = i; j < parentIds.length; j++) {
          const rp = parentIds[j]!;
          const rk = rp ?? ROOTS;
          if (!seen.has(rk) || j === i) overflowedParents.add(rp);
        }
        break;
      }
      const ask = Math.min(perParentLimit, remaining) + 1;
      const rows = stmt.all(parentKey, ask);
      if (rows.length > perParentLimit) {
        overflowedParents.add(p);
        continue;
      }
      if (rows.length > remaining) {
        hitTotalLimit = true;
        for (let j = i; j < parentIds.length; j++) {
          const rp = parentIds[j]!;
          const rk = rp ?? ROOTS;
          if (!seen.has(rk) || j === i) overflowedParents.add(rp);
        }
        break;
      }
      for (const r of rows) out.push(r);
    }
    return { rows: out, overflowedParents, hitTotalLimit };
  }

  #applyEdgeDiffSync(ws: WriteState, diff: EdgeDiff): void {
    const delE = diff.deleteEdges;
    const insE = diff.insertEdges;
    const delP = diff.deletePending;
    const insP = diff.insertPending;
    if (
      (delE === undefined || delE.length === 0) &&
      (insE === undefined || insE.length === 0) &&
      (delP === undefined || delP.length === 0) &&
      (insP === undefined || insP.length === 0)
    ) {
      return;
    }
    if (delE && delE.length > 0) {
      const stmt = this.#db.prepare(`delete from atom_edge where from_id = ?1 and kind = ?2 and anchor_key = ?3 and to_id = ?4`);
      for (const e of delE) stmt.run(diff.fromId, e.kind, e.anchor_key, e.to_id);
    }
    if (delP && delP.length > 0) {
      const stmt = this.#db.prepare(`delete from atom_link_pending where from_id = ?1 and key = ?2`);
      for (const k of delP) stmt.run(diff.fromId, k);
    }
    if (insE && insE.length > 0) {
      const dropUnique = this.#db.prepare(`delete from atom_edge where from_id = ?1 and kind = ?2 and anchor_key = ?3`);
      const put = this.#db.prepare(
        `insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, ?2, ?3, ?4, ?5) on conflict do nothing`,
      );
      for (const e of insE) {
        if (isUniqueAnchorEdgeKind(e.kind)) dropUnique.run(diff.fromId, e.kind, e.anchor_key);
        put.run(diff.fromId, e.kind, e.anchor_key, e.to_id, e.weight ?? 1.0);
      }
    }
    if (insP && insP.length > 0) {
      const put = this.#db.prepare(`insert into atom_link_pending (from_id, key) values (?1, ?2) on conflict do nothing`);
      for (const k of insP) {
        const info = put.run(diff.fromId, k);
        if (info.changes > 0) ws.linkPendingAdded = true;
      }
    }
  }

  #textAuthorsByIdsSync(ids: readonly Id[]): Map<Id, AtomTextAuthorRow> {
    const out = new Map<Id, AtomTextAuthorRow>();
    if (ids.length === 0) return out;
    const unique = [...new Set(ids)];
    const rows = this.#db
      .query<{ id: string; text_by: string | null; text_via: string | null; updated_by: string | null; updated_via: string | null }, [string]>(
        `select id, text_by, text_via, updated_by, updated_via from atom where id in (select value from json_each(?1))`,
      )
      .all(JSON.stringify(unique));
    for (const r of rows) {
      out.set(r.id, {
        text_by: r.text_by,
        text_via: r.text_via,
        updated_by: r.updated_by,
        updated_via: r.updated_via,
      });
    }
    return out;
  }

  #hasLinkWakeSync(skipKeys?: ReadonlySet<string>): boolean {
    if (skipKeys === undefined || skipKeys.size === 0) {
      const row = this.#db.query<{ one: number }, [string]>(`select 1 as one from link_wake where atom_id = ?1 limit 1`).get(WAKE_RUNNING_ID);
      return row !== null;
    }
    const row = this.#db
      .query<{ one: number }, [string, string]>(
        `select 1 as one from link_wake where atom_id = ?1 and key not in (select value from json_each(?2)) limit 1`,
      )
      .get(WAKE_RUNNING_ID, JSON.stringify([...skipKeys]));
    return row !== null;
  }

  #pendingLinksForKeySync(key: string, afterFromId: string, limit: number): { from_id: Id; doc_bytes: number }[] {
    if (limit <= 0) return [];
    return this.#db
      .query<{ from_id: string; doc_bytes: number }, [string, string, number]>(
        `select p.from_id, coalesce(length(cast(a.doc as blob)), 0) as doc_bytes
         from atom_link_pending p indexed by atom_link_pending_ix_key
         left join atom a on a.id = p.from_id
         where p.key = ?1 and p.from_id > ?2
         order by p.from_id asc
         limit ?3`,
      )
      .all(key, afterFromId, limit);
  }

  #linkWakeCursorSync(afterKey: string, skipKeys?: ReadonlySet<string>): { key: string; after_from_id: string } | null {
    if (skipKeys === undefined || skipKeys.size === 0) {
      const next = this.#db
        .query<{ key: string; after_from_id: string }, [string, string]>(
          `select key, after_from_id from link_wake where atom_id = ?1 and key > ?2 order by key asc limit 1`,
        )
        .get(WAKE_RUNNING_ID, afterKey);
      if (next !== null) return next;
      return this.#db
        .query<{ key: string; after_from_id: string }, [string]>(
          `select key, after_from_id from link_wake where atom_id = ?1 order by key asc limit 1`,
        )
        .get(WAKE_RUNNING_ID);
    }
    const skipJson = JSON.stringify([...skipKeys]);
    const next = this.#db
      .query<{ key: string; after_from_id: string }, [string, string, string]>(
        `select key, after_from_id from link_wake where atom_id = ?1 and key > ?2 and key not in (select value from json_each(?3)) order by key asc limit 1`,
      )
      .get(WAKE_RUNNING_ID, afterKey, skipJson);
    if (next !== null) return next;
    return this.#db
      .query<{ key: string; after_from_id: string }, [string, string]>(
        `select key, after_from_id from link_wake where atom_id = ?1 and key not in (select value from json_each(?2)) order by key asc limit 1`,
      )
      .get(WAKE_RUNNING_ID, skipJson);
  }

  #enqueueLinkWakesSync(ws: WriteState, keys: readonly string[]): number {
    if (keys.length === 0) return 0;
    const unique = [...new Set(keys)];
    const rows = this.#db
      .query<{ key: string }, [string, string, string]>(
        `insert or ignore into link_wake (key, atom_id, after_from_id)
         select w.key,
                case when exists (select 1 from link_wake r where r.key = w.key and r.atom_id = ?2)
                     then ?3 else ?2 end,
                ''
         from (select distinct value as key from json_each(?1)) w
         where exists (select 1 from atom_link_pending p where p.key = w.key)
         returning key`,
      )
      .all(JSON.stringify(unique), WAKE_RUNNING_ID, WAKE_AGAIN_ID);
    for (const r of rows) ws.linkWakeKeys.push(r.key);
    return rows.length;
  }

  #finishLinkWakeSync(key: string, afterFromId: string, done: boolean): void {
    if (!done) {
      this.#db
        .query<unknown, [string, string, string]>(`update link_wake set after_from_id = ?1 where key = ?2 and atom_id = ?3`)
        .run(afterFromId, key, WAKE_RUNNING_ID);
      return;
    }
    this.#db.query<unknown, [string, string]>(`delete from link_wake where key = ?1 and atom_id = ?2`).run(key, WAKE_RUNNING_ID);
    this.#db
      .query<unknown, [string, string, string]>(
        `update link_wake set atom_id = ?2, after_from_id = '' where key = ?1 and atom_id = ?3`,
      )
      .run(key, WAKE_RUNNING_ID, WAKE_AGAIN_ID);
  }

  #applyBulkEdgeOpsSync(ws: WriteState, ops: BulkEdgeOps): void {
    const delE = ops.deleteEdges;
    const insE = ops.insertEdges;
    const delP = ops.deletePending;
    const insP = ops.insertPending;
    if (
      (delE === undefined || delE.length === 0) &&
      (insE === undefined || insE.length === 0) &&
      (delP === undefined || delP.length === 0) &&
      (insP === undefined || insP.length === 0)
    ) {
      return;
    }
    if (delE && delE.length > 0) {
      const stmt = this.#db.prepare(`delete from atom_edge where from_id = ?1 and kind = ?2 and anchor_key = ?3 and to_id = ?4`);
      for (const e of delE) stmt.run(e.from_id, e.kind, e.anchor_key, e.to_id);
    }
    if (delP && delP.length > 0) {
      const stmt = this.#db.prepare(`delete from atom_link_pending where from_id = ?1 and key = ?2`);
      for (const p of delP) stmt.run(p.from_id, p.key);
    }
    if (insE && insE.length > 0) {
      const dropUnique = this.#db.prepare(`delete from atom_edge where from_id = ?1 and kind = ?2 and anchor_key = ?3`);
      const put = this.#db.prepare(
        `insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, ?2, ?3, ?4, ?5) on conflict do nothing`,
      );
      for (const e of insE) {
        if (isUniqueAnchorEdgeKind(e.kind)) dropUnique.run(e.from_id, e.kind, e.anchor_key);
        put.run(e.from_id, e.kind, e.anchor_key, e.to_id, e.weight ?? 1.0);
      }
    }
    if (insP && insP.length > 0) {
      const put = this.#db.prepare(`insert into atom_link_pending (from_id, key) values (?1, ?2) on conflict do nothing`);
      for (const p of insP) {
        const info = put.run(p.from_id, p.key);
        if (info.changes > 0) ws.linkPendingAdded = true;
      }
    }
  }

  #linkSweepStateSync(): LinkSweepState {
    const rows = this.#db
      .query<{ name: string; value: string }, []>(
        `select name, value from store where name in ('link_parser', 'link_sweep_cursor', 'link_daily_at', 'link_daily_cursor')`,
      )
      .all();
    const map = new Map<string, string>();
    for (const r of rows) map.set(r.name, r.value);
    const cur = decodeDailyCursor(map.get("link_daily_cursor"));
    return {
      parser: map.get("link_parser") ?? null,
      cursor: map.get("link_sweep_cursor") ?? "",
      dailyAt: parseLinkDailyAt(map.get("link_daily_at")),
      dailyCursorFrom: cur.from,
      dailyCursorKey: cur.key,
    };
  }

  #setLinkSweepStateSync(patch: { parser?: string; cursor?: string; dailyAt?: number; dailyCursor?: string }): void {
    const put = this.#db.prepare(
      `insert into store (name, value) values (?1, ?2) on conflict (name) do update set value = excluded.value`,
    );
    if (patch.parser !== undefined) put.run("link_parser", patch.parser);
    if (patch.cursor !== undefined) put.run("link_sweep_cursor", patch.cursor);
    if (patch.dailyAt !== undefined) put.run("link_daily_at", String(Math.floor(patch.dailyAt)));
    if (patch.dailyCursor !== undefined) put.run("link_daily_cursor", patch.dailyCursor);
  }

  #atomsForLinkSweepSync(afterId: string, limit: number): { id: Id; doc_bytes: number }[] {
    if (limit <= 0) return [];
    return this.#db
      .query<{ id: string; doc_bytes: number }, [string, number]>(
        `select id, coalesce(length(cast(doc as blob)), 0) as doc_bytes
         from atom
         where id > ?1
         order by id asc
         limit ?2`,
      )
      .all(afterId, limit);
  }

  #backfillTextAuthorsSync(rows: readonly { id: Id; text_by: string; text_via: string | null }[]): void {
    if (rows.length === 0) return;
    // Strict `text_by is null`: never overwrite system `""` or existing writers, and leave revision/updated_at/change untouched.
    const stmt = this.#db.prepare(`update atom set text_by = ?2, text_via = ?3 where id = ?1 and text_by is null`);
    for (const r of rows) stmt.run(r.id, r.text_by, r.text_via);
  }

  #markLinkSweepNeededSync(ws: WriteState): void {
    this.#setLinkSweepStateSync({ parser: "", cursor: "" });
    ws.linkSweepNeeded = true;
  }

  #hasPendingLinksSync(): boolean {
    return this.#db.query<{ one: number }, []>(`select 1 as one from atom_link_pending limit 1`).get() !== null;
  }

  #pendingLinksPageSync(afterFromId: string, afterKey: string, limit: number): { from_id: Id; key: string; doc_bytes: number }[] {
    if (limit <= 0) return [];
    return this.#db
      .query<{ from_id: string; key: string; doc_bytes: number }, [string, string, number]>(
        `select p.from_id, p.key, coalesce(length(cast(a.doc as blob)), 0) as doc_bytes
         from atom_link_pending p
         left join atom a on a.id = p.from_id
         where (p.from_id, p.key) > (?1, ?2)
           and not exists (
             select 1 from bin_link b
             where b.from_id = p.from_id and b.key = p.key and b.to_id <> ''
           )
         order by p.from_id asc, p.key asc
         limit ?3`,
      )
      .all(afterFromId, afterKey, limit);
  }

  #existingFoldedNameKeysSync(foldedKeys: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (foldedKeys.length === 0) return out;
    const { allNorms, originalsByNorm } = expandPendingLookupNorms(foldedKeys);
    if (allNorms.length === 0) return out;
    const rows = this.#db
      .query<{ norm_key: string }, [string]>(
        `select q.value as norm_key
         from json_each(?1) q
         where exists (
           select 1 from name_key nk
           where nk.word = 0 and nk.key = q.value
           limit 1
         )`,
      )
      .all(JSON.stringify(allNorms));
    for (const r of rows) {
      const origs = originalsByNorm.get(r.norm_key);
      if (origs !== undefined) {
        for (const o of origs) out.add(o);
      }
    }
    return out;
  }

  #deleteBinEntrySync(binId: Id, ownerId: Id | null, nowMs: number): boolean {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const cutoff = nowMs - BIN_RETENTION_MS;
    const found = this.#db
      .query<{ id: string }, [string, string, number]>(
        `select id from bin where id = ?1 and coalesce(owner_id, '') = ?2 and at > ?3`,
      )
      .get(text(binId, "id"), ownerKey, cutoff);
    if (!found) return false;
    this.#deleteBinIdsSync([found.id]);
    return true;
  }

  #emptyBinStepSync(ownerId: Id | null, nowMs: number, limits?: BinPurgeLimits): { removedEntries: number; more: boolean } {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const maxAtoms = limits?.maxAtoms ?? BIN_PURGE_MAX_ATOMS;
    const maxBytes = limits?.maxBytes ?? BIN_PURGE_MAX_BYTES;
    // Empty all entries (including expired ones) for this owner in size-bounded steps.
    const candidates = this.#db
      .query<{ id: string; atoms: number; bytes: number }, [string]>(
        `select id, atoms, bytes from bin where coalesce(owner_id, '') = ?1 order by at asc, id asc limit 200`,
      )
      .all(ownerKey);
    if (candidates.length === 0) return { removedEntries: 0, more: false };
    const chosen: Id[] = [];
    let totalAtoms = 0;
    let totalBytes = 0;
    for (const c of candidates) {
      if (chosen.length > 0 && (totalAtoms + c.atoms > maxAtoms || totalBytes + c.bytes > maxBytes)) {
        break;
      }
      chosen.push(c.id);
      totalAtoms += c.atoms;
      totalBytes += c.bytes;
    }
    this.#deleteBinIdsSync(chosen);
    const remaining = this.#db
      .query<{ one: number }, [string]>(`select 1 as one from bin where coalesce(owner_id, '') = ?1 limit 1`)
      .get(ownerKey);
    return { removedEntries: chosen.length, more: remaining !== null };
  }

  #transferBinToAdminSync(removedUserId: Id): number {
    const uid = text(removedUserId, "owner_id");
    const res = this.#db.query(`update bin set owner_id = null, was_owner = ?1 where coalesce(owner_id, '') = ?1`).run(uid);
    return res.changes;
  }

  #clearUserDraftsAndOpenedSync(userId: Id): void {
    const uid = text(userId, "user_id");
    this.#db.query(`delete from draft where user_id = ?`).run(uid);
    this.#db.query(`delete from opened where user_id = ?`).run(uid);
  }

  #insertBulkSubtreeSync(ws: WriteState, input: BulkSubtreeInsertInput): Atom {
    if (input.atoms.length === 0) throw new AtomError("input.invalid", "atoms: empty bulk insert");
    const maker = makerOf(input.by) ?? ws.by;
    if (input.deleteBinId !== undefined) {
      const binRow = this.#db.query<{ id: string }, [string]>(`select id from bin where id = ?`).get(text(input.deleteBinId, "bin_id"));
      if (!binRow) throw new AtomError("atom.not_found", input.deleteBinId);
      // Check ID collision in chunks of 500 before writing anything.
      for (let i = 0; i < input.atoms.length; i += 500) {
        const chunk = input.atoms.slice(i, i + 500).map(a => a.id);
        const clash = this.#db
          .query<{ id: string }, [string]>(`select id from atom where id in (select value from json_each(?)) limit 1`)
          .get(JSON.stringify(chunk));
        if (clash) throw new AtomError("bin.id_taken", clash.id);
      }
    }

    let rootRow: Row | null = null;
    for (const a of input.atoms) {
      if (levelOf(a.path) > DEPTH_LIMIT) throw new AtomError("atom.too_deep", a.name);
      if (a.parent_id !== null && a.id === input.rootId && this.#child.get(a.parent_id, a.name)) {
        throw new AtomError("atom.name_taken", a.name);
      }
      if (a.parent_id === null && a.id === input.rootId && this.#child.get(ROOTS, a.name)) {
        throw new AtomError("atom.name_taken", a.name);
      }
      const row: Row = {
        id: a.id,
        parent_id: a.parent_id,
        path: a.path,
        name: a.name,
        type: a.type,
        system: a.system ? 1 : 0,
        doc: a.docText,
        config: a.configText,
        urn: a.urn,
        revision: a.revision,
        created_at: a.created_at,
        updated_at: a.updated_at,
        created_by: a.created_by,
        updated_by: a.updated_by,
        created_via: a.created_via,
        updated_via: a.updated_via,
        text_by: a.text_by,
        text_via: a.text_via,
      };
      this.#writeAtomRow(ws, { kind: "insert", row });
      if (this.#indexed(row.path, row.urn)) {
        this.#index(ws, row.id, row.name);
        if (this.#searchPathsOf(row.type).length > 0) this.#vecEnqueueSync(ws, row.id);
        if (row.doc.includes('"tags"') && this.#isMarkdownType(row.type)) {
          this.#replaceFrontmatterTagsSync(row.id, extractFrontmatterTagsFromDocJson(row.doc));
        }
      }
      if (this.#touchesTypes(row.parent_id, row.type, row.urn)) ws.typesTouched = true;
      if (a.id === input.rootId) rootRow = row;
    }
    if (rootRow === null) throw new AtomError("input.invalid", "rootId not in atoms");

    // Insert grant lists + grants directly under `rbac` without emitting per-list change rows (mirrors P9 in #removeSync).
    if (input.grants.length > 0) {
      const rbac = this.#placeByUrn.get("rbac");
      if (!rbac) throw new AtomError("store.failed", "rbac folder missing");
      const nowIso = new Date().toISOString();
      for (const gl of input.grants) {
        const listId = newId();
        const listPath = pathUnder(rbac.path, listId);
        const listDoc = JSON.stringify({ name: gl.atomId, type: GRANT_LIST });
        const listRow: Row = {
          id: listId,
          parent_id: rbac.id,
          path: listPath,
          name: gl.atomId,
          type: GRANT_LIST,
          system: 0,
          doc: listDoc,
          config: null,
          urn: null,
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: maker?.user ?? null,
          updated_by: maker?.user ?? null,
          created_via: maker?.via ?? null,
          updated_via: maker?.via ?? null,
        };
        this.#writeAtomRow(ws, { kind: "insert", row: listRow });
        if (this.#indexed(listRow.path, null)) this.#index(ws, listRow.id, listRow.name);
        for (const g of gl.grants) {
          const gType = g.kind === "user" ? "atom.rbac.user" : "atom.rbac.group";
          const gId = newId();
          const gPath = pathUnder(listPath, gId);
          const gDoc = JSON.stringify({ name: g.principalId, type: gType, role_id: g.roleId });
          const gRow: Row = {
            id: gId,
            parent_id: listId,
            path: gPath,
            name: g.principalId,
            type: gType,
            system: 0,
            doc: gDoc,
            config: null,
            urn: null,
            revision: 1,
            created_at: nowIso,
            updated_at: nowIso,
            created_by: maker?.user ?? null,
            updated_by: maker?.user ?? null,
            created_via: maker?.via ?? null,
            updated_via: maker?.via ?? null,
          };
          this.#writeAtomRow(ws, { kind: "insert", row: gRow });
          if (this.#indexed(gRow.path, null)) this.#index(ws, gRow.id, gRow.name);
        }
      }
    }

    // C1, C2, C4: exactly ONE `created` change for the whole restore/undo/copy, with `atoms: n`.
    this.#changed(ws, "created", rootRow, maker, { atoms: input.atoms.length });

    if (input.deleteBinId !== undefined) {
      const bid = text(input.deleteBinId, "bin_id");
      this.#db.query(`delete from bin_grant where bin_id = ?`).run(bid);
      this.#db.query(`delete from bin_link where bin_id = ?`).run(bid);
      this.#db.query(`delete from bin_atom where bin_id = ?`).run(bid);
      this.#db.query(`delete from bin where id = ?`).run(bid);
    }
    return toAtom(rootRow);
  }

  #binAtomIdsSync(ownerIds: readonly (Id | null)[], atomIds: readonly Id[], nowMs: number): ReadonlySet<Id> {
    if (ownerIds.length === 0 || atomIds.length === 0) return new Set();
    const ownerKeys = [...new Set(ownerIds.map(o => (o === null ? "" : text(o, "owner_id"))))];
    const aids = [...new Set(atomIds.map(a => text(a, "atom_id")))];
    const cutoff = nowMs - BIN_RETENTION_MS;
    const oPh = ownerKeys.map(() => "?").join(", ");
    const aPh = aids.map(() => "?").join(", ");
    const rows = this.#db
      .query<{ id: string }, (string | number)[]>(
        `select distinct ba.id
         from bin b
         join bin_atom ba on ba.bin_id = b.id
         where coalesce(b.owner_id, '') in (${oPh}) and b.at > ? and ba.id in (${aPh})`,
      )
      .all(...ownerKeys, cutoff, ...aids);
    return new Set(rows.map(r => r.id));
  }

  #getDraftSync(userId: Id, atomId: Id, app?: string): DraftEntry | null {
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const row =
      app !== undefined
        ? this.#db
            .query<{ user_id: string; atom_id: string; app: string; revision: number; base: string | null; text: string; at: number }, [string, string, string]>(
              `select user_id, atom_id, app, revision, base, text, at from draft where user_id = ? and atom_id = ? and app = ?`,
            )
            .get(uid, aid, text(app, "app"))
        : this.#db
            .query<{ user_id: string; atom_id: string; app: string; revision: number; base: string | null; text: string; at: number }, [string, string]>(
              `select user_id, atom_id, app, revision, base, text, at from draft where user_id = ? and atom_id = ? order by at desc limit 1`,
            )
            .get(uid, aid);
    if (!row) return null;
    return { userId: row.user_id, atomId: row.atom_id, app: row.app, revision: row.revision, base: row.base ?? null, text: row.text, at: row.at };
  }

  #listDraftMetasSync(userId: Id, limit = DRAFT_MAX_PER_USER): DraftMeta[] {
    const uid = text(userId, "user_id");
    const cap = Math.max(1, Math.min(DRAFT_MAX_PER_USER, Math.floor(limit)));
    const rows = this.#db
      .query<{ user_id: string; atom_id: string; app: string; revision: number; base: string | null; size: number; at: number }, [string, number]>(
        `select user_id, atom_id, app, revision, base, length(cast(text as blob)) as size, at from draft where user_id = ? order by at desc limit ?`,
      )
      .all(uid, cap);
    return rows.map(r => ({ userId: r.user_id, atomId: r.atom_id, app: r.app, revision: r.revision, base: r.base ?? null, size: r.size, at: r.at }));
  }

  #putDraftSync(entry: DraftEntry): void {
    const uid = text(entry.userId, "user_id");
    const aid = text(entry.atomId, "atom_id");
    const app = text(entry.app, "app");
    const base = validateDraftBase(entry.base);
    if (typeof entry.text !== "string" || entry.text.includes("\u0000") || !entry.text.isWellFormed()) {
      throw new AtomError("input.invalid", "text");
    }
    if (Buffer.byteLength(entry.text, "utf8") > DRAFT_MAX_BYTES) throw new AtomError("file.too_large", "draft");
    if (!Number.isInteger(entry.revision) || entry.revision < 1) throw new AtomError("input.invalid", "revision");
    if (!Number.isSafeInteger(entry.at)) throw new AtomError("input.invalid", "at");
    const existing = this.#db
      .query<{ one: number }, [string, string, string]>(
        `select 1 as one from draft where user_id = ? and atom_id = ? and app = ?`,
      )
      .get(uid, aid, app);
    if (!existing) {
      const cnt = this.#db.query<{ n: number }, [string]>(`select count(*) as n from draft where user_id = ?`).get(uid)?.n ?? 0;
      if (cnt >= DRAFT_MAX_PER_USER) throw new AtomError("draft.full");
    }
    this.#db
      .query(
        `insert into draft (user_id, atom_id, app, revision, base, text, at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (user_id, atom_id, app) do update set revision = excluded.revision, base = excluded.base, text = excluded.text, at = excluded.at`,
      )
      .run(uid, aid, app, entry.revision, base, entry.text, entry.at);
  }

  #deleteDraftSync(userId: Id, atomId: Id, app?: string): boolean {
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const res =
      app !== undefined
        ? this.#db.query(`delete from draft where user_id = ? and atom_id = ? and app = ?`).run(uid, aid, text(app, "app"))
        : this.#db.query(`delete from draft where user_id = ? and atom_id = ?`).run(uid, aid);
    return res.changes > 0;
  }

  #reconcileDraftAfterSaveSync(
    userId: Id,
    atomId: Id,
    app: string,
    savedText: string,
    prevBase: string | null,
    newRevision: number,
    newBase: string | null,
  ): "deleted" | "rebased" | "none" {
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const appClean = text(app, "app");
    if (typeof savedText !== "string" || savedText.includes("\u0000") || !savedText.isWellFormed()) {
      throw new AtomError("input.invalid", "text");
    }
    const prevBaseClean = validateDraftBase(prevBase);
    const newBaseClean = validateDraftBase(newBase);
    if (!Number.isInteger(newRevision) || newRevision < 1) throw new AtomError("input.invalid", "revision");
    const del = this.#db
      .query(`delete from draft where user_id = ? and atom_id = ? and app = ? and text = ?`)
      .run(uid, aid, appClean, savedText);
    if (del.changes > 0) return "deleted";
    if (prevBaseClean !== null && newBaseClean !== null) {
      const upd = this.#db
        .query(`update draft set revision = ?, base = ? where user_id = ? and atom_id = ? and app = ? and base = ? and text <> ?`)
        .run(newRevision, newBaseClean, uid, aid, appClean, prevBaseClean, savedText);
      if (upd.changes > 0) return "rebased";
    }
    return "none";
  }

  #listOpenedSync(userId: Id, limit = OPENED_MAX_PER_USER): OpenedEntry[] {
    const uid = text(userId, "user_id");
    const cap = Math.max(1, Math.min(OPENED_MAX_PER_USER, Math.floor(limit)));
    const rows = this.#db
      .query<{ user_id: string; atom_id: string; at: number }, [string, number]>(
        `select user_id, atom_id, at from opened where user_id = ? order by at desc, atom_id asc limit ?`,
      )
      .all(uid, cap);
    return rows.map(r => ({ userId: r.user_id, atomId: r.atom_id, at: r.at }));
  }

  #recordOpenedSync(entries: readonly OpenedEntry[]): void {
    // A50: never resurrect rows for removed users or atoms when a pending flush races with removal.
    const upsert = this.#db.query(
      `insert into opened (user_id, atom_id, at)
       select ?1, ?2, ?3
       where exists (select 1 from atom where id = ?1 and type = 'atom.user')
         and exists (select 1 from atom where id = ?2)
       on conflict (user_id, atom_id) do update set at = max(opened.at, excluded.at)`,
    );
    const touchedUsers = new Set<Id>();
    for (const e of entries) {
      const uid = text(e.userId, "user_id");
      const aid = text(e.atomId, "atom_id");
      if (!Number.isSafeInteger(e.at)) throw new AtomError("input.invalid", "at");
      const r = upsert.run(uid, aid, e.at);
      if (r.changes > 0) touchedUsers.add(uid);
    }
    const prune = this.#db.query(
      `delete from opened
       where user_id = ?1
         and atom_id not in (select atom_id from opened where user_id = ?1 order by at desc, atom_id asc limit ?2)`,
    );
    for (const uid of touchedUsers) {
      prune.run(uid, OPENED_MAX_PER_USER);
    }
  }

  #isMemberPublicSync(user_id: Id, group_id: Id): boolean {
    const who = this.#who();
    return who !== null && this.#isMember(who, text(group_id, "group_id"), text(user_id, "user_id"));
  }

  #searchHost(ws: WriteState | null): SqliteSearchHost<Row, Who> {
    return {
      db: this.#db,
      stmts: STATEMENTS,
      listLookAtMost: LIST_LOOK_AT_MOST,
      roots: ROOTS,
      whole,
      asker: permission => this.#asker(permission),
      who: () => this.#who(),
      governing: (who, path) => this.#governing(who, path),
      holds: (who, list, user, permission_id) => this.#holds(who, list, user, permission_id),
      listsOfWho: who => who.lists,
      listsFor: (listsId, idsJson) => this.#listsFor.all(listsId, idsJson),
      listed: () => this.#listed(),
      placeByUrn: urn => this.#placeByUrn.get(urn),
      place: id => this.#place.get(id),
      seen: id => this.#seen.get(id),
      getRow: id => this.#get.get(id) ?? undefined,
      toAtom,
      lookByOrder: (parent, key, cursor, limit) => this.#lookByOrder.all(parent, key, cursor, limit),
      lookByOrderFrom: (parent, cursor, computedKey, limit) => this.#lookByOrderFrom.all(parent, cursor, computedKey, limit),
      flushPendingTexts: () => {
        if (this.#db.inTransaction && ws !== null) {
          if (ws.textOps.length > 0) this.#writeTexts(ws, false);
          if (ws.bodyOps.length > 0) this.#writeBodyTexts(ws, false);
        }
      },
      searchPathsOf: typeName => this.#searchPathsOf(typeName),
      scanPlacesAs: (user_id, root_id, options) => this.#scanPlacesAsSync(user_id, root_id, options),
    };
  }

  #findAsInner(
    ws: WriteState | null,
    user_id: Id,
    permission: string,
    sought: string,
    limit?: number,
    also?: (place: Place) => boolean | Promise<boolean>,
    from?: Id,
    within: SearchIn = "all",
    place?: FindPlace,
    filters?: FindFilters,
  ): Promise<Found> {
    return findAsSqlite(this.#searchHost(ws), user_id, permission, sought, limit, also, from, within, place, filters);
  }

  #childrenAsSync(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): PageAs {
    const user = text(user_id, "user_id");
    const parent = textOrNull(parent_id, "parent_id");
    const asking = this.#askingAs(user, permission, also);
    const list = listOf("childrenAs:2", parent ?? ROOTS, user, ...asking.names);
    const oldList = listOf("childrenAs", parent ?? ROOTS, user, ...asking.names);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    let cursorName = from ?? "";
    let cursorKey: string | null = from === null ? "" : null;

    const who = this.#who();
    if (!who) return asking.empty();

    // P4: a child is governed by its own grant list when it has one, and else by what governs its parent.
    let inherited: Id | null = null;
    if (parent !== null) {
      const above = this.#place.get(parent);
      if (!above) return asking.empty();
      inherited = this.#governing(who, above.path);
    }

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const looked =
        cursorKey === null
          ? this.#lookByOrderFrom.all(parent ?? ROOTS, cursorName, sortKey(cursorName), step)
          : this.#lookByOrder.all(parent ?? ROOTS, cursorKey, cursorName, step);
      left -= looked.length;

      const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
      for (const rawPlace of looked) {
        const { sort_key: rowKey, ...place } = rawPlace;
        const verdict = asking.verdict(who, own.get(place.id) ?? inherited, place);
        // P14: enough asked for one answer. This child is for the next one: the list
        // goes on after the child before it.
        if (verdict === null) return this.#shown(seen, list, cursorName, asking.also);
        if (verdict.holds) {
          // One more than the page holds: the list goes on after the last atom of the page.
          if (seen.length === limit) return this.#shown(seen, list, seen[limit - 1]!.place.name, asking.also);
          seen.push({ place, held: verdict.held, mark: place.name });
        }
        cursorName = place.name;
        cursorKey = rowKey;
      }

      if (looked.length < step) return this.#shown(seen, list, null, asking.also);
      // Enough looked at for one answer. The place to go on from may be a child the user
      // may not see; the mark is sealed, and says only that the list goes on.
      if (left <= 0) return this.#shown(seen, list, cursorName, asking.also);
    }
  }

  #childrenAsLightSync(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): LightPageAs {
    const user = text(user_id, "user_id");
    const parent = textOrNull(parent_id, "parent_id");
    const asking = this.#askingAs(user, permission, also);
    const list = listOf("childrenAsLight:2", parent ?? ROOTS, user, ...asking.names);
    const oldList = listOf("childrenAsLight", parent ?? ROOTS, user, ...asking.names);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    let cursorName = from ?? "";
    let cursorKey: string | null = from === null ? "" : null;

    const who = this.#who();
    if (!who) return asking.also ? { atoms: [], next: null, held: [] } : { atoms: [], next: null };

    let inherited: Id | null = null;
    if (parent !== null) {
      const above = this.#place.get(parent);
      if (!above) return asking.also ? { atoms: [], next: null, held: [] } : { atoms: [], next: null };
      inherited = this.#governing(who, above.path);
    }

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const looked =
        cursorKey === null
          ? this.#lookByOrderFrom.all(parent ?? ROOTS, cursorName, sortKey(cursorName), step)
          : this.#lookByOrder.all(parent ?? ROOTS, cursorKey, cursorName, step);
      left -= looked.length;

      const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
      for (const rawPlace of looked) {
        const { sort_key: rowKey, ...place } = rawPlace;
        const verdict = asking.verdict(who, own.get(place.id) ?? inherited, place);
        if (verdict === null) return this.#shownLight(seen, list, cursorName, asking.also);
        if (verdict.holds) {
          if (seen.length === limit) return this.#shownLight(seen, list, seen[limit - 1]!.place.name, asking.also);
          seen.push({ place, held: verdict.held, mark: place.name });
        }
        cursorName = place.name;
        cursorKey = rowKey;
      }

      if (looked.length < step) return this.#shownLight(seen, list, null, asking.also);
      if (left <= 0) return this.#shownLight(seen, list, cursorName, asking.also);
    }
  }

  #subtreeAsSync(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): PageAs {
    const user = text(user_id, "user_id");
    const top = this.#place.get(text(id, "id"));
    const asking = this.#askingAs(user, permission, also);
    const closed = closedOf(closing);
    const { after, limit } = asked(page);
    if (!top) {
      if (after !== null) throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
      return asking.empty();
    }
    // H18: as for a subtree, a mark is for the subtree where it lay.
    const list = listOf("subtreeAs", top.path, user, ...asking.names, ...[...closed].sort());
    const { lower } = below(top.path);
    // P23: a closed top is shown alone; nothing below it is read.
    const upper = closed.has(top.id) ? lower : below(top.path).upper;
    let cursor: string | null = after === null ? null : this.#marks.open(list, after);
    // P23: each look stops at the next closed atom, so that nothing below one is ever read,
    // and goes on after all of it.
    const shut = [...closed]
      .map(closedId => this.#place.get(closedId)?.path)
      .filter((path): path is string => path !== undefined && path > lower && path < upper)
      .sort();

    const who = this.#who();
    if (!who) return asking.empty();

    // What governs each atom that was shown, by its path: what is below it inherits it (P4).
    const governs = new Map<string, Id | null>();
    const inherited = (path: string): Id | null => {
      const at = path.lastIndexOf(SEPARATOR);
      if (at === -1) return null;
      const above = path.slice(0, at);
      if (!governs.has(above)) governs.set(above, this.#governing(who, above));
      return governs.get(above)!;
    };

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    // What is below an atom that is not shown is passed over: it is the range up to here.
    let hidden: string | null = null;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const from = cursor === null || cursor < lower ? lower : cursor;
      const next = shut.find(path => path > from);
      const until = next === undefined ? upper : next + SEPARATOR;
      const looked: Place[] = cursor === null ? [top, ...this.#lookBelow.all(lower, until, step - 1)] : this.#lookBelow.all(from, until, step);
      left -= looked.length;

      const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
      for (const place of looked) {
        if (hidden !== null && place.path.startsWith(hidden)) continue;
        const grants = own.get(place.id) ?? inherited(place.path);
        const verdict = asking.verdict(who, grants, place);
        if (verdict === null) return this.#shown(seen, list, cursor, asking.also);
        if (verdict.holds) {
          if (seen.length === limit) return this.#shown(seen, list, seen[limit - 1]!.mark, asking.also);
          // P23: a closed atom is shown, and a page that ends with it goes on after all of it.
          const isShut = closed.has(place.id);
          seen.push({ place, held: verdict.held, mark: isShut ? below(place.path).upper : place.path });
          governs.set(place.path, grants);
          cursor = isShut ? below(place.path).upper : place.path;
        } else {
          // Nothing below it is shown: the next look begins after all of it.
          hidden = place.path + SEPARATOR;
          cursor = below(place.path).upper;
        }
      }

      // A look that stopped at a closed atom has not reached the end of the subtree; it goes on after all of it.
      if (looked.length < step && until === upper) return this.#shown(seen, list, null, asking.also);
      if (looked.length < step && (cursor === null || cursor < below(next!).upper)) cursor = below(next!).upper;
      if (left <= 0) return this.#shown(seen, list, cursor, asking.also);
    }
  }

  /** FL12, ST9: bounded batched index-only permission-checked subtree scan (`tree`, `grep`). */
  #scanPlacesAsSync(user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions): ScanPlacesResult {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new AtomError("input.invalid", "options: an object");
    }
    const user = text(user_id, "user_id");
    const isMulti = Array.isArray(root_id);
    const rootIds: Id[] = [];
    if (isMulti) {
      const seenReq = new Set<Id>();
      for (const rawId of root_id) {
        const clean = text(rawId, "root_id");
        if (!seenReq.has(clean)) {
          seenReq.add(clean);
          rootIds.push(clean);
        }
      }
    } else {
      rootIds.push(text(root_id, "root_id"));
    }
    const order = options.order ?? "path";
    if (order !== "breadth" && order !== "path") throw new AtomError("input.invalid", "order: breadth or path");
    const maxDepth =
      options.maxDepth === undefined
        ? undefined
        : whole(options.maxDepth, DEPTH_LIMIT, 1, DEPTH_LIMIT, "maxDepth");
    const limit = whole(options.limit, LOOK_AT_MOST, 1, LOOK_AT_MOST, "limit");
    const maxVisited = whole(options.maxVisited, LOOK_AT_MOST, 1, LOOK_AT_MOST, "maxVisited");
    const maxHidden =
      options.maxHidden === undefined
        ? LIST_LOOK_AT_MOST
        : whole(options.maxHidden, LOOK_AT_MOST, 1, LOOK_AT_MOST, "maxHidden");
    const excluded = closedOf(options.excluding);
    if (options.allow !== undefined && typeof options.allow !== "function") {
      throw new AtomError("input.invalid", "allow: a function");
    }
    const allow = options.allow;
    const probeChildren = options.probeChildren === true;
    const asking = this.#askingAs(user, options.permission, options.alsoPermission);
    const requireBoth = options.alsoPermission !== undefined;

    const who = this.#who();
    if (!who || rootIds.length === 0) {
      return { places: [], hasChildren: new Set(), visited: 0, truncated: false };
    }

    const tops: Place[] = [];
    for (const id of rootIds) {
      const row = this.#place.get(id);
      if (row && !row.path.split(SEPARATOR).some(seg => excluded.has(seg))) tops.push(row);
    }
    if (tops.length === 0) {
      return { places: [], hasChildren: new Set(), visited: 0, truncated: false };
    }

    const passes = (grants: Id | null, place: Place): boolean | null => {
      const verdict = asking.verdict(who, grants, place);
      if (verdict === null) return null;
      if (!verdict.holds || (requireBoth && verdict.held !== true)) return false;
      return allow === undefined ? true : allow(place);
    };

    const singleTopId = isMulti ? null : tops[0]!.id;
    const seenIds = new Set<Id>();

    if (order === "breadth") {
      const governs = new Map<Id, Id | null>();
      const places: Place[] = [];
      const hasChildren = new Set<Id>();
      const emittedTopIds = new Set<Id>();
      const fullyExpanded = new Set<Id>();
      let visibleVisited = 0;
      let hiddenVisited = 0;
      let truncated = false;
      let stopped = false;
      let budgetHit = false;
      let frontier: Place[] = [];

      if (isMulti) {
        for (const top of tops) {
          if (seenIds.has(top.id)) continue;
          seenIds.add(top.id);
          const grants = this.#governing(who, top.path);
          const ok = passes(grants, top);
          if (ok === null) {
            truncated = true;
            stopped = true;
            budgetHit = true;
            break;
          }
          if (!ok) {
            hiddenVisited++;
            if (hiddenVisited >= maxHidden) {
              truncated = true;
              stopped = true;
              break;
            }
            continue;
          }
          if (places.length >= limit) {
            truncated = true;
            stopped = true;
            break;
          }
          if (visibleVisited >= maxVisited) {
            truncated = true;
            stopped = true;
            break;
          }
          visibleVisited++;
          places.push(top);
          emittedTopIds.add(top.id);
          governs.set(top.id, grants);
          frontier.push(top);
        }
      } else {
        const top = tops[0]!;
        governs.set(top.id, this.#governing(who, top.path));
        seenIds.add(top.id);
        frontier = [top];
      }

      const BREADTH_BATCH = 200;
      for (let depth = 1; !stopped && frontier.length > 0 && (maxDepth === undefined || depth <= maxDepth); depth++) {
        const nextFrontier: Place[] = [];
        for (const parent of frontier) {
          const startPlaces = places.length;
          const startNext = nextFrontier.length;
          const addedSeen: Id[] = [];
          const rollbackParent = (): void => {
            places.length = startPlaces;
            nextFrontier.length = startNext;
            for (const id of addedSeen) seenIds.delete(id);
          };

          let cursorKey = "";
          let cursorName = "";
          for (;;) {
            const batch = this.#lookByOrder.all(parent.id, cursorKey, cursorName, BREADTH_BATCH);
            if (batch.length === 0) break;
            const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(batch.map(p => p.id))).map(f => [f.name, f.id]));
            for (const rawChild of batch) {
              const { sort_key: rowKey, ...place } = rawChild;
              cursorKey = rowKey;
              cursorName = place.name;
              if (excluded.has(place.id)) continue;
              if (isMulti && seenIds.has(place.id)) {
                if (probeChildren && emittedTopIds.has(place.id)) hasChildren.add(place.parent_id!);
                continue;
              }
              if (isMulti) {
                seenIds.add(place.id);
                addedSeen.push(place.id);
              }
              const grants = own.get(place.id) ?? governs.get(place.parent_id!) ?? null;
              const ok = passes(grants, place);
              if (ok === null) {
                if (places.length < limit && visibleVisited < maxVisited) rollbackParent();
                truncated = true;
                stopped = true;
                budgetHit = true;
                break;
              }
              if (!ok) {
                hiddenVisited++;
                if (hiddenVisited >= maxHidden) {
                  if (places.length < limit && visibleVisited < maxVisited) rollbackParent();
                  truncated = true;
                  stopped = true;
                  break;
                }
                continue;
              }
              if (probeChildren && (isMulti || place.parent_id !== singleTopId)) hasChildren.add(place.parent_id!);
              if (places.length >= limit) {
                truncated = true;
                stopped = true;
                break;
              }
              if (visibleVisited >= maxVisited) {
                truncated = true;
                stopped = true;
                break;
              }
              visibleVisited++;
              places.push(place);
              governs.set(place.id, grants);
              nextFrontier.push(place);
            }
            if (stopped || batch.length < BREADTH_BATCH) break;
          }

          if (stopped) break;
          fullyExpanded.add(parent.id);
        }
        frontier = nextFrontier;
        if (stopped) break;
      }

      if (probeChildren && !budgetHit && places.length > 0) {
        const unprobed = places.filter(p => !hasChildren.has(p.id) && !fullyExpanded.has(p.id));
        if (unprobed.length > 0) {
          if (visibleVisited >= maxVisited || hiddenVisited >= maxHidden) {
            truncated = true;
          } else {
            const maxFetch = (maxVisited - visibleVisited) + (maxHidden - hiddenVisited);
            const firstChildren: Place[] = [];
            for (const parent of unprobed) {
              const first = this.#look.get(parent.id, "", 1);
              if (first) {
                firstChildren.push(first);
                if (firstChildren.length >= maxFetch) break;
              }
            }
            const ownFirst =
              firstChildren.length === 0
                ? new Map<string, string>()
                : new Map(this.#listsFor.all(who.lists, JSON.stringify(firstChildren.map(p => p.id))).map(f => [f.name, f.id]));
            const needsMore: Array<{ parent: Place; after: string }> = [];
            const parentById = new Map(unprobed.map(p => [p.id, p]));
            let probeStopped = false;
            for (const child of firstChildren) {
              const parentId = child.parent_id!;
              if (excluded.has(child.id)) {
                needsMore.push({ parent: parentById.get(parentId)!, after: child.name });
                continue;
              }
              const grants = ownFirst.get(child.id) ?? governs.get(parentId) ?? null;
              const ok = passes(grants, child);
              if (ok === null) {
                truncated = true;
                budgetHit = true;
                probeStopped = true;
                needsMore.length = 0;
                break;
              }
              if (ok) {
                if (visibleVisited >= maxVisited) {
                  truncated = true;
                  probeStopped = true;
                  break;
                }
                visibleVisited++;
                hasChildren.add(parentId);
              } else {
                hiddenVisited++;
                if (hiddenVisited >= maxHidden) {
                  truncated = true;
                  probeStopped = true;
                  break;
                }
                needsMore.push({ parent: parentById.get(parentId)!, after: child.name });
              }
            }
            for (const item of needsMore) {
              if (budgetHit || probeStopped) break;
              let after = item.after;
              let foundVisible = false;
              while (!foundVisible) {
                const remHid = maxHidden - hiddenVisited;
                if (remHid <= 0 || visibleVisited >= maxVisited) {
                  truncated = true;
                  probeStopped = true;
                  break;
                }
                const step = Math.min(32, remHid + 1);
                const batch = this.#look.all(item.parent.id, after, step);
                if (batch.length === 0) break;
                const ownBatch = new Map(
                  this.#listsFor.all(who.lists, JSON.stringify(batch.map(p => p.id))).map(f => [f.name, f.id]),
                );
                for (const child of batch) {
                  after = child.name;
                  if (excluded.has(child.id)) continue;
                  const grants = ownBatch.get(child.id) ?? governs.get(item.parent.id) ?? null;
                  const ok = passes(grants, child);
                  if (ok === null) {
                    truncated = true;
                    budgetHit = true;
                    probeStopped = true;
                    foundVisible = true;
                    break;
                  }
                  if (ok) {
                    if (visibleVisited >= maxVisited) {
                      truncated = true;
                      probeStopped = true;
                      foundVisible = true;
                      break;
                    }
                    visibleVisited++;
                    hasChildren.add(item.parent.id);
                    foundVisible = true;
                    break;
                  }
                  hiddenVisited++;
                  if (hiddenVisited >= maxHidden) {
                    truncated = true;
                    probeStopped = true;
                    foundVisible = true;
                    break;
                  }
                }
                if (batch.length < step) break;
              }
              if (budgetHit || probeStopped) {
                truncated = true;
                break;
              }
            }
          }
        }
      }

      return { places, hasChildren, visited: visibleVisited, truncated };
    }

    // "path" mode (used by `grep`): bounded index-only subtree scan on `atom_ix_path`, skipping excluded/unpermitted subtrees.
    const places: Place[] = [];
    const hasChildren = new Set<Id>();
    const excludedPaths = [...excluded]
      .map(exId => this.#place.get(exId)?.path)
      .filter((p): p is string => p !== undefined);
    const scannedTopPaths: string[] = [];
    let visibleVisited = 0;
    let hiddenVisited = 0;
    let truncated = false;

    for (const top of tops) {
      let topGrants: Id | null;
      if (isMulti) {
        if (seenIds.has(top.id)) continue;
        seenIds.add(top.id);
        topGrants = this.#governing(who, top.path);
        const topOk = passes(topGrants, top);
        if (topOk === null) {
          truncated = true;
          break;
        }
        if (!topOk) {
          hiddenVisited++;
          scannedTopPaths.push(top.path);
          if (hiddenVisited >= maxHidden) {
            truncated = true;
            break;
          }
          continue;
        }
        if (places.length >= limit) {
          truncated = true;
          break;
        }
        if (visibleVisited >= maxVisited) {
          truncated = true;
          break;
        }
        visibleVisited++;
        places.push(top);
        scannedTopPaths.push(top.path);
      } else {
        topGrants = this.#governing(who, top.path);
      }

      const rootLevel = levelOf(top.path);
      const { lower, upper } = below(top.path);
      const shut = [...excludedPaths, ...(isMulti ? scannedTopPaths : [])]
        .filter(p => p >= lower && p < upper)
        .sort();
      const governs = new Map<string, Id | null>([[top.path, topGrants]]);
      let from = lower;
      let fromInclusive = true;
      let hidden: string | null = null;

      const skipShut = (): void => {
        for (const s of shut) {
          const sUpper = below(s).upper;
          if (from >= s && from < sUpper) {
            from = sUpper;
            fromInclusive = true;
          }
        }
      };

      const nearestShownAncestor = (path: string): string => {
        let p = path;
        for (;;) {
          const cut = p.lastIndexOf(SEPARATOR);
          if (cut === -1) return top.path;
          p = p.slice(0, cut);
          if (governs.has(p)) return p;
          if (p === top.path || !p.startsWith(top.path + SEPARATOR)) return top.path;
        }
      };

      const dropAt = (overflowPath: string): void => {
        const anc = nearestShownAncestor(overflowPath);
        const prefix = anc + SEPARATOR;
        if (anc !== top.path) {
          let write = 0;
          for (let read = 0; read < places.length; read++) {
            const item = places[read]!;
            if (!item.path.startsWith(prefix)) places[write++] = item;
          }
          places.length = write;
          return;
        }
        const keepAncestors = new Set<string>();
        for (const item of places) {
          if (item.parent_id !== top.id && item.path.startsWith(prefix)) {
            const rest = item.path.slice(prefix.length);
            const slash = rest.indexOf(SEPARATOR);
            if (slash !== -1) keepAncestors.add(prefix + rest.slice(0, slash));
          }
        }
        let write = 0;
        for (let read = 0; read < places.length; read++) {
          const item = places[read]!;
          if (!item.path.startsWith(prefix) || item.parent_id !== top.id || keepAncestors.has(item.path)) {
            places[write++] = item;
          }
        }
        places.length = write;
      };

      let step = 200;
      while (hiddenVisited < maxHidden) {
        skipShut();
        if (from >= upper) break;
        const nextShut = shut.find(s => s > from);
        const until = nextShut ?? upper;
        const asked = step;
        const looked = fromInclusive
          ? this.#lookBelowFrom.all(from, until, asked)
          : this.#lookBelow.all(from, until, asked);

        if (looked.length === 0) {
          if (nextShut !== undefined) {
            from = below(nextShut).upper;
            fromInclusive = true;
            continue;
          }
          break;
        }

        const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(p => p.id))).map(f => [f.name, f.id]));
        let stopped = false;
        let used = 0;
        for (const place of looked) {
          if (hidden !== null && place.path.startsWith(hidden)) continue;
          used++;
          hidden = null;
          if (excluded.has(place.id) || (maxDepth !== undefined && levelOf(place.path) > rootLevel + maxDepth)) {
            hidden = place.path + SEPARATOR;
            from = below(place.path).upper;
            fromInclusive = true;
            continue;
          }
          if (isMulti && seenIds.has(place.id)) {
            hidden = place.path + SEPARATOR;
            from = below(place.path).upper;
            fromInclusive = true;
            continue;
          }
          if (isMulti) seenIds.add(place.id);
          const parentPath = place.path.slice(0, place.path.lastIndexOf(SEPARATOR));
          const grants = own.get(place.id) ?? governs.get(parentPath) ?? null;
          const ok = passes(grants, place);
          if (ok === null) {
            if (places.length < limit && visibleVisited < maxVisited) dropAt(place.path);
            truncated = true;
            stopped = true;
            break;
          }
          if (!ok) {
            hiddenVisited++;
            if (hiddenVisited >= maxHidden) {
              if (places.length < limit && visibleVisited < maxVisited) dropAt(place.path);
              truncated = true;
              stopped = true;
              break;
            }
            hidden = place.path + SEPARATOR;
            from = below(place.path).upper;
            fromInclusive = true;
            continue;
          }
          if (places.length >= limit) {
            truncated = true;
            stopped = true;
            break;
          }
          if (visibleVisited >= maxVisited) {
            truncated = true;
            stopped = true;
            break;
          }
          visibleVisited++;
          places.push(place);
          governs.set(place.path, grants);
          from = place.path;
          fromInclusive = false;
        }

        if (stopped) break;
        if (looked.length < asked) {
          if (nextShut !== undefined) {
            const nextUpper = below(nextShut).upper;
            if (from < nextUpper) {
              from = nextUpper;
              fromInclusive = true;
            }
            skipShut();
            if (from >= upper) break;
            continue;
          }
          break;
        }
        step = Math.min(200, Math.max(8, used * 2));
      }

      if (truncated) break;
    }

    return { places, hasChildren, visited: visibleVisited, truncated };
  }

  /** A setting of the store, for looking at. */
  pragma(name: "synchronous" | "fullfsync" | "journal_mode" | "user_version" | "busy_timeout"): unknown {
    const statement = PRAGMAS.get(name);
    if (!statement) throw new AtomError("input.invalid", `pragma: one of ${[...PRAGMAS.keys()].join(", ")}`);
    return this.#asking(() => {
      const row = this.#db.query(statement).get() as Record<string, unknown> | null;
      return row ? Object.values(row)[0] : null;
    });
  }

  /** ST13 / CL1. Lets go of the store. Every operation after it fails with `store.closed`. */
  async close(): Promise<void> {
    if (this.#closed) return;
    // ST13 / CL1: closing while any transaction or reading is active is refused immediately.
    if (this.#activeTx > 0) {
      throw new AtomError("input.invalid", "close: not inside a transaction");
    }
    const activeCtx = this.#als.getStore();
    if (activeCtx !== undefined && activeCtx.owner === this && this.#isCtxActive(activeCtx)) {
      throw new AtomError("input.invalid", "close: not inside a transaction");
    }
    if (this.#closePromise !== null) return await this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      if (!this.#locked) this.#locked = true;
      else await this.#acquireLock();
      try {
        if (this.#closed) return;
        this.#closed = true;
        this.#closing = false;
        this.#onCommit.clear();
        this.#onTypeChange.clear();
        this.#onLinkWake.clear();
        this.#onLinkPending.clear();
        this.#onLinkSweepNeeded.clear();
        this.#onVecQueued.clear();
        releaseFileWriteLockRef(this.#fileKey, this.#fileWriteLock);
        this.#db.close(true);
      } finally {
        this.#releaseLock();
      }
    })();
    await this.#closePromise;
  }

  // ---- Transaction, savepoint, mutex, and handle machinery (CL1, ST1, ST13, ST18, C7, VT7) ----

  get #isClosed(): boolean {
    return this.#closed || this.#closing;
  }

  /** Something asked of the kernel synchronously. Its failures leave with a name. */
  #asking<T>(work: () => T): T {
    if (this.#closed) throw new AtomError("store.closed");
    try {
      return work();
    } catch (error) {
      throw nameOf(error);
    }
  }

  #acquireLock(): Promise<void> {
    if (!this.#locked) {
      this.#locked = true;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.#waiters.push(resolve);
    });
  }

  #releaseLock(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) next();
    else this.#locked = false;
  }

  #acquireFileWriteLock(tryNow: boolean): Promise<void> {
    const lock = this.#fileWriteLock;
    if (lock === null) return Promise.resolve();
    if (!lock.locked) {
      lock.locked = true;
      return Promise.resolve();
    }
    const waitMs = tryNow ? 0 : this.#waitMs;
    if (waitMs === 0) {
      return Promise.reject(new AtomError("store.busy", "the store is busy"));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: FileWriteWaiter = { resolve, reject, timer: null };
      if (Number.isFinite(waitMs)) {
        waiter.timer = setTimeout(() => {
          const idx = lock.waiters.indexOf(waiter);
          if (idx !== -1) {
            lock.waiters.splice(idx, 1);
            reject(new AtomError("store.busy", "the store is busy"));
          }
        }, waitMs);
      }
      lock.waiters.push(waiter);
    });
  }

  #releaseFileWriteLock(): void {
    const lock = this.#fileWriteLock;
    if (lock === null) return;
    const next = lock.waiters.shift();
    if (next !== undefined) {
      if (next.timer !== null) clearTimeout(next.timer);
      next.resolve();
    } else {
      lock.locked = false;
      if (lock.refs <= 0 && this.#fileKey !== null) {
        FILE_WRITE_LOCKS.delete(this.#fileKey);
      }
    }
  }

  #acquireSubLock(parent: TxContext): Promise<void> {
    if (!parent.subLocked) {
      parent.subLocked = true;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      parent.subWaiters.push(resolve);
    });
  }

  #releaseSubLock(parent: TxContext): void {
    const next = parent.subWaiters.shift();
    if (next !== undefined) next();
    else parent.subLocked = false;
  }

  #isCtxActive(ctx: TxContext): boolean {
    for (let cur: TxContext | null = ctx; cur !== null; cur = cur.parent) {
      if (!cur.active) return false;
    }
    return true;
  }

  #resolveCtx(explicit: TxContext | undefined): TxContext | null {
    if (explicit !== undefined) {
      if (!this.#isCtxActive(explicit)) throw new AtomError("input.invalid", "transaction has ended");
      return explicit;
    }
    const inherited = this.#als.getStore();
    if (inherited !== undefined && inherited.owner === this && this.#isCtxActive(inherited)) {
      return inherited;
    }
    return null;
  }

  /** Fast path for synchronous read operations (zero extra microtask when uncontended or inside a tx). */
  #readOp<T>(explicit: TxContext | undefined, fn: () => T): Promise<T> {
    try {
      if (this.#closed) return Promise.reject(new AtomError("store.closed"));
      const ctx = this.#resolveCtx(explicit);
      if (ctx !== null) {
        return Promise.resolve(this.#asking(fn));
      }
      if (this.#isClosed) return Promise.reject(new AtomError("store.closed"));
      if (!this.#locked) {
        return Promise.resolve(this.#readStandaloneSync(fn));
      }
      return this.#readContended(fn);
    } catch (error) {
      return Promise.reject(nameOf(error));
    }
  }

  #readStandaloneSync<T>(fn: () => T): T {
    this.#locked = true;
    this.#activeTx++;
    let begun = false;
    try {
      if (this.#isClosed) throw new AtomError("store.closed");
      this.#beginDeferred.run();
      begun = true;
      this.#current();
      const result = fn();
      this.#commit.run();
      return result;
    } catch (error) {
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch {
          // Ignore secondary rollback error and surface original failure.
        }
      }
      throw nameOf(error);
    } finally {
      this.#activeTx--;
      this.#releaseLock();
    }
  }

  async #readContended<T>(fn: () => T): Promise<T> {
    await this.#acquireLock();
    this.#activeTx++;
    let begun = false;
    try {
      if (this.#isClosed) throw new AtomError("store.closed");
      this.#beginDeferred.run();
      begun = true;
      this.#current();
      const result = fn();
      this.#commit.run();
      return result;
    } catch (error) {
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch {
          // Ignore secondary rollback error.
        }
      }
      throw nameOf(error);
    } finally {
      this.#activeTx--;
      this.#releaseLock();
    }
  }

  /** Fast path for synchronous leaf write operations (`create`, `update`, `move`, `remove`, metadata). */
  #writeOp<T>(explicit: TxContext | undefined, fn: (ws: WriteState) => T): Promise<T> {
    try {
      if (this.#closed) return Promise.reject(new AtomError("store.closed"));
      const ctx = this.#resolveCtx(explicit);
      if (ctx !== null) {
        if (ctx.kind === "read") return Promise.reject(new AtomError("input.invalid", "a write inside a reading"));
        if (!ctx.subLocked) {
          return Promise.resolve(this.#writeOpInside(ctx.writeState!, fn));
        }
        return this.#writeOpInsideContended(ctx, fn);
      }
      if (this.#isClosed) return Promise.reject(new AtomError("store.closed"));
      if (!this.#locked && (this.#fileWriteLock === null || !this.#fileWriteLock.locked)) {
        return Promise.resolve(this.#writeStandaloneSync(fn));
      }
      return this.#writeContended(fn);
    } catch (error) {
      return Promise.reject(nameOf(error));
    }
  }

  async #writeOpInsideContended<T>(ctx: TxContext, fn: (ws: WriteState) => T): Promise<T> {
    await this.#acquireSubLock(ctx);
    try {
      if (this.#closed) throw new AtomError("store.closed");
      if (!this.#isCtxActive(ctx)) throw new AtomError("input.invalid", "transaction has ended");
      return this.#writeOpInside(ctx.writeState!, fn);
    } finally {
      this.#releaseSubLock(ctx);
    }
  }

  #writeOpInside<T>(ws: WriteState, fn: (ws: WriteState) => T): T {
    const savedLen = ws.committedPaths.length;
    const savedTypesTouched = ws.typesTouched;
    const savedLinkWakeLen = ws.linkWakeKeys.length;
    const savedLinkPendingAdded = ws.linkPendingAdded;
    const savedLinkSweepNeeded = ws.linkSweepNeeded;
    const savedTextLen = ws.textOps.length;
    const savedBodyLen = ws.bodyOps.length;
    const savedVecLen = ws.vecOps.length;
    const savedVecQueued = ws.vecQueued;
    const savedSortingChecked = ws.sortingChecked;
    let saved = false;
    try {
      this.#opSavepoint.run();
      saved = true;
      const result = fn(ws);
      this.#opRelease.run();
      return result;
    } catch (error) {
      ws.committedPaths.length = savedLen;
      ws.typesTouched = savedTypesTouched;
      ws.linkWakeKeys.length = savedLinkWakeLen;
      ws.linkPendingAdded = savedLinkPendingAdded;
      ws.linkSweepNeeded = savedLinkSweepNeeded;
      ws.textOps.length = savedTextLen;
      ws.bodyOps.length = savedBodyLen;
      ws.vecOps.length = savedVecLen;
      ws.vecQueued = savedVecQueued;
      ws.sortingChecked = savedSortingChecked;
      if (saved && this.#db.inTransaction) {
        try {
          this.#opRollback.run();
          this.#opRelease.run();
        } catch {
          // Ignore secondary rollback error.
        }
      }
      throw nameOf(error);
    }
  }

  #writeStandaloneSync<T>(fn: (ws: WriteState) => T): T {
    if (this.#fileWriteLock !== null) this.#fileWriteLock.locked = true;
    this.#locked = true;
    this.#activeTx++;
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, linkWakeKeys: [], linkPendingAdded: false, linkSweepNeeded: false, textOps: [], bodyOps: [], vecOps: [], vecQueued: false, sortingChecked: false };
    let begun = false;
    let committed = false;
    try {
      if (this.#isClosed) throw new AtomError("store.closed");
      this.#beginImmediate.run();
      begun = true;
      this.#current();
      const result = fn(ws);
      this.#writeTexts(ws);
      this.#writeBodyTexts(ws);
      if (ws.vecOps.length > 0 && vecEnqueueManySqlite(this.#vecHost(), ws.vecOps)) ws.vecQueued = true;
      this.#commit.run();
      committed = true;
      return result;
    } catch (error) {
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch {
          // Ignore secondary rollback error.
        }
      }
      throw nameOf(error);
    } finally {
      this.#activeTx--;
      this.#releaseLock();
      this.#releaseFileWriteLock();
      if (committed) this.#notifyCommit(ws);
    }
  }

  async #writeContended<T>(fn: (ws: WriteState) => T): Promise<T> {
    await this.#acquireFileWriteLock(false);
    try {
      await this.#acquireLock();
    } catch (error) {
      this.#releaseFileWriteLock();
      throw error;
    }
    this.#activeTx++;
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, linkWakeKeys: [], linkPendingAdded: false, linkSweepNeeded: false, textOps: [], bodyOps: [], vecOps: [], vecQueued: false, sortingChecked: false };
    let begun = false;
    let committed = false;
    try {
      if (this.#isClosed) throw new AtomError("store.closed");
      this.#beginImmediate.run();
      begun = true;
      this.#current();
      const result = fn(ws);
      this.#writeTexts(ws);
      this.#writeBodyTexts(ws);
      if (ws.vecOps.length > 0 && vecEnqueueManySqlite(this.#vecHost(), ws.vecOps)) ws.vecQueued = true;
      this.#commit.run();
      committed = true;
      return result;
    } catch (error) {
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch {
          // Ignore secondary rollback error.
        }
      }
      throw nameOf(error);
    } finally {
      this.#activeTx--;
      this.#releaseLock();
      this.#releaseFileWriteLock();
      if (committed) this.#notifyCommit(ws);
    }
  }

  #changesOp(explicit: TxContext | undefined, after: number | undefined, limit: number | undefined): Promise<Changes> {
    try {
      if (this.#closed) return Promise.reject(new AtomError("store.closed"));
      const ctx = this.#resolveCtx(explicit);
      // C7: inside a write transaction it would tell of changes and give numbers that are not there when undone.
      if (ctx !== null && ctx.inWrite) {
        return Promise.reject(new AtomError("input.invalid", "changes: not inside a transaction"));
      }
      const from = whole(after, 0, 0, Number.MAX_SAFE_INTEGER, "after");
      const most = whole(limit, PAGE, 1, PAGE_LIMIT, "limit");
      return this.#readOp(explicit, () => this.#changesSync(from, most));
    } catch (error) {
      return Promise.reject(nameOf(error));
    }
  }

  async #findAsOp(
    explicit: TxContext | undefined,
    user_id: Id,
    permission: string,
    sought: string,
    limit: number | undefined,
    also: ((place: Place) => boolean | Promise<boolean>) | undefined,
    from: Id | undefined,
    within: SearchIn,
    place: FindPlace | undefined,
    filters: FindFilters | undefined,
  ): Promise<Found> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null) {
      try {
        return await this.#findAsInner(ctx.writeState, user_id, permission, sought, limit, also, from, within, place, filters);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(
      async () => {
        try {
          return await this.#findAsInner(null, user_id, permission, sought, limit, also, from, within, place, filters);
        } catch (error) {
          throw nameOf(error);
        }
      },
      undefined,
    );
  }

  async #queryWordSearchAsOp(
    explicit: TxContext | undefined,
    user_id: Id,
    permission: string,
    question: string,
    options?: {
      readonly limit?: number;
      readonly also?: (place: Place) => boolean | Promise<boolean>;
      readonly from?: Id;
      readonly place?: FindPlace;
      readonly filters?: FindFilters;
    },
  ): Promise<QueryWordSearchResult> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null) {
      try {
        return await queryWordSearchAsSqlite(this.#searchHost(ctx.writeState), user_id, permission, question, options);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(
      async () => {
        try {
          return await queryWordSearchAsSqlite(this.#searchHost(null), user_id, permission, question, options);
        } catch (error) {
          throw nameOf(error);
        }
      },
      undefined,
    );
  }

  async #runReading<T>(work: (tx: ReadTx) => T | Promise<T>, explicit: TxContext | undefined): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const outer = this.#resolveCtx(explicit);
    if (outer !== null) {
      const child: TxContext = {
        owner: this,
        parent: outer,
        kind: "read",
        inWrite: outer.inWrite,
        writeState: outer.writeState,
        active: true,
        subLocked: false,
        subWaiters: [],
      };
      const tx = this.#makeReadTx(child);
      try {
        return await this.#als.run(child, () => work(tx));
      } finally {
        child.active = false;
      }
    }

    if (this.#isClosed) throw new AtomError("store.closed");
    if (!this.#locked) this.#locked = true;
    else await this.#acquireLock();
    this.#activeTx++;
    let begun = false;
    const ctx: TxContext = {
      owner: this,
      parent: null,
      kind: "read",
      inWrite: false,
      writeState: null,
      active: true,
      subLocked: false,
      subWaiters: [],
    };
    const tx = this.#makeReadTx(ctx);
    try {
      try {
        if (this.#isClosed) throw new AtomError("store.closed");
        this.#beginDeferred.run();
        begun = true;
        this.#current();
      } catch (error) {
        throw nameOf(error);
      }
      const result = await this.#als.run(ctx, () => work(tx));
      ctx.active = false;
      try {
        this.#commit.run();
      } catch (error) {
        throw nameOf(error);
      }
      return result;
    } catch (error) {
      ctx.active = false;
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch (rollbackError) {
          throw nameOf(rollbackError);
        }
      }
      throw error;
    } finally {
      ctx.active = false;
      this.#activeTx--;
      this.#releaseLock();
    }
  }

  async #runTransaction<T>(work: (tx: WriteTx) => T | Promise<T>, by: Asked | undefined, tryNow: boolean, explicit: TxContext | undefined): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const outer = this.#resolveCtx(explicit);
    if (outer !== null) {
      if (outer.kind === "read") throw new AtomError("input.invalid", "a write inside a reading");
      const said = makerOf(by);
      if (!outer.subLocked) outer.subLocked = true;
      else await this.#acquireSubLock(outer);
      const ws = outer.writeState!;
      let savedByCaptured = false;
      let savedBy: Maker | null = null;
      let savedLen = 0;
      let savedTypesTouched = false;
      let savedLinkWakeLen = 0;
      let savedLinkPendingAdded = false;
      let savedLinkSweepNeeded = false;
      let savedTextLen = 0;
      let savedBodyLen = 0;
      let savedVecLen = 0;
      let savedSortingChecked = false;
      let sp = "";
      let saved = false;
      const child: TxContext = {
        owner: this,
        parent: outer,
        kind: "write",
        inWrite: true,
        writeState: ws,
        active: true,
        subLocked: false,
        subWaiters: [],
      };
      const tx = this.#makeWriteTx(child);
      try {
        if (this.#closed) throw new AtomError("store.closed");
        if (!this.#isCtxActive(outer)) throw new AtomError("input.invalid", "transaction has ended");
        savedBy = ws.by;
        savedByCaptured = true;
        savedLen = ws.committedPaths.length;
        savedTypesTouched = ws.typesTouched;
        savedLinkWakeLen = ws.linkWakeKeys.length;
        savedLinkPendingAdded = ws.linkPendingAdded;
        savedLinkSweepNeeded = ws.linkSweepNeeded;
        savedTextLen = ws.textOps.length;
        savedBodyLen = ws.bodyOps.length;
        savedVecLen = ws.vecOps.length;
        savedSortingChecked = ws.sortingChecked;
        sp = `sp_${++this.#spSeq}`;
        try {
          this.#db.run(`SAVEPOINT ${sp}`);
          saved = true;
        } catch (error) {
          throw nameOf(error);
        }
        if (said !== null) ws.by = said;
        const result = await this.#als.run(child, () => work(tx));
        child.active = false;
        if (!this.#isCtxActive(outer)) {
          throw new AtomError("input.invalid", "transaction has ended");
        }
        try {
          this.#db.run(`RELEASE SAVEPOINT ${sp}`);
        } catch (error) {
          throw nameOf(error);
        }
        return result;
      } catch (error) {
        child.active = false;
        if (savedByCaptured && this.#isCtxActive(outer)) {
          ws.committedPaths.length = savedLen;
          ws.typesTouched = savedTypesTouched;
          ws.linkWakeKeys.length = savedLinkWakeLen;
          ws.linkPendingAdded = savedLinkPendingAdded;
          ws.linkSweepNeeded = savedLinkSweepNeeded;
          ws.textOps.length = savedTextLen;
          ws.bodyOps.length = savedBodyLen;
          ws.vecOps.length = savedVecLen;
          ws.sortingChecked = savedSortingChecked;
          if (saved && this.#db.inTransaction) {
            try {
              this.#db.run(`ROLLBACK TO SAVEPOINT ${sp}`);
              this.#db.run(`RELEASE SAVEPOINT ${sp}`);
            } catch (rollbackError) {
              throw nameOf(rollbackError);
            }
          }
        }
        throw error;
      } finally {
        child.active = false;
        if (savedByCaptured && this.#isCtxActive(outer)) ws.by = savedBy;
        this.#releaseSubLock(outer);
      }
    }

    if (this.#isClosed) throw new AtomError("store.closed");
    // VT7: fail immediately if another in-process transaction holds either the file write lock or connection lock.
    if (tryNow && (this.#locked || this.#fileWriteLock?.locked)) {
      throw new AtomError("store.busy", "the store is busy");
    }
    if (this.#fileWriteLock !== null) {
      if (!this.#fileWriteLock.locked) this.#fileWriteLock.locked = true;
      else await this.#acquireFileWriteLock(tryNow);
    }
    try {
      if (!this.#locked) this.#locked = true;
      else await this.#acquireLock();
    } catch (error) {
      this.#releaseFileWriteLock();
      throw error;
    }
    this.#activeTx++;
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, linkWakeKeys: [], linkPendingAdded: false, linkSweepNeeded: false, textOps: [], bodyOps: [], vecOps: [], vecQueued: false, sortingChecked: false };
    const ctx: TxContext = {
      owner: this,
      parent: null,
      kind: "write",
      inWrite: true,
      writeState: ws,
      active: true,
      subLocked: false,
      subWaiters: [],
    };
    const tx = this.#makeWriteTx(ctx);
    let prevTimeout: number | null = null;
    let begun = false;
    let committed = false;
    try {
      try {
        if (this.#isClosed) throw new AtomError("store.closed");
        if (tryNow) {
          const row = this.#db.query("PRAGMA busy_timeout").get() as Record<string, unknown> | null;
          prevTimeout = row ? Number(Object.values(row)[0]) : 5000;
          this.#db.run("PRAGMA busy_timeout = 0");
        }
        this.#beginImmediate.run();
        begun = true;
        this.#current();
        ws.by = makerOf(by);
      } catch (error) {
        throw nameOf(error);
      }
      const result = await this.#als.run(ctx, () => work(tx));
      ctx.active = false;
      try {
        this.#writeTexts(ws);
        this.#writeBodyTexts(ws);
        if (ws.vecOps.length > 0 && vecEnqueueManySqlite(this.#vecHost(), ws.vecOps)) ws.vecQueued = true;
        this.#commit.run();
      } catch (error) {
        throw nameOf(error);
      }
      committed = true;
      return result;
    } catch (error) {
      ctx.active = false;
      if (begun && this.#db.inTransaction) {
        try {
          this.#rollback.run();
        } catch (rollbackError) {
          throw nameOf(rollbackError);
        }
      }
      throw error;
    } finally {
      ctx.active = false;
      // VT7: restore busy_timeout before releasing lock and before `#onCommit` listeners run.
      if (prevTimeout !== null && !this.#closed) {
        try {
          this.#db.run(`PRAGMA busy_timeout = ${prevTimeout}`);
        } catch {
          // Store closed while unwinding.
        }
      }
      this.#activeTx--;
      this.#releaseLock();
      this.#releaseFileWriteLock();
      if (committed) this.#notifyCommit(ws);
    }
  }

  #notifyCommit(ws: WriteState): void {
    if (ws.committedPaths.length > 0 && this.#onCommit.size > 0) {
      const committed = ws.committedPaths;
      for (const listener of this.#onCommit) {
        try {
          listener(committed);
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
    if (ws.typesTouched && this.#onTypeChange.size > 0) {
      for (const listener of this.#onTypeChange) {
        try {
          listener();
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
    if (ws.linkWakeKeys.length > 0 && this.#onLinkWake.size > 0) {
      const keys = ws.linkWakeKeys;
      for (const listener of this.#onLinkWake) {
        try {
          listener(keys);
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
    if (ws.linkPendingAdded && this.#onLinkPending.size > 0) {
      for (const listener of this.#onLinkPending) {
        try {
          listener();
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
    if (ws.linkSweepNeeded && this.#onLinkSweepNeeded.size > 0) {
      for (const listener of this.#onLinkSweepNeeded) {
        try {
          listener();
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
    if (ws.vecQueued && this.#onVecQueued.size > 0) {
      for (const listener of this.#onVecQueued) {
        try {
          listener();
        } catch {
          // Post-commit listeners must never turn a committed write into a failure.
        }
      }
    }
  }

  #makeReadTx(ctx: TxContext): ReadTx {
    return {
      get: id => this.#readOp(ctx, () => this.#getSync(id)),
      getMany: ids => this.#readOp(ctx, () => this.#getManySync(ids)),
      child: (parent_id, name) => this.#readOp(ctx, () => this.#childSync(parent_id, name)),
      children: (parent_id, page) => this.#readOp(ctx, () => this.#childrenSync(parent_id, page)),
      subtree: (id, page) => this.#readOp(ctx, () => this.#subtreeSync(id, page)),
      byUrn: urn => this.#readOp(ctx, () => this.#byUrnSync(urn)),
      can: (user_id, permission, atom_id) => this.#readOp(ctx, () => this.#canSync(user_id, permission, atom_id)),
      canMany: (user_id, permissions, atom_ids) => this.#readOp(ctx, () => this.#canManySync(user_id, permissions, atom_ids)),
      canBudgeted: (user_id, permission, atom_id, asking, cache) =>
        this.#readOp(ctx, () => this.#canBudgetedSync(user_id, permission, atom_id, asking, cache)),
      governing: atom_id => this.#readOp(ctx, () => this.#governingPublicSync(atom_id)),
      listedBelow: (atom_id, limit) => this.#readOp(ctx, () => this.#listedBelowSync(atom_id, limit)),
      ofTypeAtLeast: (type, n) => this.#readOp(ctx, () => this.#ofTypeAtLeastSync(type, n)),
      childrenOfTypeAtLeast: (parent_id, type, n) => this.#readOp(ctx, () => this.#childrenOfTypeAtLeastSync(parent_id, type, n)),
      typesOfChildren: (parent_id, limit) => this.#readOp(ctx, () => this.#typesOfChildrenSync(parent_id, limit)),
      namesOfChildren: (parent_id, limit, after) => this.#readOp(ctx, () => this.#namesOfChildrenSync(parent_id, limit, after)),
      childrenAs: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, () => this.#childrenAsSync(user_id, permission, parent_id, page, also)),
      childrenAsLight: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, () => this.#childrenAsLightSync(user_id, permission, parent_id, page, also)),
      subtreeAs: (user_id, permission, id, page, also, closing) =>
        this.#readOp(ctx, () => this.#subtreeAsSync(user_id, permission, id, page, also, closing)),
      findAs: (user_id, permission, sought, limit, also, from, within, place, filters) =>
        this.#findAsOp(ctx, user_id, permission, sought, limit, also, from, within === undefined ? "all" : within, place, filters),
      queryWordSearchAs: (user_id, permission, question, options) =>
        this.#queryWordSearchAsOp(ctx, user_id, permission, question, options),
      queryScopeOf: (user_id, permission, options) => this.#queryScopeOfOp(ctx, user_id, permission, options),
      vecMeta: () => this.#readOp(ctx, () => vecMetaSqlite(this.#vecHost())),
      vecReadAtomRows: (atomIds, gen) => {
        if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, () => vecReadAtomRowsSqlite(this.#vecHost(), clean, gen));
      },
      vecStateByAtomIds: atomIds => {
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, () => vecStateByAtomIdsSqlite(this.#vecHost(), clean));
      },
      vecQueueIdsInPaths: (spans, outRange, limit) => {
        const cap = whole(limit, 65, 1, 200, "limit");
        return this.#readOp(ctx, () => vecQueueIdsInPathsSqlite(this.#vecHost(), spans, outRange, cap));
      },
      place: id => this.#readOp(ctx, () => this.#placeSync(id)),
      places: ids => this.#readOp(ctx, () => this.#placesSync(ids)),
      placeByUrn: urn => this.#readOp(ctx, () => this.#placeByUrnSync(urn)),
      childPlace: (parent_id, name) => this.#readOp(ctx, () => this.#childPlaceSync(parent_id, name)),
      placesOfChildren: (parent_id, limit, after, options) => this.#readOp(ctx, () => this.#placesOfChildrenSync(parent_id, limit, after, options)),
      scanPlacesAs: (user_id, root_id, options) => this.#readOp(ctx, () => this.#scanPlacesAsSync(user_id, root_id, options)),
      subtreeSummary: (id, limit) => this.#readOp(ctx, () => this.#subtreeSummarySync(id, limit)),
      agentTrailUsage: (ownerId, nowMs, limits) => this.#readOp(ctx, () => this.#agentTrailUsageSync(ownerId, nowMs, limits)),
      listAgentTrail: (agentId, nowMs, options) => this.#readOp(ctx, () => this.#listAgentTrailSync(agentId, nowMs, options)),
      listOwnerAgentTrailSince: (ownerId, sinceMs, nowMs, limit) =>
        this.#readOp(ctx, () => this.#listOwnerAgentTrailSinceSync(ownerId, sinceMs, nowMs, limit)),
      getAgentTrailEntry: (agentId, seq, nowMs) => this.#readOp(ctx, () => this.#getAgentTrailEntrySync(agentId, seq, nowMs)),
      countAgentTrailRevisions: (agentId, atomId, afterRevision, upToRevision) =>
        this.#readOp(ctx, () => this.#countAgentTrailRevisionsSync(agentId, atomId, afterRevision, upToRevision)),
      agentTrailCountsByAgent: (ownerId, nowMs) => this.#readOp(ctx, () => this.#agentTrailCountsByAgentSync(ownerId, nowMs)),
      listAgentReads: (agentId, cutoffDay) => this.#readOp(ctx, () => this.#listAgentReadsSync(agentId, cutoffDay)),
      agentReadTotalsByAgent: (ownerId, cutoffDay) => this.#readOp(ctx, () => this.#agentReadTotalsByAgentSync(ownerId, cutoffDay)),
      subtreeBinStats: (atomId, maxAtoms, maxBytes) => this.#readOp(ctx, () => this.#subtreeBinStatsSync(atomId, maxAtoms, maxBytes)),
      getBinEntry: (binId, nowMs) => this.#readOp(ctx, () => this.#getBinEntrySync(binId, nowMs)),
      listBin: (ownerId, nowMs, page) => this.#readOp(ctx, () => this.#listBinSync(ownerId, nowMs, page)),
      binAtoms: binId => this.#readOp(ctx, () => this.#binAtomsSync(binId)),
      binGrants: binId => this.#readOp(ctx, () => this.#binGrantsSync(binId)),
      binGrantSnapshot: listedAtomIds => this.#readOp(ctx, () => this.#binGrantSnapshotSync(listedAtomIds)),
      edgesFrom: (fromIds, kind) => this.#readOp(ctx, () => this.#edgesFromSync(fromIds, kind)),
      atomPlacesMeta: ids => this.#readOp(ctx, () => this.#atomPlacesMetaSync(ids)),
      edgesFromBounded: (fromId, limit, kinds) => this.#readOp(ctx, () => this.#edgesFromBoundedSync(fromId, limit, kinds)),
      backlinkFromIdsPage: (toId, kind, afterFromId, limit) => this.#readOp(ctx, () => this.#backlinkFromIdsPageSync(toId, kind, afterFromId, limit)),
      supersedesIncomingBatch: (targetIds, capPerTarget, capTotal) => this.#readOp(ctx, () => this.#supersedesIncomingBatchSync(targetIds, capPerTarget, capTotal)),
      supersedesOutgoingPairs: (fromIds, toIds) => this.#readOp(ctx, () => this.#supersedesOutgoingPairsSync(fromIds, toIds)),
      tagsOfAtom: atomId => this.#readOp(ctx, () => this.#tagsOfAtomSync(atomId)),
      tagsOfAtoms: atomIds => this.#readOp(ctx, () => this.#tagsOfAtomsSync(atomIds)),
      tagAtomIdsPage: (tagKey, afterAtomId, limit, afterSource) => this.#readOp(ctx, () => this.#tagAtomIdsPageSync(tagKey, afterAtomId, limit, afterSource)),
      tagKeyPage: opts => this.#readOp(ctx, () => this.#tagKeyPageSync(opts)),
      markdownTypeNames: () => this.#readOp(ctx, () => this.#markdownTypeNamesSync()),
      atomIdsByTypesPage: (types, afterId, limit) => this.#readOp(ctx, () => this.#atomIdsByTypesPageSync(types, afterId, limit)),
      pendingLinksFrom: fromIds => this.#readOp(ctx, () => this.#pendingLinksFromSync(fromIds)),
      pendingLinksExist: pairs => this.#readOp(ctx, () => this.#pendingLinksExistSync(pairs)),
      binLinks: binId => this.#readOp(ctx, () => this.#binLinksSync(binId)),
      placesByUrn: urns => this.#readOp(ctx, () => this.#placesByUrnSync(urns)),
      childrenByExactNames: pairs => this.#readOp(ctx, () => this.#childrenByExactNamesSync(pairs)),
      unindexedIds: () => this.#readOp(ctx, () => this.#unindexedIdsSync()),
      childrenByFoldedKeys: (parentIds, foldedKeys, perKeyLimit) => this.#readOp(ctx, () => this.#childrenByFoldedKeysSync(parentIds, foldedKeys, perKeyLimit)),
      atomsByFoldedKeys: (foldedKeys, perKeyLimit, totalLimit) => this.#readOp(ctx, () => this.#atomsByFoldedKeysSync(foldedKeys, perKeyLimit, totalLimit)),
      childrenPlacesBounded: (parentIds, perParentLimit, totalLimit) => this.#readOp(ctx, () => this.#childrenPlacesBoundedSync(parentIds, perParentLimit, totalLimit)),
      textAuthorsByIds: ids => this.#readOp(ctx, () => this.#textAuthorsByIdsSync(ids)),
      hasLinkWake: skipKeys => this.#readOp(ctx, () => this.#hasLinkWakeSync(skipKeys)),
      pendingLinksForKey: (key, afterFromId, limit) => this.#readOp(ctx, () => this.#pendingLinksForKeySync(key, afterFromId, limit)),
      linkWakeCursor: (afterKey, skipKeys) => this.#readOp(ctx, () => this.#linkWakeCursorSync(afterKey, skipKeys)),
      linkSweepState: () => this.#readOp(ctx, () => this.#linkSweepStateSync()),
      atomsForLinkSweep: (afterId, limit) => this.#readOp(ctx, () => this.#atomsForLinkSweepSync(afterId, limit)),
      hasPendingLinks: () => this.#readOp(ctx, () => this.#hasPendingLinksSync()),
      pendingLinksPage: (afterFromId, afterKey, limit) => this.#readOp(ctx, () => this.#pendingLinksPageSync(afterFromId, afterKey, limit)),
      existingFoldedNameKeys: foldedKeys => this.#readOp(ctx, () => this.#existingFoldedNameKeysSync(foldedKeys)),
      binIdsTaken: binId => this.#readOp(ctx, () => this.#binIdsTakenSync(binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, () => this.#binUsageSync(ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, () => this.#binAtomIdsSync(ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, () => this.#getDraftSync(userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, () => this.#listDraftMetasSync(userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, () => this.#listOpenedSync(userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, () => this.#isMemberPublicSync(user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, () => this.#keyFingerprintSync()),
      seedRevision: () => this.#readOp(ctx, () => this.#seedRevisionSync()),
      vecMeaningConfig: () => this.#readOp(ctx, () => vecMeaningConfigSqlite(this.#vecHost())),
      searchPathsOf: typeName => this.#readOp(ctx, () => this.#searchPathsOf(text(typeName, "type"))),
      changes: (after, limit) => this.#changesOp(ctx, after, limit),
      reading: work => this.#runReading(work, ctx),
    };
  }

  #makeWriteTx(ctx: TxContext): WriteTx {
    return {
      get: id => this.#readOp(ctx, () => this.#getSync(id)),
      getMany: ids => this.#readOp(ctx, () => this.#getManySync(ids)),
      child: (parent_id, name) => this.#readOp(ctx, () => this.#childSync(parent_id, name)),
      children: (parent_id, page) => this.#readOp(ctx, () => this.#childrenSync(parent_id, page)),
      subtree: (id, page) => this.#readOp(ctx, () => this.#subtreeSync(id, page)),
      byUrn: urn => this.#readOp(ctx, () => this.#byUrnSync(urn)),
      can: (user_id, permission, atom_id) => this.#readOp(ctx, () => this.#canSync(user_id, permission, atom_id)),
      canMany: (user_id, permissions, atom_ids) => this.#readOp(ctx, () => this.#canManySync(user_id, permissions, atom_ids)),
      canBudgeted: (user_id, permission, atom_id, asking, cache) =>
        this.#readOp(ctx, () => this.#canBudgetedSync(user_id, permission, atom_id, asking, cache)),
      governing: atom_id => this.#readOp(ctx, () => this.#governingPublicSync(atom_id)),
      listedBelow: (atom_id, limit) => this.#readOp(ctx, () => this.#listedBelowSync(atom_id, limit)),
      ofTypeAtLeast: (type, n) => this.#readOp(ctx, () => this.#ofTypeAtLeastSync(type, n)),
      childrenOfTypeAtLeast: (parent_id, type, n) => this.#readOp(ctx, () => this.#childrenOfTypeAtLeastSync(parent_id, type, n)),
      typesOfChildren: (parent_id, limit) => this.#readOp(ctx, () => this.#typesOfChildrenSync(parent_id, limit)),
      namesOfChildren: (parent_id, limit, after) => this.#readOp(ctx, () => this.#namesOfChildrenSync(parent_id, limit, after)),
      childrenAs: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, () => this.#childrenAsSync(user_id, permission, parent_id, page, also)),
      childrenAsLight: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, () => this.#childrenAsLightSync(user_id, permission, parent_id, page, also)),
      subtreeAs: (user_id, permission, id, page, also, closing) =>
        this.#readOp(ctx, () => this.#subtreeAsSync(user_id, permission, id, page, also, closing)),
      findAs: (user_id, permission, sought, limit, also, from, within, place, filters) =>
        this.#findAsOp(ctx, user_id, permission, sought, limit, also, from, within === undefined ? "all" : within, place, filters),
      queryWordSearchAs: (user_id, permission, question, options) =>
        this.#queryWordSearchAsOp(ctx, user_id, permission, question, options),
      queryScopeOf: (user_id, permission, options) => this.#queryScopeOfOp(ctx, user_id, permission, options),
      vecMeta: () => this.#readOp(ctx, () => vecMetaSqlite(this.#vecHost())),
      vecReadAtomRows: (atomIds, gen) => {
        if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, () => vecReadAtomRowsSqlite(this.#vecHost(), clean, gen));
      },
      vecStateByAtomIds: atomIds => {
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, () => vecStateByAtomIdsSqlite(this.#vecHost(), clean));
      },
      vecQueueIdsInPaths: (spans, outRange, limit) => {
        const cap = whole(limit, 65, 1, 200, "limit");
        return this.#readOp(ctx, () => vecQueueIdsInPathsSqlite(this.#vecHost(), spans, outRange, cap));
      },
      place: id => this.#readOp(ctx, () => this.#placeSync(id)),
      places: ids => this.#readOp(ctx, () => this.#placesSync(ids)),
      placeByUrn: urn => this.#readOp(ctx, () => this.#placeByUrnSync(urn)),
      childPlace: (parent_id, name) => this.#readOp(ctx, () => this.#childPlaceSync(parent_id, name)),
      placesOfChildren: (parent_id, limit, after, options) => this.#readOp(ctx, () => this.#placesOfChildrenSync(parent_id, limit, after, options)),
      scanPlacesAs: (user_id, root_id, options) => this.#readOp(ctx, () => this.#scanPlacesAsSync(user_id, root_id, options)),
      subtreeSummary: (id, limit) => this.#readOp(ctx, () => this.#subtreeSummarySync(id, limit)),
      agentTrailUsage: (ownerId, nowMs, limits) => this.#readOp(ctx, () => this.#agentTrailUsageSync(ownerId, nowMs, limits)),
      listAgentTrail: (agentId, nowMs, options) => this.#readOp(ctx, () => this.#listAgentTrailSync(agentId, nowMs, options)),
      listOwnerAgentTrailSince: (ownerId, sinceMs, nowMs, limit) =>
        this.#readOp(ctx, () => this.#listOwnerAgentTrailSinceSync(ownerId, sinceMs, nowMs, limit)),
      getAgentTrailEntry: (agentId, seq, nowMs) => this.#readOp(ctx, () => this.#getAgentTrailEntrySync(agentId, seq, nowMs)),
      countAgentTrailRevisions: (agentId, atomId, afterRevision, upToRevision) =>
        this.#readOp(ctx, () => this.#countAgentTrailRevisionsSync(agentId, atomId, afterRevision, upToRevision)),
      agentTrailCountsByAgent: (ownerId, nowMs) => this.#readOp(ctx, () => this.#agentTrailCountsByAgentSync(ownerId, nowMs)),
      listAgentReads: (agentId, cutoffDay) => this.#readOp(ctx, () => this.#listAgentReadsSync(agentId, cutoffDay)),
      agentReadTotalsByAgent: (ownerId, cutoffDay) => this.#readOp(ctx, () => this.#agentReadTotalsByAgentSync(ownerId, cutoffDay)),
      subtreeBinStats: (atomId, maxAtoms, maxBytes) => this.#readOp(ctx, () => this.#subtreeBinStatsSync(atomId, maxAtoms, maxBytes)),
      getBinEntry: (binId, nowMs) => this.#readOp(ctx, () => this.#getBinEntrySync(binId, nowMs)),
      listBin: (ownerId, nowMs, page) => this.#readOp(ctx, () => this.#listBinSync(ownerId, nowMs, page)),
      binAtoms: binId => this.#readOp(ctx, () => this.#binAtomsSync(binId)),
      binGrants: binId => this.#readOp(ctx, () => this.#binGrantsSync(binId)),
      binGrantSnapshot: listedAtomIds => this.#readOp(ctx, () => this.#binGrantSnapshotSync(listedAtomIds)),
      edgesFrom: (fromIds, kind) => this.#readOp(ctx, () => this.#edgesFromSync(fromIds, kind)),
      atomPlacesMeta: ids => this.#readOp(ctx, () => this.#atomPlacesMetaSync(ids)),
      edgesFromBounded: (fromId, limit, kinds) => this.#readOp(ctx, () => this.#edgesFromBoundedSync(fromId, limit, kinds)),
      backlinkFromIdsPage: (toId, kind, afterFromId, limit) => this.#readOp(ctx, () => this.#backlinkFromIdsPageSync(toId, kind, afterFromId, limit)),
      supersedesIncomingBatch: (targetIds, capPerTarget, capTotal) => this.#readOp(ctx, () => this.#supersedesIncomingBatchSync(targetIds, capPerTarget, capTotal)),
      supersedesOutgoingPairs: (fromIds, toIds) => this.#readOp(ctx, () => this.#supersedesOutgoingPairsSync(fromIds, toIds)),
      tagsOfAtom: atomId => this.#readOp(ctx, () => this.#tagsOfAtomSync(atomId)),
      tagsOfAtoms: atomIds => this.#readOp(ctx, () => this.#tagsOfAtomsSync(atomIds)),
      tagAtomIdsPage: (tagKey, afterAtomId, limit, afterSource) => this.#readOp(ctx, () => this.#tagAtomIdsPageSync(tagKey, afterAtomId, limit, afterSource)),
      tagKeyPage: opts => this.#readOp(ctx, () => this.#tagKeyPageSync(opts)),
      markdownTypeNames: () => this.#readOp(ctx, () => this.#markdownTypeNamesSync()),
      atomIdsByTypesPage: (types, afterId, limit) => this.#readOp(ctx, () => this.#atomIdsByTypesPageSync(types, afterId, limit)),
      pendingLinksFrom: fromIds => this.#readOp(ctx, () => this.#pendingLinksFromSync(fromIds)),
      pendingLinksExist: pairs => this.#readOp(ctx, () => this.#pendingLinksExistSync(pairs)),
      binLinks: binId => this.#readOp(ctx, () => this.#binLinksSync(binId)),
      placesByUrn: urns => this.#readOp(ctx, () => this.#placesByUrnSync(urns)),
      childrenByExactNames: pairs => this.#readOp(ctx, () => this.#childrenByExactNamesSync(pairs)),
      unindexedIds: () => this.#readOp(ctx, () => this.#unindexedIdsSync()),
      childrenByFoldedKeys: (parentIds, foldedKeys, perKeyLimit) => this.#readOp(ctx, () => this.#childrenByFoldedKeysSync(parentIds, foldedKeys, perKeyLimit)),
      atomsByFoldedKeys: (foldedKeys, perKeyLimit, totalLimit) => this.#readOp(ctx, () => this.#atomsByFoldedKeysSync(foldedKeys, perKeyLimit, totalLimit)),
      childrenPlacesBounded: (parentIds, perParentLimit, totalLimit) => this.#readOp(ctx, () => this.#childrenPlacesBoundedSync(parentIds, perParentLimit, totalLimit)),
      textAuthorsByIds: ids => this.#readOp(ctx, () => this.#textAuthorsByIdsSync(ids)),
      hasLinkWake: skipKeys => this.#readOp(ctx, () => this.#hasLinkWakeSync(skipKeys)),
      pendingLinksForKey: (key, afterFromId, limit) => this.#readOp(ctx, () => this.#pendingLinksForKeySync(key, afterFromId, limit)),
      linkWakeCursor: (afterKey, skipKeys) => this.#readOp(ctx, () => this.#linkWakeCursorSync(afterKey, skipKeys)),
      linkSweepState: () => this.#readOp(ctx, () => this.#linkSweepStateSync()),
      atomsForLinkSweep: (afterId, limit) => this.#readOp(ctx, () => this.#atomsForLinkSweepSync(afterId, limit)),
      hasPendingLinks: () => this.#readOp(ctx, () => this.#hasPendingLinksSync()),
      pendingLinksPage: (afterFromId, afterKey, limit) => this.#readOp(ctx, () => this.#pendingLinksPageSync(afterFromId, afterKey, limit)),
      existingFoldedNameKeys: foldedKeys => this.#readOp(ctx, () => this.#existingFoldedNameKeysSync(foldedKeys)),
      binIdsTaken: binId => this.#readOp(ctx, () => this.#binIdsTakenSync(binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, () => this.#binUsageSync(ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, () => this.#binAtomIdsSync(ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, () => this.#getDraftSync(userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, () => this.#listDraftMetasSync(userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, () => this.#listOpenedSync(userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, () => this.#isMemberPublicSync(user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, () => this.#keyFingerprintSync()),
      seedRevision: () => this.#readOp(ctx, () => this.#seedRevisionSync()),
      vecMeaningConfig: () => this.#readOp(ctx, () => vecMeaningConfigSqlite(this.#vecHost())),
      searchPathsOf: typeName => this.#readOp(ctx, () => this.#searchPathsOf(text(typeName, "type"))),
      reading: work => this.#runReading(work, ctx),
      create: (atom, by) => this.#writeOp(ctx, ws => this.#createSync(ws, atom, by)),
      update: (id, change, by) => this.#writeOp(ctx, ws => this.#updateSync(ws, id, change, by)),
      move: (id, parent_id, by) => this.#writeOp(ctx, ws => this.#moveSync(ws, id, parent_id, by)),
      remove: (id, by) => this.#writeOp(ctx, ws => this.#removeSync(ws, id, by)),
      setKeyFingerprint: fingerprint => this.#writeOp(ctx, () => this.#setKeyFingerprintSync(fingerprint)),
      setSeedRevision: revision => this.#writeOp(ctx, () => this.#setSeedRevisionSync(revision)),
      vecSetModel: (model, options) =>
        this.#writeOp(ctx, ws => {
          const res = vecSetModelSqlite(this.#vecHost(), model, options);
          if (model !== null) ws.vecQueued = true;
          return res;
        }),
      recordAgentTrail: (entry, limits) => this.#writeOp(ctx, () => this.#recordAgentTrailSync(entry, limits)),
      deleteAgentTrailAndReads: filter => this.#writeOp(ctx, () => this.#deleteAgentTrailAndReadsSync(filter)),
      purgeExpiredBinStep: (nowMs, limits) => this.#writeOp(ctx, () => this.#purgeExpiredBinStepSync(nowMs, limits)),
      moveToBin: input => this.#writeOp(ctx, ws => this.#moveToBinSync(ws, input)),
      deleteBinEntry: (binId, ownerId, nowMs) => this.#writeOp(ctx, () => this.#deleteBinEntrySync(binId, ownerId, nowMs)),
      emptyBinStep: (ownerId, nowMs, limits) => this.#writeOp(ctx, () => this.#emptyBinStepSync(ownerId, nowMs, limits)),
      transferBinToAdmin: removedUserId => this.#writeOp(ctx, () => this.#transferBinToAdminSync(removedUserId)),
      clearUserDraftsAndOpened: userId => this.#writeOp(ctx, () => this.#clearUserDraftsAndOpenedSync(userId)),
      insertBulkSubtree: input => this.#writeOp(ctx, ws => this.#insertBulkSubtreeSync(ws, input)),
      applyEdgeDiff: diff => this.#writeOp(ctx, ws => this.#applyEdgeDiffSync(ws, diff)),
      applyBulkEdgeOps: ops => this.#writeOp(ctx, ws => this.#applyBulkEdgeOpsSync(ws, ops)),
      enqueueLinkWakes: keys => this.#writeOp(ctx, ws => this.#enqueueLinkWakesSync(ws, keys)),
      finishLinkWake: (key, afterFromId, done) => this.#writeOp(ctx, () => this.#finishLinkWakeSync(key, afterFromId, done)),
      setLinkSweepState: patch => this.#writeOp(ctx, () => this.#setLinkSweepStateSync(patch)),
      backfillTextAuthors: rows => this.#writeOp(ctx, () => this.#backfillTextAuthorsSync(rows)),
      markLinkSweepNeeded: () => this.#writeOp(ctx, ws => this.#markLinkSweepNeededSync(ws)),
      transaction: (work, by) => this.#runTransaction(work, by, false, ctx),
      tryTransaction: (work, by) => this.#runTransaction(work, by, true, ctx),
    };
  }

  /**
   * C1, C2, C6. Writes what the record says of the operation this is called in, in its
   * transaction: it holds or goes with it. `row` is the atom as the operation left it (as
   * it last was, of one that was removed, with the time it went). The change that the
   * newest puts out of those the record remembers goes with it.
   */
  #changed(
    ws: WriteState,
    kind: Change["kind"],
    row: Row,
    by: Maker | null,
    more: { from?: { parent_id: string | null; path: string }; was?: { name: string; type: string }; atoms?: number } = {},
  ): void {
    if (this.#onCommit.size > 0) {
      ws.committedPaths.push(row.path);
      if (more.from !== undefined) ws.committedPaths.push(more.from.path);
    }
    const written = this.#record.run(
      kind,
      row.id,
      row.parent_id,
      row.path,
      row.name,
      row.type,
      row.revision,
      row.updated_at,
      by?.by ?? null,
      more.from?.parent_id ?? null,
      more.from?.path ?? null,
      more.was?.name ?? null,
      more.was?.type ?? null,
      more.atoms ?? null,
      by?.for ?? null,
      by?.allowed_by ?? null,
    );
    const number = Number(written.lastInsertRowid);
    if (number > this.#remembers) this.#forget.run(number - this.#remembers);
  }

  #current(): void {
    const format = this.#formatNow.get()!.user_version;
    if (format !== this.#format) throw tooNew(format, this.#format);
  }

  #existing(id: Id): Row {
    const row = this.#get.get(id);
    if (!row) throw new AtomError("atom.not_found", id);
    return row;
  }

  /**
   * H15, H19. A page from rows that come one at a time: at most `limit` atoms, and at most
   * PAGE_BYTES of docs and configs. The row after the last one kept is looked at and not
   * kept: it says that the list goes on.
   */
  #page(rows: Iterable<Row>, limit: number, mark: (row: Row) => string): Page {
    const kept: Row[] = [];
    let bytes = 0;
    let more = false;
    for (const row of rows) {
      const size = sizeOf(row);
      // One atom is never too much for a page: it holds at most two mebibytes.
      if (kept.length === limit || (kept.length > 0 && bytes + size > PAGE_BYTES)) {
        more = true;
        break;
      }
      kept.push(row);
      bytes += size;
    }
    return { atoms: kept.map(toAtom), next: more ? mark(kept[kept.length - 1]!) : null };
  }

  /**
   * P10, H19. The page of what was seen: read whole only now, a few at a time, in the
   * order it was seen in, for as long as the page stays within PAGE_BYTES. When that cuts
   * the page short, the list goes on after the last atom that is shown.
   */
  #shown(seen: Seen[], list: string, after: string | null, also: boolean): PageAs {
    const atoms: Atom[] = [];
    let bytes = 0;
    const page = (next: string | null): PageAs =>
      also ? { atoms, next, held: seen.slice(0, atoms.length).map(one => one.held === true) } : { atoms, next };
    for (let at = 0; at < seen.length; at += WHOLE_AT_A_TIME) {
      const some = seen.slice(at, at + WHOLE_AT_A_TIME);
      const whole = new Map(this.#byIds.all(JSON.stringify(some.map(one => one.place.id))).map(row => [row.id, row]));
      for (const one of some) {
        const row = whole.get(one.place.id)!;
        const size = sizeOf(row);
        if (atoms.length > 0 && bytes + size > PAGE_BYTES) return page(this.#marks.seal(list, seen[atoms.length - 1]!.mark));
        atoms.push(toAtom(row));
        bytes += size;
      }
    }
    return page(after === null ? null : this.#marks.seal(list, after));
  }

  /** #297: hydrates light atom rows via `LIGHT_ATOM_SQL_SQLITE` (zero `doc` or `config` read). */
  #shownLight(seen: Seen[], list: string, after: string | null, also: boolean): LightPageAs {
    const atoms: LightAtom[] = [];
    for (let at = 0; at < seen.length; at += WHOLE_AT_A_TIME) {
      const some = seen.slice(at, at + WHOLE_AT_A_TIME);
      const whole = new Map(this.#lightByIds.all(JSON.stringify(some.map(one => one.place.id))).map(row => [row.id, row]));
      for (const one of some) {
        const row = whole.get(one.place.id)!;
        const light: LightAtom = {
          id: row.id,
          parent_id: row.parent_id,
          path: row.path.split(SEPARATOR),
          name: row.name,
          type: row.type,
          system: row.system === 1,
          urn: row.urn ?? null,
          updated_at: row.updated_at,
          updated_by: row.updated_by,
          ...(row.updated_via !== null ? { updated_via: row.updated_via } : {}),
        };
        atoms.push(light);
      }
    }
    const next = after === null ? null : this.#marks.seal(list, after);
    return also ? { atoms, next, held: seen.map(one => one.held === true) } : { atoms, next };
  }

  /** What the search index upkeep in `search/sqlite-words.ts` needs of this kernel: its statements and its list of folders kept out. */
  #wordsHost(): SqliteWordsHost {
    return {
      db: this.#db,
      getUnindexed: () => this.#unindexed,
      setUnindexed: folders => (this.#unindexed = folders),
      getListRead: () => this.#listRead,
      setListRead: next => (this.#listRead = next),
      placeByUrn: this.#placeByUrn,
      stmts: { nameIndex: STATEMENTS.nameIndex, setNameIndex: STATEMENTS.setNameIndex },
      q: {
        nameIndexNow: this.#nameIndexNow,
        nameKeyPut: this.#nameKeyPut,
        nameKeyDrop: this.#nameKeyDrop,
        nameDelPut: this.#nameDelPut,
        nameDelDrop: this.#nameDelDrop,
        nameRowOf: this.#nameRowOf,
        nameRowPut: this.#nameRowPut,
        nameRowDrop: this.#nameRowDrop,
        nameTextPut: this.#nameTextPut,
        nameTextDrop: this.#nameTextDrop,
        textedBelow: this.#textedBelow,
        bodyTextedBelow: this.#bodyTextedBelow,
        subtreeNames: this.#subtreeNames,
        nameOf: this.#nameOf,
        atomTextRowOf: this.#atomTextRowOf,
        atomTextPut: this.#atomTextPut,
        atomTextDrop: this.#atomTextDrop,
        atomTextRowPut: this.#atomTextRowPut,
        atomTextRowDrop: this.#atomTextRowDrop,
        bodyOf: this.#bodyOf,
        typeChild: this.#typeChild,
        typeChildren: this.#typeChildren,
        typeSearchPut: this.#typeSearchPut,
        typeSearchDrop: this.#typeSearchDrop,
        typeSearchList: this.#typeSearchList,
        sweepSlice: this.#sweepSlice,
        sweepCheck: this.#sweepCheck,
      },
    };
  }

  #listed(): readonly string[] {
    return listedSqlite(this.#wordsHost());
  }

  #indexed(path: string, urn: string | null): boolean {
    return isIndexedSqlite(this.#wordsHost(), path, urn);
  }

  #indexName(ws: WriteState, id: Id, name: string): void {
    indexNameSqlite(this.#wordsHost(), ws, id, name);
  }

  #touchBodyText(ws: WriteState, id: Id): void {
    touchBodyTextSqlite(ws, id);
  }

  #index(ws: WriteState, id: Id, name: string): void {
    indexAtomSqlite(this.#wordsHost(), ws, id, name);
  }

  #unindexName(ws: WriteState, id: Id, name: string): void {
    unindexNameSqlite(this.#wordsHost(), ws, id, name);
  }

  #unindexBelow(ws: WriteState, path: string, lower: string, upper: string): void {
    unindexBelowSqlite(this.#wordsHost(), ws, path, lower, upper);
  }

  #writeTexts(ws: WriteState, clear = true): void {
    writeTextsSqlite(this.#wordsHost(), ws, clear);
  }

  #writeBodyTexts(ws: WriteState, clear = true): void {
    writeBodyTextsSqlite(this.#wordsHost(), ws, clear);
  }

  #touchesTypes(parent_id: Id | null, type: string, urn: string | null): boolean {
    return touchesTypesSqlite(this.#wordsHost(), parent_id, type, urn);
  }

  #searchPathsOf(typeName: string): SearchPath[] {
    return searchPathsOfSqlite(this.#wordsHost(), typeName);
  }

  #allTypeSearchPaths(): Map<string, SearchPath[]> {
    return allTypeSearchPathsSqlite(this.#wordsHost());
  }

  #pendingSweepTypes(): { type: string; paths: SearchPath[]; fingerprint: string }[] {
    return pendingSweepTypesSqlite(this.#wordsHost());
  }

  /**
   * ST19, H14 (#309): single writer for `atom.name` and `atom.sort_key` across create, update,
   * Bin restore/undo, copy, snapshot import, and seed loading. Checks `store['sorting']` once per
   * write transaction and deletes it in the same transaction when written by a different `SORTING`.
   */
  #writeAtomRow(ws: WriteState, op: { kind: "insert"; row: Row } | { kind: "update"; row: Row }): void {
    if (!ws.sortingChecked) {
      this.#clearStaleSorting.run(SORTING);
      ws.sortingChecked = true;
    }
    const key = sortKey(op.row.name);
    if (op.kind === "insert") {
      this.#insert.run({ ...op.row, text_by: op.row.text_by ?? null, text_via: op.row.text_via ?? null, sort_key: key });
    } else {
      const r = op.row;
      this.#write.run(r.name, key, r.type, r.system, r.doc, r.config, r.urn, r.revision, r.updated_at, r.updated_by, r.updated_via, r.text_by ?? null, r.text_via ?? null, r.id);
    }
  }

  /**
   * ST19, H14 (#309): ensures every `atom.sort_key` matches the current Bun/Unicode `SORTING`
   * fingerprint before anything is answered, rebuilding in batches inside one transaction when not.
   */
  #settleSorting(): void {
    const current = () =>
      this.#db.prepare<{ value: string }, [string]>(STATEMENTS.setting).get("sorting")?.value ?? null;
    if (current() === SORTING) return;
    this.#db
      .transaction(() => {
        if (current() === SORTING) return;
        backfillSortKeysSqlite(this.#db);
        const row = this.#db.prepare<{ value: string }, []>(STATEMENTS.nameIndex).get();
        if (row) {
          const parsed = JSON.parse(row.value) as { folders?: string[] } | string[];
          const folders = Array.isArray(parsed) ? parsed : (parsed.folders ?? []);
          this.#db.prepare(STATEMENTS.setNameIndex).run(JSON.stringify({ folders, fold: "" }));
        }
      })
      .immediate();
  }

  #settleNames(said: readonly string[] | undefined): void {
    settleNamesSqlite(this.#wordsHost(), said);
  }

  #rebuildSearchIndexes(folders: readonly string[]): void {
    rebuildSearchIndexesSqlite(this.#wordsHost(), folders);
  }

  #asker(name: string): (place: Place) => Id | null {
    const wanted = text(name, "permission");
    const asked = this.#permission(wanted);
    const counterpart = wanted.startsWith("atom.") ? `system.${wanted.slice("atom.".length)}` : null;
    let system: Id | null | undefined;
    return place => {
      if (place.system !== 1 || counterpart === null) return asked;
      if (system === undefined) {
        const folder = this.#placeByUrn.get("permissions");
        const found = folder ? this.#child.get(folder.id, counterpart) : null;
        system = found && found.type === "atom.permission" ? found.id : null;
      }
      return system;
    };
  }

  /** P14, P19: what listing as a user asks of each grant list, counted, and remembered for the answer. */
  #askingAs(user: Id, permission: string, also: string | undefined) {
    const ask = this.#asker(permission);
    const askAlso = also === undefined ? null : this.#asker(text(also, "also"));
    const verdicts = new Map<string, boolean>();
    const budget: Asking = { left: ASK_AT_MOST };
    const permitted = (who: Who, grants: Id, permission_id: Id | null): boolean | null => {
      if (permission_id === null) return false;
      const key = `${grants} ${permission_id}`;
      const known = verdicts.get(key);
      if (known !== undefined) return known;
      const verdict = this.#holds(who, grants, user, permission_id, budget);
      if (verdict !== null) verdicts.set(key, verdict);
      return verdict;
    };
    return {
      names: also === undefined ? [permission] : [permission, also],
      also: askAlso !== null,
      empty: (): PageAs => (askAlso !== null ? { atoms: [], next: null, held: [] } : { atoms: [], next: null }),
      /** Whether the user holds the permission, and the second one; nothing when this answer may not ask so much any more. */
      verdict: (who: Who, grants: Id | null, place: Place): { holds: boolean; held?: boolean } | null => {
        if (grants === null) return { holds: false };
        const holds = permitted(who, grants, ask(place));
        if (holds === null) return null;
        if (!holds || askAlso === null) return { holds };
        const held = permitted(who, grants, askAlso(place));
        return held === null ? null : { holds, held };
      },
    };
  }

  /**
   * P17: what is kept. The folders a permission is read from, where the seed puts them,
   * directly under the root `system`; and that root, while it holds one of them. Each is
   * looked up once.
   */
  #kept(): (Place & { urn: string })[] {
    const system = this.#placeByUrn.get(SYSTEM);
    if (!system || system.parent_id !== null) return [];
    const folders: (Place & { urn: string })[] = [];
    for (const urn of KEPT) {
      const folder = this.#placeByUrn.get(urn);
      if (folder && folder.parent_id === system.id) folders.push({ ...folder, urn });
    }
    return folders.length === 0 ? [] : [{ ...system, urn: SYSTEM }, ...folders];
  }

  /** P16: a grant list is made under the folder of the lists, and a grant in a grant list. */
  #placed(parent: Place | null, type: string): void {
    if (type === GRANT_LIST) {
      const lists = this.#placeByUrn.get("rbac");
      if (lists === null || parent === null || parent.id !== lists.id) throw fixed("a grant list is made under the folder of the lists");
    } else if (FIXED.has(type) && (parent === null || parent.type !== GRANT_LIST)) {
      throw fixed("a grant is made in a grant list");
    }
  }

  /** P13: a grant list has room for a thousand grants to groups. */
  #room(parent: Place | null, type: string): void {
    if (type !== GRANT_TO_GROUP || parent === null || parent.type !== GRANT_LIST) return;
    if (this.#nthOfKind.get(parent.id, GRANT_TO_GROUP, GROUP_GRANTS_LIMIT - 1)) throw tooMany();
  }

  /** P8. */
  #permission(name: string): Id {
    const wanted = text(name, "permission");
    const folder = this.#placeByUrn.get("permissions");
    const permission = folder ? this.#child.get(folder.id, wanted) : null;
    if (!permission || permission.type !== "atom.permission") throw new AtomError("permission.unknown", name);
    return permission.id;
  }

  /** Where the seed keeps what a permission is made of. Without the lists there is nothing to ask. */
  #who(): Who | null {
    const lists = this.#placeByUrn.get("rbac");
    if (!lists) return null;
    return { lists: lists.id, roles: this.#placeByUrn.get("roles")?.id ?? null, groups: this.#placeByUrn.get("groups")?.id ?? null };
  }

  /** P1, P4: the grant list of the nearest atom on the path that has one. */
  #governing(who: Who, path: string): Id | null {
    const ids = path.split(SEPARATOR);
    let nearest: Id | null = null;
    let depth = -1;
    for (const list of this.#listsFor.all(who.lists, JSON.stringify(ids))) {
      const at = ids.lastIndexOf(list.name);
      if (at > depth) {
        depth = at;
        nearest = list.id;
      }
    }
    return nearest;
  }

  /**
   * P2, P3: whether the grant list has a grant, to the user or to a group the user is a
   * member of, whose role holds the permission. It asks the list for the user, and then
   * goes through the grants to groups of the list, of which there are at most a thousand
   * (P13): its work does not grow with the grants to users, nor with anything that
   * someone who cannot write to the list can make.
   *
   * P14: when the one who asks keeps count (`asking`), each grant to a group that is asked
   * is counted, and a list with more of them than may still be asked is not begun: the
   * answer is then nothing, neither yes nor no.
   */
  #holds(who: Who, list: Id, user_id: Id, permission_id: Id, asking?: Asking): boolean | null {
    const direct = this.#grant.get(list, GRANT_TO_USER, user_id);
    if (direct && this.#roleHolds(who, roleOf(direct.doc), permission_id)) return true;

    const groups = this.#grantsOfKind.all(list, GRANT_TO_GROUP, GROUP_GRANTS_LIMIT);
    if (asking && groups.length > asking.left) return null;
    for (const { name } of groups) {
      if (asking) asking.left--;
      if (!this.#isMember(who, name, user_id)) continue;
      const grant = this.#grant.get(list, GRANT_TO_GROUP, name);
      if (grant && this.#roleHolds(who, roleOf(grant.doc), permission_id)) return true;
    }
    return false;
  }

  /** P12: a role is an `atom.role` under `roles`, and holds a permission by a child of its own type named by it. */
  #roleHolds(who: Who, role_id: string | null, permission_id: Id): boolean {
    if (role_id === null || who.roles === null) return false;
    const role = this.#place.get(role_id);
    if (!role || role.type !== "atom.role" || role.parent_id !== who.roles) return false;
    return this.#has.get(role_id, permission_id, "atom.role.permission") !== null;
  }

  /**
   * P12: a group is an `atom.group` under `groups`. Its members are in its child named
   * `members`, and in no other: whoever may make atoms elsewhere under a group does not
   * make members by it.
   */
  #isMember(who: Who, group_id: Id, user_id: Id): boolean {
    if (who.groups === null) return false;
    const group = this.#place.get(group_id);
    if (!group || group.type !== "atom.group" || group.parent_id !== who.groups) return false;
    const members = this.#kid.get(group_id, MEMBERS);
    if (!members || members.type !== "atom.group.member.folder") return false;
    return this.#has.get(members.id, user_id, "atom.group.member") !== null;
  }
}

/** An atom that a page of what a user may see is to show, with what is asked beside it. */
interface Seen {
  place: Place;
  /** Whether the user holds the second permission, when one was asked. */
  held?: boolean;
  /** What the mark of the page holds when the page ends with it: a name, or a path. */
  mark: string;
}

/** How many grants to groups an answer may still ask. P14. */
interface Asking {
  left: number;
}

interface Who {
  /** The folder of the grant lists. */
  lists: Id;
  roles: Id | null;
  groups: Id | null;
}

/** The name of the child of a group that holds its members. */
const MEMBERS = "members";

const PRAGMAS = new Map<string, string>([
  ["synchronous", "PRAGMA synchronous"],
  ["fullfsync", "PRAGMA fullfsync"],
  ["journal_mode", "PRAGMA journal_mode"],
  ["user_version", "PRAGMA user_version"],
  ["busy_timeout", "PRAGMA busy_timeout"],
]);

/**
 * The name of a list, for its marks: what kind of list it is and what it is a list of.
 * Written so that no two lists can have one name, whatever their parts hold.
 */
/** P23: at most this many atoms are closed in one subtree. */
export const CLOSING_AT_MOST = 100;

function closedOf(closing: unknown): Set<Id> {
  if (closing === undefined) return new Set();
  if (!Array.isArray(closing)) throw new AtomError("input.invalid", `closing: at most ${CLOSING_AT_MOST} ids`);
  const closed = new Set<Id>();
  // Every place, holes too, is an id; one id named twice is one atom.
  for (let i = 0; i < closing.length; i++) {
    closed.add(text(closing[i], "closing"));
    if (closed.size > CLOSING_AT_MOST) throw new AtomError("input.invalid", `closing: at most ${CLOSING_AT_MOST} ids`);
  }
  return closed;
}

function listOf(...parts: string[]): string {
  return JSON.stringify(parts);
}

/** H19: what an atom adds to a page, in bytes of its doc and its config as they are stored. */
function sizeOf(row: Row): number {
  return Buffer.byteLength(row.doc, "utf8") + (row.config === null ? 0 : Buffer.byteLength(row.config, "utf8"));
}

/**
 * P15: a grant is small. Whether a user may is answered by reading grants, so what a
 * grant can hold bounds what such a question can be made to read.
 */
function small(said: { type: string; json: string }): void {
  if ((said.type === GRANT_TO_USER || said.type === GRANT_TO_GROUP) && Buffer.byteLength(said.json, "utf8") > GRANT_LIMIT) {
    throw new AtomError("atom.too_large", `a grant: at most ${GRANT_LIMIT} bytes as JSON`);
  }
}

function kept(urn: string, about: string): AtomError {
  return new AtomError("atom.kept", `${urn} ${about}`);
}

function fixed(about: string): AtomError {
  return new AtomError("grant.fixed", about);
}

function tooMany(): AtomError {
  return new AtomError("atom.too_many", `a grant list holds at most ${GROUP_GRANTS_LIMIT} grants to groups`);
}

/** A change as it is stored. */
type ChangeRow = {
  number: number;
  kind: Change["kind"];
  id: string;
  parent_id: string | null;
  path: string;
  name: string;
  type: string;
  revision: number;
  at: string;
  by: string | null;
  from_parent: string | null;
  from_path: string | null;
  was_name: string | null;
  was_type: string | null;
  atoms: number | null;
  for_user: string | null;
  allowed_by: string | null;
};

/** What `record` is given, in the order of its places. */
type Recorded = [
  kind: string,
  id: string,
  parent_id: string | null,
  path: string,
  name: string,
  type: string,
  revision: number,
  at: string,
  by: string | null,
  from_parent: string | null,
  from_path: string | null,
  was_name: string | null,
  was_type: string | null,
  atoms: number | null,
  for_user: string | null,
  allowed_by: string | null,
];

/** C2. */
function toChange(row: ChangeRow): Change {
  const change: Change = {
    number: row.number,
    kind: row.kind,
    id: row.id,
    parent_id: row.parent_id,
    path: row.path.split(SEPARATOR),
    name: row.name,
    type: row.type,
    revision: row.revision,
    at: row.at,
    by: row.by,
  };
  if (row.from_path !== null) change.from = { parent_id: row.from_parent, path: row.from_path.split(SEPARATOR) };
  if (row.was_name !== null && row.was_type !== null) change.was = { name: row.was_name, type: row.was_type };
  if (row.atoms !== null) change.atoms = row.atoms;
  // AG12: of an agent's change, the user it acted for, and who allowed it.
  if (row.for_user !== null) change.for = row.for_user;
  if (row.allowed_by !== null) change.allowed_by = row.allowed_by;
  return change;
}


/** C7: a whole number from `least` to `most`, `unless` when nothing is said. */
function whole(value: unknown, unless: number, least: number, most: number, what: string): number {
  if (value === undefined) return unless;
  if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > most) {
    throw new AtomError("input.invalid", `${what}: a whole number from ${least} to ${most}`);
  }
  return value;
}

function toAtom(row: Row): Atom {
  const atom: Atom = {
    id: row.id,
    parent_id: row.parent_id,
    path: row.path.split(SEPARATOR),
    name: row.name,
    type: row.type,
    system: row.system === 1,
    doc: JSON.parse(row.doc) as JsonObject,
    config: row.config === null ? null : (JSON.parse(row.config) as JsonObject),
    urn: row.urn,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
  // AG12: the agent beside its owner, only where an agent wrote.
  if (row.created_via !== null) atom.created_via = row.created_via;
  if (row.updated_via !== null) atom.updated_via = row.updated_via;
  return atom;
}

/** R10: a time after `previous`, also when the clock has not moved since. */
export function later(previous: string): string {
  const now = Date.now();
  const before = Date.parse(previous);
  return new Date(now > before ? now : before + 1).toISOString();
}

/** The kernel in the shape the contract is written against. */
function modelFromWriter(
  writer: KernelWriter,
  close: () => Promise<void>,
  changes: (after?: number, limit?: number) => Promise<Changes>,
): Model {
  return {
    create: async (atom, by) => writer.create(atom, by),
    get: async id => writer.get(id),
    child: async (parent_id, name) => writer.child(parent_id, name),
    children: async (parent_id, page) => writer.children(parent_id, page),
    subtree: async (id, page) => writer.subtree(id, page),
    byUrn: async urn => writer.byUrn(urn),
    update: async (id, change, by) => writer.update(id, change, by),
    move: async (id, parent_id, by) => writer.move(id, parent_id, by),
    remove: async (id, by) => writer.remove(id, by),
    changes,
    can: async (user_id, permission, atom_id) => writer.can(user_id, permission, atom_id),
    governing: async atom_id => writer.governing(atom_id),
    listedBelow: async (atom_id, limit) => writer.listedBelow(atom_id, limit),
    ofTypeAtLeast: async (type, n) => writer.ofTypeAtLeast(type, n),
    childrenOfTypeAtLeast: async (parent_id, type, n) => writer.childrenOfTypeAtLeast(parent_id, type, n),
    typesOfChildren: async (parent_id, limit) => writer.typesOfChildren(parent_id, limit),
    namesOfChildren: async (parent_id, limit, after) => writer.namesOfChildren(parent_id, limit, after),
    childrenAs: async (user_id, permission, parent_id, page, also) => writer.childrenAs(user_id, permission, parent_id, page, also),
    subtreeAs: async (user_id, permission, id, page, also, closing) => writer.subtreeAs(user_id, permission, id, page, also, closing),
    findAs: async (user_id, permission, text, limit, from, within) => writer.findAs(user_id, permission, text, limit, undefined, from, within),
    batch: async work =>
      writer.transaction(tx =>
        work(
          modelFromWriter(
            tx,
            async () => {
              throw new AtomError("store.busy", "close: not inside a transaction");
            },
            async () => {
              throw new AtomError("input.invalid", "changes: not inside a transaction");
            },
          ),
        ),
      ),
    close,
  };
}

export function asModel(kernel: Kernel): Model {
  return modelFromWriter(
    kernel,
    async () => kernel.close(),
    async (after, limit) => kernel.changes(after, limit),
  );
}

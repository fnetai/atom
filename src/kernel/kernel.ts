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
  type FoundAtom,
  type FoundHow,
  type Id,
  type JsonObject,
  type MatchRange,
  type Model,
  type NewAtom,
  type Page,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../contract/model";
import { nameOf, unopened } from "./failures";
import {
  delKeysOfName,
  delKeysOfWord,
  fold,
  FOLDING,
  hasAccents,
  ID_NAMED_TYPES,
  isOneEdit,
  isSeparatorOnly,
  mapRange,
  mapText,
  nameIndexText,
  nameWordSpans,
  NEAR_QUERY_MAX,
  NEAR_QUERY_MIN,
  NEAR_WORD_MAX,
  NEAR_WORD_MIN,
  normalizeNameSep,
  SORTING,
  strip,
  WORD_BREAKS,
  wordsOf,
} from "./fold";
import { englishFormQueryPlan, ftsFormsOnlyQueryOf, ftsFormsQueryOf, ftsSlotQueryOf, reduceSearchWords, type EnglishFormPlan } from "./english";
import { sortKey } from "../shared/sort-key";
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
  LIGHT_ATOM_SQL_SQLITE,
  OPENED_MAX_PER_USER,
  type BinAtomRow,
  type BinEntry,
  type BinGrantRow,
  type BinLimits,
  type BinPurgeLimits,
  type BinPurgeResult,
  type BulkAtomInsert,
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
import {
  classifyNameKey,
  compareNameHits,
  comparePartialTextHits,
  compareTextHits,
  isOwnPath,
  drawSearchBudget,
  FILTERED_OUT_MOST,
  MATCHES_MOST,
  matchInName,
  matchNameWordsInName,
  matchNearInName,
  matchNearMultiWordInName,
  mergeRankedTextBatches,
  multiWordNearPlan,
  NAME_TIERS,
  nameWordsMatch,
  nameWordsMatchKey,
  nameWordsPlan,
  nearMultiWordIn,
  nearWordIn,
  parseStrictIsoTimestamp,
  partialNeedOf,
  PLACES_MOST,
  RANK_BYTES_MOST,
  RANK_DOCS_MOST,
  recordSearchWork,
  ROOTS_MATCHES_MOST,
  searchBounds,
  subtractPathSpans,
  type NameTier,
  type PartialRankedPlace,
  type RankedTextBatch,
  type RankedTextPlace,
} from "./search-rank";
export { FILTERED_OUT_MOST, MATCHES_MOST, matchInName, matchNearInName, PLACES_MOST, RANK_BYTES_MOST, RANK_DOCS_MOST, ROOTS_MATCHES_MOST };
import { backfillSortKeysSqlite, openStore, tooNew, type StoreOptions } from "./store";
import {
  extractText,
  fingerprintOfPaths,
  ftsQueryOfWords,
  isNonSearchableBuiltinTypeUrn,
  compilePartialNameMatcher,
  matchPartialNameIn,
  popcount8,
  scorePartialMatch,
  scoreTextMatch,
  SEARCH_WORDS_MAX,
  searchPathsOfTypeAtom,
  SWEEP_ATOMS_LIMIT,
  SWEEP_DOC_BYTES,
  SWEEP_TEXT_BYTES,
  TYPE_CHAIN_MAX,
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

type OrderedPlace = Place & { sort_key: string };

/** CL6: header metadata of a store snapshot for `ST8` streaming export. */
export interface ExportMeta {
  format: number;
  seed_revision: number | null;
  unindexed: string[];
}

/** CL6: one atom row as streamed by `ST8` export and accepted by `ST8` import; an export written before agents (format 9) has no `*_via`. */
export type ExportRow = Omit<Row, "created_via" | "updated_via"> & { created_via?: string | null; updated_via?: string | null };

/** CL6, CL7: options for `Kernel.importSnapshot`, loading a verified stream atomically into an empty store. */
export interface ImportOptions {
  seed_revision: number | null;
  unindexed: readonly string[];
  rows: Iterable<ExportRow> | AsyncIterable<ExportRow>;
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
  onCommit(listener: (paths: readonly string[]) => void): () => void;
  onTypeChange(listener: () => void): () => void;
  sweepPending(): Promise<string[]>;
  sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }>;
  sweep(): Promise<number>;
  exportSnapshot(
    onHeader: (meta: ExportMeta, tx: ReadTx) => void | Promise<void>,
    onAtom: (row: ExportRow, tx: ReadTx) => void | Promise<void>,
  ): Promise<void>;
  importSnapshot(input: ImportOptions): Promise<{ atoms: number }>;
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
  /** SC12: append-only log of atom ids whose `name_text` row needs syncing at commit (O(1) savepoint rollback). */
  textOps: Id[];
  /** SR5, SR7: append-only log of atom ids whose `atom_text` row needs syncing in last-written order (O(1) savepoint rollback). */
  bodyOps: Id[];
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

/** SC12: what `store` keeps of the index of names: the folders kept out of it, and the folding its keys were made with. */
interface NameIndex {
  folders: string[];
  fold: string;
}

/** SC8, SC11: what a search looks for, how many it answers, and how many visible matches it collects at most. */
export const FIND_TEXT_MOST = 100;
export const FIND_LIMIT = 20;
export const FIND_LIMIT_MOST = 50;
export const FIND_READS = 1000;
const ATOM_TYPE = "atom.type";
const BASE_TYPE = "atom";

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
  insert: `insert into atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via)
           values ($id, $parent_id, $path, $name, $sort_key, $type, $system, $doc, $config, $urn, $revision, $created_at, $updated_at, $created_by, $updated_by, $created_via, $updated_via)`,
  write: "update atom set name = ?, sort_key = ?, type = ?, system = ?, doc = ?, config = ?, urn = ?, revision = ?, updated_at = ?, updated_by = ?, updated_via = ? where id = ?",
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
  nthOfType: "select 1 as one from atom indexed by atom_ix_type where type = ?1 limit 1 offset ?2",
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
    "select id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via from atom where path > ?1 order by path limit ?2",
  anyAtom: "select 1 as one from atom indexed by atom_ix_path where path > '' limit 1",
  anyChange: "select 1 as one from change where number > 0 limit 1",
} as const;

/** SQLite search tier source descriptor shared by `#findAsInner` and query-plan tests (SR11, CL4). */
export interface SqliteSearchSource {
  from: string;
  where: string;
  order: string;
  keys: string;
  after: string;
  before: string;
  atom: string;
  bind: Record<string, string | number>;
  start: Record<string, string | number>;
}

const SQLITE_SEARCH_COLS = "a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at";
const SQLITE_SEARCH_OUT = "not (a.path >= $outLo and a.path < $outHi)";
const SQLITE_SEARCH_IN =
  `(substr(a.path, 1, instr(a.path || '/', '/') - 1) in (select value from json_each($roots)) or a.path = $ownExact or (a.path >= $lo and a.path < $hi)) and ${SQLITE_SEARCH_OUT}`;
const SQLITE_SEARCH_SPAN = "json_each($spans) p cross join atom a on a.path >= p.value->>0 and a.path < p.value->>1";
const SQLITE_SEARCH_FAR = "\u{10FFFF}";

/** Shared SQLite search SQL builders used identically by the kernel and EXPLAIN QUERY PLAN tests. */
export const sqliteSearchSql = {
  countPlaces: () =>
    "select count(*) as n from (select 1 from json_each($spans) p cross join atom a indexed by atom_ix_path on a.path >= p.value->>0 and a.path < p.value->>1 limit $n)",
  scanPlaces: () => `select ${SQLITE_SEARCH_COLS} from ${SQLITE_SEARCH_SPAN} where ${SQLITE_SEARCH_OUT}`,
  tierCount: (src: SqliteSearchSource) =>
    `select count(*) as n from (select 1 from ${src.from} where ${src.where} and ${src.after} limit $n)`,
  tierCut: (src: SqliteSearchSource) =>
    `select ${src.keys} from ${src.from} where ${src.where} and ${src.after} order by ${src.order} limit 1 offset $n`,
  tierPage: (src: SqliteSearchSource, everywhere: boolean, hasCut: boolean, bySpans = false) =>
    bySpans && !everywhere
      ? `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select ${src.keys}, ${SQLITE_SEARCH_COLS} from ${src.from} cross join ${src.atom} where ${src.where} and ${src.after} ${hasCut ? `and ${src.before}` : ""} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} order by ${src.order} limit $n`
      : `select ${src.keys}, ${SQLITE_SEARCH_COLS} from ${src.from} cross join ${src.atom} where ${src.where} and ${src.after} ${hasCut ? `and ${src.before}` : ""} and ${everywhere ? SQLITE_SEARCH_OUT : SQLITE_SEARCH_IN} order by ${src.order} limit $n`,
  nameKey: (word: number, qComp: string, eq: boolean, startCur = eq ? "" : SQLITE_SEARCH_FAR): SqliteSearchSource => ({
    from: "name_key k",
    where: eq ? "k.word = $word and k.key = $key and k.key < $end" : "k.word = $word and k.key < $end",
    order: eq ? "k.id" : "k.key, k.id",
    keys: "k.key as ckey, k.id as cur",
    after: eq ? "k.id > $cur" : "(k.key, k.id) > ($key, $cur)",
    before: "(k.key, k.id) < ($cutKey, $cut)",
    atom: "atom a on a.id = k.id",
    bind: { $word: word, $end: qComp + SQLITE_SEARCH_FAR },
    start: { $key: qComp, $cur: startCur },
  }),
  holds: (accented: boolean, qComp: string): SqliteSearchSource => ({
    from: "name_text t",
    where: "name_text match $q",
    order: "t.rowid",
    keys: "t.rowid as cur",
    after: "t.rowid > $cur",
    before: "t.rowid < $cut",
    atom: "name_row r indexed by atom_ix_name_row on r.row = t.rowid cross join atom a on a.id = r.id",
    bind: { $q: `${accented ? "name" : "plain"} : "${qComp.replaceAll('"', '""')}"` },
    start: { $cur: 0 },
  }),
  text: (ftsQuery: string): SqliteSearchSource => ({
    from: "atom_text t",
    where: "atom_text match $q",
    order: "t.rowid desc",
    keys: "t.rowid as cur",
    after: "t.rowid < $cur",
    before: "t.rowid > $cut",
    atom: "atom_text_row r indexed by atom_ix_text_row on r.row = t.rowid cross join atom a on a.id = r.id",
    bind: { $q: ftsQuery },
    start: { $cur: Number.MAX_SAFE_INTEGER },
  }),
  near: (delKey: string): SqliteSearchSource => ({
    from: "name_del k",
    where: "k.del = $del",
    order: "k.id",
    keys: "k.id as cur",
    after: "k.id > $cur",
    before: "k.id < $cut",
    atom: "atom a on a.id = k.id",
    bind: { $del: delKey },
    start: { $cur: "" },
  }),
};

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
  /** SR5: in-memory cursor for chunked sweeping of a type whose search paths changed. */
  #sweepCursor: { type: string; fingerprint: string; updated_at: string; id: string } | null = null;

  readonly #beginDeferred: Statement<unknown, []>;
  readonly #beginImmediate: Statement<unknown, []>;
  readonly #commit: Statement<unknown, []>;
  readonly #rollback: Statement<unknown, []>;
  readonly #opSavepoint: Statement<unknown, []>;
  readonly #opRelease: Statement<unknown, []>;
  readonly #opRollback: Statement<unknown, []>;
  readonly #exportBatch: Statement<Row, [string, number]>;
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
  readonly #write: Statement<unknown, [string, string, string, number, string, string | null, string | null, number, string, string | null, string | null, string]>;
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
   * before the write transaction begins, oldest first). Skips atoms whose revision changed, that
   * were removed, retyped, or moved below a secret folder between read and write. Updates
   * `type_search` with the fingerprint the text was read with once the type's end is reached.
   */
  async sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }> {
    // Phase 1: read candidate batch and prepare folded/stripped text outside any write lock.
    const plan = await this.#readOp(undefined, () => {
      const pending = this.#pendingSweepTypes();
      if (pending.length === 0) {
        this.#sweepCursor = null;
        return null;
      }
      // Continue the type we already have a cursor for if it is still pending with the same fingerprint.
      const chosen =
        this.#sweepCursor !== null
          ? pending.find(entry => entry.type === this.#sweepCursor!.type && entry.fingerprint === this.#sweepCursor!.fingerprint) ?? pending[0]!
          : pending[0]!;
      if (this.#sweepCursor === null || this.#sweepCursor.type !== chosen.type || this.#sweepCursor.fingerprint !== chosen.fingerprint) {
        this.#sweepCursor = { type: chosen.type, fingerprint: chosen.fingerprint, updated_at: "", id: "" };
      }

      const prepared: { id: string; revision: number; folded: string }[] = [];
      let scanned = 0;
      let docBytes = 0;
      let textBytes = 0;
      let lastAt = this.#sweepCursor.updated_at;
      let lastId = this.#sweepCursor.id;
      let reachedEnd = true;

      // Stream rows with `.iterate()` so SQLite stops as soon as 1,000 atoms, 64 MiB of docs, or 4 MiB of text is reached.
      for (const row of this.#sweepSlice.iterate(chosen.type, this.#sweepCursor.updated_at, this.#sweepCursor.id, SWEEP_ATOMS_LIMIT + 1)) {
        if (scanned >= SWEEP_ATOMS_LIMIT) {
          reachedEnd = false;
          break;
        }
        const docSize = Buffer.byteLength(row.doc, "utf8");
        if (scanned > 0 && docBytes + docSize > SWEEP_DOC_BYTES) {
          reachedEnd = false;
          break;
        }
        const indexedNow = this.#indexed(row.path, row.urn);
        if (!indexedNow) {
          // SR12: never queue secret-folder rows into `prepared` (if the folder is un-secreted before Phase 2,
          // `update()` indexes its real text without bumping revision, and Phase 2 must not overwrite it with empty text).
          docBytes += docSize;
          scanned++;
          lastAt = row.updated_at;
          lastId = row.id;
          continue;
        }
        const folded = chosen.paths.length > 0 ? strip(extractText(JSON.parse(row.doc) as JsonObject, chosen.paths)) : "";
        const textSize = Buffer.byteLength(folded, "utf8");
        if (scanned > 0 && textBytes + textSize > SWEEP_TEXT_BYTES) {
          reachedEnd = false;
          break;
        }
        docBytes += docSize;
        textBytes += textSize;
        scanned++;
        prepared.push({ id: row.id, revision: row.revision, folded });
        lastAt = row.updated_at;
        lastId = row.id;
      }

      return {
        type: chosen.type,
        fingerprint: chosen.fingerprint,
        prepared,
        lastAt,
        lastId,
        reachedEnd,
        otherPending: pending.length > 1,
      };
    });

    if (plan === null) return { type: null, swept: 0, more: false };
    if (options?.beforeWrite) await options.beforeWrite();

    // Phase 2: short immediate write transaction applying only unchanged, still-indexed atoms.
    let swept = 0;
    await this.#writeOp(undefined, () => {
      for (const item of plan.prepared) {
        const now = this.#sweepCheck.get(item.id);
        if (!now || now.revision !== item.revision || now.type !== plan.type || !this.#indexed(now.path, now.urn)) continue;
        const existing = this.#atomTextRowOf.get(item.id);
        if (existing) {
          this.#atomTextDrop.run(existing.row);
          this.#atomTextRowDrop.run(item.id);
        }
        if (item.folded.length > 0) {
          const put = this.#atomTextPut.run(item.folded) as { lastInsertRowid: number | bigint };
          this.#atomTextRowPut.run(item.id, Number(put.lastInsertRowid));
        }
        swept++;
      }
      if (plan.reachedEnd) {
        // Record the exact fingerprint the swept text was read with: if the type changed again
        // while this sweep ran, the stored fingerprint will differ from the new one and trigger another sweep.
        if (plan.fingerprint === "") this.#typeSearchDrop.run(plan.type);
        else this.#typeSearchPut.run(plan.type, plan.fingerprint);
      }
    });

    // Advance/clear cursor only after Phase 2's transaction has committed cleanly.
    this.#sweepCursor = plan.reachedEnd ? null : { type: plan.type, fingerprint: plan.fingerprint, updated_at: plan.lastAt, id: plan.lastId };

    const more = !plan.reachedEnd || plan.otherPending || (await this.sweepPending()).length > 0;
    return { type: plan.type, swept, more };
  }

  /** SR5: sweeps all pending types in bounded transactions, yielding between each so other requests run. */
  async sweep(): Promise<number> {
    let total = 0;
    for (;;) {
      if (this.#closed) return total;
      const step = await this.sweepBatch();
      total += step.swept;
      if (!step.more) return total;
      await Bun.sleep(0);
    }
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
    });
  }

  /**
   * CL6, CL7 (ST8): atomically bulk-loads a verified stream into an empty store in one write
   * transaction, preserving atom IDs and metadata, leaving `change` empty (`last = 0`), writing
   * no `key_fingerprint`, recording `seed_revision` when non-null, setting `unindexed`, and
   * rebuilding all derived search indexes (`SC12`, `SR5`).
   */
  async importSnapshot(input: ImportOptions): Promise<{ atoms: number }> {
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
      let insertActive = true;
      const bulkInsert = (row: ExportRow): void => {
        if (!insertActive) throw new AtomError("input.invalid", "transaction has ended");
        try {
          this.#writeAtomRow(this.#als.getStore()!.writeState!, { kind: "insert", row: { ...row, created_via: row.created_via ?? null, updated_via: row.updated_via ?? null } });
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
        return { atoms };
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
    };
    this.#writeAtomRow(ws, { kind: "insert", row });
    if (this.#indexed(row.path, urn)) this.#index(ws, id, row.name);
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
    };
    const renamed = updated.name !== row.name;
    if (listedNow !== listedBefore) {
      const { lower: under, upper: over } = below(row.path);
      this.#unindexBelow(ws, row.path, under, over);
      this.#writeAtomRow(ws, { kind: "update", row: updated });
      for (const atom of this.#subtreeNames.iterate(row.path, under, over)) if (this.#indexed(atom.path, atom.urn)) this.#index(ws, atom.id, atom.name);
    } else {
      this.#writeAtomRow(ws, { kind: "update", row: updated });
      const isIndexed = this.#indexed(row.path, urn);
      if (wasIndexed && (!isIndexed || renamed)) this.#unindexName(ws, id, row.name);
      if (isIndexed && (!wasIndexed || renamed)) this.#indexName(ws, id, updated.name);
      // SR5: every revision-bumping write on an indexed (or formerly indexed) atom keeps `atom_text`
      // current so a concurrent sweep batch that skips this atom by `revision` never leaves stale text.
      if (wasIndexed || isIndexed) this.#touchBodyText(ws, id);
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
        `select id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via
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
    // Remove bin rows first so an entry is never half-purged, then its grants and atoms (all in the same tx).
    this.#db.query(`delete from bin where id in (select value from json_each(?))`).run(json);
    this.#db.query(`delete from bin_grant where bin_id in (select value from json_each(?))`).run(json);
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
        `insert into bin_atom (bin_id, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via)
         select ?1, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via
         from atom
         where path = ?2 or (path >= ?3 and path < ?4)`,
      )
      .run(input.binId, row.path, lower, upper);

    // Keep drafts and opened rows while in Bin so Undo/Restore preserves them.
    const removed = this.#removeSync(ws, input.atomId, input.asked, true);
    return { removed, binId: input.binId };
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
      };
      this.#writeAtomRow(ws, { kind: "insert", row });
      if (this.#indexed(row.path, row.urn)) this.#index(ws, row.id, row.name);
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

  async #findAsInner(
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
    const user = text(user_id, "user_id");
    if (typeof sought !== "string") throw new AtomError("input.invalid", "text: what is looked for");
    if (within !== "names" && within !== "text" && within !== "all") throw new AtomError("input.invalid", "in: names, text or all");
    const said = sought.trim();
    const length = [...said].length;
    if (length < 1 || length > FIND_TEXT_MOST) throw new AtomError("input.invalid", `text: 1 to ${FIND_TEXT_MOST} characters`);
    // A control character is in no name a person types, and SQLite's full-text query ends at a NUL.
    if (/[\u0000-\u001f\u007f]/.test(said)) throw new AtomError("input.invalid", "text: no control characters");
    const strippedQ = strip(said);
    const rawQWords = wordsOf(strippedQ);
    // SR7: drop English function words when any other word remains, then ignore words past SEARCH_WORDS_MAX.
    const { words: qWords, droppedFunctionWords } = reduceSearchWords(rawQWords, SEARCH_WORDS_MAX);
    const scoreRawQWords = droppedFunctionWords ? rawQWords : undefined;
    const most = whole(limit, FIND_LIMIT, 1, FIND_LIMIT_MOST, "limit");
    const own = from === undefined ? undefined : text(from, "from");
    let filterType: string | undefined;
    let filterUpdatedSince: string | undefined;
    if (filters !== undefined) {
      if (typeof filters !== "object" || filters === null) {
        throw new AtomError("input.invalid", "filters: an object");
      }
      if (filters.type !== undefined) {
        filterType = text(filters.type, "type");
        if (/[\u0000-\u001f\u007f]/.test(filterType)) {
          throw new AtomError("input.invalid", "type: no control characters");
        }
      }
      if (filters.updatedSince !== undefined) {
        if (typeof filters.updatedSince !== "string") {
          throw new AtomError("input.invalid", "updated_since: an ISO-8601 timestamp");
        }
        const parsed = parseStrictIsoTimestamp(filters.updatedSince);
        if (parsed === null) {
          throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
        }
        filterUpdatedSince = parsed;
      }
    }
    const ask = this.#asker(permission);
    const who = this.#who();
    if (!who) return { atoms: [], more: false };
    // Lone UTF-16 surrogates match no valid UTF-8 atom name or text; avoid SQLite U+FFFD substitution.
    if (!said.isWellFormed()) return { atoms: [], more: false };
    if (filterType !== undefined && ID_NAMED_TYPES.has(filterType)) return { atoms: [], more: false };

    // Collect secret folders and their path spans before resolving caller places so excluded
    // folders are dropped from counts, reads, and caller-supplied places alike.
    const secretIds: Id[] = [];
    const secretCuts: [string, string][] = [];
    for (const urn of this.#listed()) {
      const sp = this.#placeByUrn.get(urn);
      if (sp) {
        secretIds.push(sp.id);
        const sub = below(sp.path);
        secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
      }
    }
    const secretIdSet = new Set(secretIds);
    const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

    // SR14: resolve optional caller-bounded places (maximal unless `exact: true`).
    let boundPlaces: Place[] | null = null;
    let boundPlaceIds: ReadonlySet<Id> | null = null;
    const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
    if (place !== undefined && "places" in place && place.places !== undefined) {
      const seenReq = new Set<Id>();
      const fetched: Place[] = [];
      for (const rawId of place.places) {
        const cleanId = text(rawId, "places");
        if (seenReq.has(cleanId)) continue;
        seenReq.add(cleanId);
        const foundPlace = this.#place.get(cleanId);
        if (foundPlace && !secretIdSet.has(foundPlace.id) && !inSecretCut(foundPlace.path)) {
          fetched.push(foundPlace);
        }
      }
      if (exactPlaces) {
        boundPlaces = fetched;
      } else {
        fetched.sort((a, b) => a.path.length - b.path.length);
        const kept: Place[] = [];
        for (const p of fetched) {
          if (!kept.some(k => p.path === k.path || p.path.startsWith(k.path + SEPARATOR))) {
            kept.push(p);
          }
        }
        boundPlaces = kept;
      }
      if (boundPlaces.length === 0) return { atoms: [], more: false };
      boundPlaceIds = new Set(boundPlaces.map(p => p.id));
    }

    // SR13: resolve optional candidate path scope (checked only on candidate rows, never ancestors).
    let scopeRange: { lower: string; upper: string; mode: "under" | "outside" } | null = null;
    if (place !== undefined) {
      if ("under" in place) {
        if (exactPlaces) return { atoms: [], more: false };
        const sp = this.#place.get(text(place.under, "under"));
        if (!sp) return { atoms: [], more: false };
        if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
          return { atoms: [], more: false };
        }
        const { lower, upper } = below(sp.path);
        scopeRange = { lower, upper, mode: "under" };
      } else if ("outside" in place) {
        const sp = this.#place.get(text(place.outside, "outside"));
        if (sp) {
          const { lower, upper } = below(sp.path);
          scopeRange = { lower, upper, mode: "outside" };
        }
      }
    }
    const matchesPlace = (path: string): boolean => {
      if (scopeRange === null) return true;
      const inside = path >= scopeRange.lower && path < scopeRange.upper;
      return scopeRange.mode === "under" ? inside : !inside;
    };

    // Inside a transaction, what it wrote is in the full-text tables before they are read. The
    // marks stay: a part that is undone takes these rows with it, and they are written again at the end.
    if (this.#db.inTransaction && ws !== null) {
      if (ws.textOps.length > 0) this.#writeTexts(ws, false);
      if (ws.bodyOps.length > 0) this.#writeBodyTexts(ws, false);
    }

    const may = new Map<Id, boolean>();
    const rootListCache = new Map<Id, Id | null>();
    let hiddenAsked = 0;
    const visible = async (place: Place): Promise<boolean> => {
      const known = may.get(place.id);
      if (known !== undefined) return known;
      // The atom and every atom above it: each asked once in a search; for place-scoped callers,
      // from the highest bound place down; otherwise in the user's own directory, from that directory down.
      const ids = place.path.split(SEPARATOR);
      let start: number;
      if (boundPlaceIds !== null) {
        if (exactPlaces) {
          if (!boundPlaceIds.has(place.id)) {
            may.set(place.id, false);
            return false;
          }
          start = ids.length - 1;
        } else {
          start = ids.findIndex(id => boundPlaceIds.has(id));
          if (start === -1) {
            may.set(place.id, false);
            return false;
          }
        }
      } else {
        start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
      }
      let holds = true;
      for (const id of ids.slice(start)) {
        let answer = may.get(id);
        if (answer === undefined) {
          const at = id === place.id ? place : this.#place.get(id);
          const list = at
            ? !at.path.includes(SEPARATOR) && rootListCache.has(at.id)
              ? rootListCache.get(at.id)!
              : this.#governing(who, at.path)
            : null;
          const permission_id = at ? ask(at) : null;
          let ok =
            at !== null &&
            at !== undefined &&
            list !== null &&
            permission_id !== null &&
            this.#holds(who, list, user, permission_id) === true;
          if (ok && also !== undefined) {
            const extra = also(at!);
            ok = extra instanceof Promise ? await extra : extra;
          }
          answer = ok;
          if (!ok) hiddenAsked++;
          may.set(id, answer);
        }
        if (!answer) {
          holds = false;
          break;
        }
      }
      may.set(place.id, holds);
      return holds;
    };

    const compareNameTier = (a: Place & { updated_at: string }, b: Place & { updated_at: string }) => compareNameHits(a, b, own);
    const compareTextTier = (a: Place & { updated_at: string }, b: Place & { updated_at: string }) => compareTextHits(a, b, own);

    const accented = hasAccents(said);
    const qComp = accented ? fold(said) : strippedQ;
    const qCompLen = [...qComp].length;
    const qNameKey = isSeparatorOnly(qComp) ? qComp : normalizeNameSep(qComp);
    const qNameKeyLen = [...qNameKey].length;
    const nwPlan = within !== "text" ? nameWordsPlan(qComp, SEARCH_WORDS_MAX) : null;
    const nearEligible =
      within !== "text" &&
      qCompLen >= NEAR_QUERY_MIN &&
      qCompLen <= NEAR_QUERY_MAX &&
      ![...qComp].some(ch => WORD_BREAKS.has(ch));
    const multiNear = !nearEligible && within !== "text" ? multiWordNearPlan(strippedQ) : null;
    const formPlan = within !== "names" && qWords.length > 0 ? englishFormQueryPlan(said, qWords) : null;
    const uniqQWords = [...new Set(qWords)];
    const partialMode = filters?.partial ?? "auto";
    const needPartial = partialMode !== "never" && /\s/.test(said) ? partialNeedOf(uniqQWords.length) : null;
    const lastQIsPrefix = qWords.length > 0 && [...qWords[qWords.length - 1]!].length >= 3;

    type Hit = { place: Place & { updated_at: string }; found: FoundHow; tier?: NameTier; matched?: MatchRange[] };
    const found: Hit[] = [];
    const taken = new Set<Id>();

    let readableTops: Place[] | null = null;
    if (boundPlaces !== null) {
      readableTops = boundPlaces;
    } else if (scopeRange === null || scopeRange.mode === "outside") {
      readableTops = [];
      let rCursor = "";
      let rKey: string | null = "";
      let rootsChecked = 0;
      let rootsOverflow = false;
      for (;;) {
        const batch: OrderedPlace[] =
          rKey === null
            ? this.#lookByOrderFrom.all(ROOTS, rCursor, sortKey(rCursor), PAGE_LIMIT)
            : this.#lookByOrder.all(ROOTS, rKey, rCursor, PAGE_LIMIT);
        const checkable: Place[] = [];
        for (const raw of batch) {
          const { sort_key: rowKey, ...rp } = raw;
          rCursor = rp.name;
          rKey = rowKey;
          if (secretIdSet.has(rp.id)) continue;
          rootsChecked++;
          if (rootsChecked > LIST_LOOK_AT_MOST) {
            rootsOverflow = true;
            break;
          }
          checkable.push(rp);
        }
        if (checkable.length > 0) {
          const batchIds = checkable.map(p => p.id);
          const ownLists = new Map(this.#listsFor.all(who.lists, JSON.stringify(batchIds)).map(f => [f.name, f.id]));
          for (const id of batchIds) rootListCache.set(id, ownLists.get(id) ?? null);
          for (const rp of checkable) {
            if (await visible(rp)) readableTops.push(rp);
          }
        }
        if (rootsOverflow || batch.length < PAGE_LIMIT) break;
      }
      if (rootsOverflow) {
        readableTops = null;
      } else {
        if (own !== undefined) {
          const ownPlace = this.#place.get(own);
          if (
            ownPlace &&
            !secretIdSet.has(ownPlace.id) &&
            !readableTops.some(rt => ownPlace.id === rt.id || ownPlace.path.startsWith(`${rt.path}${SEPARATOR}`)) &&
            (await visible(ownPlace))
          ) {
            readableTops.push(ownPlace);
          }
        }
        if (readableTops.length === 0) return { atoms: [], more: false };
      }
    }
    // Reset closed-root count before Fast Path A and the places/index split (SR11).
    hiddenAsked = 0;

    type CountRow = { n: number };
    type PlaceSeenRow = Place & { updated_at: string };
    type CutRow = { cur: string | number; ckey?: string };
    type MatchRow = PlaceSeenRow & CutRow;
    type TextRowMap = { id: string; row: number };
    type TextRowHit = { row: number };
    type SqlParams = Record<string, string | number>;
    type QueryHandle<R> = {
      get: (params: SqlParams) => R | null;
      getCount: (params: SqlParams) => number;
      all: (params: SqlParams) => R[];
    };
    const prepare = <R>(sql: string): QueryHandle<R> => {
      const stmt = this.#db.query(sql) as unknown as {
        get: (params: SqlParams) => R | null;
        all: (params: SqlParams) => R[];
      };
      return {
        get: (params: SqlParams) => {
          const row = stmt.get(params);
          recordSearchWork(row === null ? 0 : 1);
          return row;
        },
        getCount: (params: SqlParams) => {
          const row = stmt.get(params) as unknown as CountRow | null;
          const n = row?.n ?? 0;
          recordSearchWork(n);
          return n;
        },
        all: (params: SqlParams) => {
          const rows = stmt.all(params);
          recordSearchWork(rows.length);
          return rows;
        },
      };
    };

    const hasFilters = filterType !== undefined || filterUpdatedSince !== undefined;
    const matchesFilters = (row: PlaceSeenRow): boolean =>
      (filterType === undefined || row.type === filterType) &&
      (filterUpdatedSince === undefined || row.updated_at >= filterUpdatedSince);
    const filteredOutMost = searchBounds.filteredOutMost;
    let filteredOut = 0;

    // SR16: caller-safe local text ranking budget (shared across both parts of `first_in`).
    const rankBudget: FindRankBudget = filters?.rankBudget ?? {
      docsLeft: searchBounds.rankDocsMost,
      bytesLeft: searchBounds.rankBytesMost,
    };
    const loadedRows = new Map<Id, Row>();
    const pathsCache = new Map<string, SearchPath[]>();
    const searchPathsCached = (typeName: string): SearchPath[] => {
      let cached = pathsCache.get(typeName);
      if (cached === undefined) {
        cached = this.#searchPathsOf(typeName);
        pathsCache.set(typeName, cached);
      }
      return cached;
    };
    const rankTextRows = (
      rows: (Place & { updated_at: string })[],
      activeFormPlan?: EnglishFormPlan | null,
      activeBudget: FindRankBudget = rankBudget,
    ): RankedTextBatch<Place & { updated_at: string }> => {
      if (rows.length === 0 || activeBudget.docsLeft <= 0 || activeBudget.bytesLeft <= 0) {
        return { scored: [], unscored: rows };
      }
      const candCount = Math.min(rows.length, activeBudget.docsLeft);
      const cand = rows.slice(0, candCount);
      const byteRows = prepare<{ id: Id; bytes: number }>(STATEMENTS.docBytesByIds).all({
        $ids: JSON.stringify(cand.map(r => r.id)),
      });
      const bytesById = new Map<Id, number>();
      for (const br of byteRows) bytesById.set(br.id, br.bytes);

      const isForm = Boolean(activeFormPlan);
      const scored: Array<{ row: Place & { updated_at: string } } & RankedTextPlace> = [];
      let consumed = 0;
      for (const row of cand) {
        const bytes = bytesById.get(row.id);
        if (bytes === undefined) {
          consumed += 1;
          continue;
        }
        if (activeBudget.docsLeft <= 0 || bytes > activeBudget.bytesLeft) break;
        consumed += 1;
        const rawRow = this.#get.get(row.id);
        if (!rawRow) continue;
        loadedRows.set(row.id, rawRow);
        activeBudget.docsLeft -= 1;
        activeBudget.bytesLeft -= bytes;
        const parsed = JSON.parse(rawRow.doc) as JsonObject;
        const { band, nameHits, tfScore } = scoreTextMatch(
          parsed,
          row.name,
          searchPathsCached(row.type),
          qWords,
          row.type === "atom.file.markdown",
          activeFormPlan,
          scoreRawQWords,
        );
        scored.push({
          row,
          band,
          isForm,
          nameHits,
          tfScore,
          id: row.id,
          path: row.path,
          name: row.name,
          updated_at: row.updated_at,
        });
      }
      if (scored.length === 0) return { scored: [], unscored: rows };
      return { scored, unscored: rows.slice(consumed) };
    };
    // SR17: word-form matches may spend at most half of the remaining ranking budget (docs and bytes, rounded down).
    const rankFormRows = (rows: (Place & { updated_at: string })[]): RankedTextBatch<Place & { updated_at: string }> => {
      const startDocs = Math.floor(rankBudget.docsLeft / 2);
      const startBytes = Math.floor(rankBudget.bytesLeft / 2);
      const formBudget: FindRankBudget = { docsLeft: startDocs, bytesLeft: startBytes };
      const batch = rankTextRows(rows, formPlan, formBudget);
      rankBudget.docsLeft -= startDocs - formBudget.docsLeft;
      rankBudget.bytesLeft -= startBytes - formBudget.bytesLeft;
      return batch;
    };

    // SR6, SR16: shared partial fallback ranker used on the places road when 0 full hits were found (`N >= 3`).
    type PartialCandidate = {
      row: PlaceSeenRow;
      own: boolean;
      nameMask: number;
      textMask: number;
      knownWords: number;
      nameHits: number;
      hitViaText: boolean;
    };
    const comparePartialCandidate = (a: PartialCandidate, b: PartialCandidate) =>
      b.knownWords - a.knownWords ||
      (a.own ? 0 : 1) - (b.own ? 0 : 1) ||
      b.nameHits - a.nameHits ||
      (b.hitViaText ? 1 : 0) - (a.hitViaText ? 1 : 0) ||
      (a.row.updated_at < b.row.updated_at ? 1 : a.row.updated_at > b.row.updated_at ? -1 : 0) ||
      (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0);

    const finalizePartial = (
      candMap: Map<Id, PartialCandidate>,
      partialMore: boolean,
    ): Found => {
      if (candMap.size === 0 || needPartial === null) {
        return { atoms: [], more: partialMore };
      }
      const list = [...candMap.values()].sort(comparePartialCandidate);
      if (within === "names") {
        const kept = list.filter(c => c.nameHits >= needPartial);
        if (kept.length === 0) return { atoms: [], more: partialMore };
        kept.sort(
          (a, b) => b.nameHits - a.nameHits || compareNameHits(a.row, b.row, own),
        );
        const picked = kept.slice(0, most);
        const atoms: FoundAtom[] = picked.map(c => ({
          ...toAtom(loadedRows.get(c.row.id) ?? this.#get.get(c.row.id)!),
          found: "name",
          matched: matchPartialNameIn(c.row.name, qWords),
        }));
        return { atoms, more: kept.length > most || partialMore, partial: true };
      }

      const candRows = list.slice(0, Math.max(0, rankBudget.docsLeft)).map(c => c.row);
      const bytesById = new Map<Id, number>();
      if (candRows.length > 0 && rankBudget.docsLeft > 0 && rankBudget.bytesLeft > 0) {
        const byteRows = prepare<{ id: Id; bytes: number }>(STATEMENTS.docBytesByIds).all({
          $ids: JSON.stringify(candRows.map(r => r.id)),
        });
        for (const br of byteRows) bytesById.set(br.id, br.bytes);
      }

      const ranked: Array<{ row: PlaceSeenRow; found: "name" | "text" } & PartialRankedPlace> = [];
      const toReadIds: Id[] = [];
      let readStopped = false;
      let budgetExceeded = list.length > candRows.length || (candRows.length > 0 && rankBudget.bytesLeft <= 0);
      for (const c of list) {
        if (readStopped) break;
        const bytes = bytesById.get(c.row.id);
        if (bytes !== undefined && rankBudget.docsLeft > 0 && bytes <= rankBudget.bytesLeft) {
          toReadIds.push(c.row.id);
          rankBudget.docsLeft -= 1;
          rankBudget.bytesLeft -= bytes;
        } else {
          readStopped = true;
          budgetExceeded = true;
        }
      }
      const toReadSet = new Set(toReadIds);
      const missingLoad = toReadIds.filter(id => !loadedRows.has(id));
      if (missingLoad.length > 0) {
        const wholeRows = prepare<Row>(STATEMENTS.atomsByIds).all({ $ids: JSON.stringify(missingLoad) });
        for (const wr of wholeRows) loadedRows.set(wr.id, wr);
      }
      for (const c of list) {
        if (toReadSet.has(c.row.id)) {
          const rawRow = loadedRows.get(c.row.id);
          if (rawRow) {
            const parsed = JSON.parse(rawRow.doc) as JsonObject;
            const sc = scorePartialMatch(
              parsed,
              c.row.name,
              searchPathsCached(c.row.type),
              qWords,
              c.row.type === "atom.file.markdown",
              { includeName: within !== "text", includeText: true, formPlan },
            );
            if (sc.matchedWords >= needPartial) {
              ranked.push({
                row: c.row,
                found: sc.bodyMatchedWords > 0 ? "text" : "name",
                matchedWords: sc.matchedWords,
                band: sc.band,
                isForm: sc.isForm,
                nameHits: sc.nameHits,
                tfScore: sc.tfScore,
                id: c.row.id,
                path: c.row.path,
                name: c.row.name,
                updated_at: c.row.updated_at,
              });
            }
            continue;
          }
        }
        if (within !== "text" && c.nameHits >= needPartial) {
          ranked.push({
            row: c.row,
            found: "name",
            matchedWords: c.nameHits,
            band: 5,
            isForm: false,
            nameHits: c.nameHits,
            tfScore: 0,
            id: c.row.id,
            path: c.row.path,
            name: c.row.name,
            updated_at: c.row.updated_at,
          });
        }
      }
      if (ranked.length === 0) return { atoms: [], more: partialMore || budgetExceeded };
      ranked.sort((a, b) => comparePartialTextHits(a, b, own));
      const picked = ranked.slice(0, most);
      const atoms: FoundAtom[] = picked.map(r => ({
        ...toAtom(loadedRows.get(r.row.id) ?? this.#get.get(r.row.id)!),
        found: r.found,
        matched: r.found === "name" ? matchPartialNameIn(r.row.name, qWords) : [],
      }));
      return { atoms, more: ranked.length > most || partialMore || budgetExceeded, partial: true };
    };

    const scoreCandidates = async (candidates: (Place & { updated_at: string })[]): Promise<Found> => {
      const byId = new Map<Id, Place & { updated_at: string }>();
      const idxById = new Map<Id, number>();
      for (let i = 0; i < candidates.length; i++) {
        const row = candidates[i]!;
        byId.set(row.id, row);
        idxById.set(row.id, i);
      }
      const sepOnly = isSeparatorOnly(qComp);
      const normTarget = sepOnly ? qComp : normalizeNameSep(qComp);
      const normTargetLen = sepOnly ? qCompLen : [...normTarget].length;
      const strippedByIdx = new Array<string | undefined>(candidates.length);
      let cachedPlaceText: { rowToId: Map<number, string>; rowNums: number[]; rowNumsJson: string; textIdSet: Set<string> } | null | undefined;
      const loadPlaceText = (ids: readonly string[]) => {
        if (cachedPlaceText !== undefined) return cachedPlaceText;
        if (ids.length === 0) {
          cachedPlaceText = null;
          return null;
        }
        const placeRows = prepare<TextRowMap>(STATEMENTS.atomTextRowsByIds).all({ $ids: JSON.stringify(ids) });
        if (placeRows.length === 0) {
          cachedPlaceText = null;
          return null;
        }
        const rowToId = new Map<number, string>();
        const rowNums: number[] = [];
        const textIdSet = new Set<string>();
        for (const pr of placeRows) {
          rowToId.set(pr.row, pr.id);
          rowNums.push(pr.row);
          textIdSet.add(pr.id);
        }
        cachedPlaceText = { rowToId, rowNums, rowNumsJson: JSON.stringify(rowNums), textIdSet };
        return cachedPlaceText;
      };

      if (partialMode !== "only" && within !== "text") {
        const buckets: Record<NameTier, (Place & { updated_at: string })[]> = {
          equal: [],
          begins: [],
          word: [],
          holds: [],
          words: [],
        };
        for (let i = 0; i < candidates.length; i++) {
          const row = candidates[i]!;
          let rawKey: string;
          if (!accented) {
            const s = strip(row.name);
            strippedByIdx[i] = s;
            rawKey = s;
          } else {
            rawKey = fold(row.name);
          }
          const tier = classifyNameKey(rawKey, sepOnly, normTarget, normTargetLen);
          if (tier !== null) buckets[tier].push(row);
          else if (nwPlan !== null && nameWordsMatchKey(rawKey, nwPlan)) buckets.words.push(row);
        }
        for (const tier of NAME_TIERS) {
          const bucket = buckets[tier];
          if (bucket.length === 0) continue;
          bucket.sort(compareNameTier);
          for (const row of bucket) {
            if (taken.has(row.id)) continue;
            if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
            taken.add(row.id);
            if (await visible(row)) {
              if (matchesFilters(row)) {
                found.push({ place: row, found: "name", tier });
                if (found.length > most) break;
              } else if (hasFilters && ++filteredOut >= filteredOutMost) {
                break;
              }
            }
          }
          if (found.length > most || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
        }
      }

      if (partialMode !== "only" && within !== "names" && qWords.length > 0 && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost) {
        const textIds = candidates.filter(r => !taken.has(r.id)).map(r => r.id);
        if (textIds.length > 0) {
          // SR13: always read the asker's text rows first before matching words in FTS5.
          const placeText = loadPlaceText(candidates.map(r => r.id));
          if (placeText !== null) {
            const { rowToId, rowNums, rowNumsJson } = placeText;
            const read = prepare<TextRowHit>(STATEMENTS.findTextByRows).all({
              $rows: rowNumsJson,
              $q: ftsQueryOfWords(qWords),
              $n: rowNums.length,
            });
            const these: (Place & { updated_at: string })[] = [];
            for (const { row: rowNum } of read) {
              const id = rowToId.get(rowNum);
              if (id === undefined || taken.has(id)) continue;
              const row = byId.get(id);
              if (row) these.push(row);
            }
            const exactIds = new Set(these.map(r => r.id));
            these.sort(compareTextTier);
            const needText = most + 1 - found.length;
            const textCollectCap = found.length >= most ? needText : Math.max(needText, rankBudget.docsLeft);
            const textVisible: (Place & { updated_at: string })[] = [];
            for (const row of these) {
              taken.add(row.id);
              if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
              if (await visible(row)) {
                if (matchesFilters(row)) textVisible.push(row);
                else if (hasFilters && ++filteredOut >= filteredOutMost) break;
              }
              if (textVisible.length >= textCollectCap) break;
            }
            const runNearPlaces = async (): Promise<void> => {
              if (!((nearEligible || multiNear !== null) && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost)) return;
              const qNearChars = nearEligible ? [...strippedQ] : [];
              if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
              const nearList: (Place & { updated_at: string })[] = [];
              for (let i = 0; i < candidates.length; i++) {
                const row = candidates[i]!;
                if (taken.has(row.id)) continue;
                if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
                const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
                const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
                if (!ok) continue;
                taken.add(row.id);
                nearList.push(row);
              }
              nearList.sort(compareNameTier);
              for (const place of nearList) {
                if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
                if (await visible(place)) {
                  if (matchesFilters(place)) found.push({ place, found: "near" });
                  else if (hasFilters && ++filteredOut >= filteredOutMost) break;
                }
                if (found.length > most) break;
              }
            };
            const collectFormsPlaces = async (): Promise<(Place & { updated_at: string })[]> => {
              if (!(formPlan !== null && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost)) {
                return [];
              }
              const remRowNums = rowNums.filter(rn => {
                const id = rowToId.get(rn)!;
                return !taken.has(id) && !exactIds.has(id);
              });
              if (remRowNums.length === 0) return [];
              const formRead = prepare<TextRowHit>(STATEMENTS.findTextByRows).all({
                $rows: JSON.stringify(remRowNums),
                $q: ftsFormsQueryOf(formPlan),
                $n: remRowNums.length,
              });
              const formHits: (Place & { updated_at: string })[] = [];
              for (const { row: rowNum } of formRead) {
                const id = rowToId.get(rowNum);
                if (id === undefined || taken.has(id) || exactIds.has(id)) continue;
                const row = byId.get(id);
                if (row) formHits.push(row);
              }
              formHits.sort(compareTextTier);
              const needForms = most + 1 - found.length;
              const formCollectCap = found.length >= most ? needForms : Math.max(needForms, Math.floor(rankBudget.docsLeft / 2));
              const formVisible: (Place & { updated_at: string })[] = [];
              for (const row of formHits) {
                taken.add(row.id);
                if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
                if (await visible(row)) {
                  if (matchesFilters(row)) formVisible.push(row);
                  else if (hasFilters && ++filteredOut >= filteredOutMost) break;
                }
                if (formVisible.length >= formCollectCap) break;
              }
              return formVisible;
            };
            // SR6 (SR2, SR16, SR17): when a further visible exact text matched, order exact and word-form
            // hits together by band (exact before form in the same band), then near names; otherwise near names before word forms.
            if (textVisible.length === 0) {
              await runNearPlaces();
              const formVisible = await collectFormsPlaces();
              if (formVisible.length > 0) {
                const orderedForms =
                  found.length >= most
                    ? formVisible
                    : mergeRankedTextBatches({ scored: [], unscored: [] }, rankFormRows(formVisible), own);
                for (const row of orderedForms) {
                  found.push({ place: row, found: "text", matched: [] });
                }
              }
            } else if (found.length >= most) {
              for (const row of textVisible) {
                found.push({ place: row, found: "text", matched: [] });
              }
            } else {
              const exactBatch = rankTextRows(textVisible);
              const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
              const formVisible = skipForms ? [] : await collectFormsPlaces();
              const formsBatch: RankedTextBatch<Place & { updated_at: string }> =
                formVisible.length > 0 ? rankFormRows(formVisible) : { scored: [], unscored: [] };
              for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
                found.push({ place: row, found: "text", matched: [] });
              }
              await runNearPlaces();
            }
          }
        }
      }

      if (partialMode !== "only" && (nearEligible || multiNear !== null) && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost) {
        const qNearChars = nearEligible ? [...strippedQ] : [];
        if (multiNear !== null || (qNearChars.length >= NEAR_QUERY_MIN && qNearChars.length <= NEAR_QUERY_MAX)) {
          const these: (Place & { updated_at: string })[] = [];
          for (let i = 0; i < candidates.length; i++) {
            const row = candidates[i]!;
            if (taken.has(row.id)) continue;
            if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
            const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
            const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
            if (!ok) continue;
            taken.add(row.id);
            these.push(row);
          }
          these.sort(compareNameTier);
          for (const place of these) {
            if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
            if (await visible(place)) {
              if (matchesFilters(place)) found.push({ place, found: "near" });
              else if (hasFilters && ++filteredOut >= filteredOutMost) break;
            }
            if (found.length > most) break;
          }
        }
      }

      // SR6, SR7, SC7: zero-hit partial fallback (`N >= 3`, `need = max(2, ceil(N / 2))`) on the places road only, inside the remaining shared budget.
      if (partialMode !== "never" && found.length === 0 && needPartial !== null && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost) {
        const n = candidates.length;
        const matcher = compilePartialNameMatcher(qWords);
        const nameMasks = new Uint8Array(n);
        const textMasks = new Uint8Array(n);
        const hitText = new Uint8Array(n);

        if (within !== "text") {
          for (let i = 0; i < n; i++) {
            nameMasks[i] = matcher.nameMaskOf(candidates[i]!.name);
          }
        }
        if (within !== "names" && n > 0) {
          const placeText = loadPlaceText(candidates.map(r => r.id));
          if (placeText !== null) {
            const { rowToId, rowNumsJson } = placeText;
            const rowToIdx = new Map<number, number>();
            for (const [rn, id] of rowToId) {
              const idx = idxById.get(id);
              if (idx !== undefined) rowToIdx.set(rn, idx);
            }
            const stmt = prepare<TextRowHit>(STATEMENTS.findTextByRowsUnordered);
            for (let s = 0; s < matcher.uniqueSlots.length; s++) {
              const k = matcher.uniqueSlots[s]!;
              const bit = 1 << s;
              const isLast = k === qWords.length - 1 && lastQIsPrefix;
              const slot = formPlan?.slots[k] ?? null;
              const read = stmt.all({
                $rows: rowNumsJson,
                $q: ftsSlotQueryOf(qWords[k]!, isLast, slot),
              });
              for (const { row: rowNum } of read) {
                const idx = rowToIdx.get(rowNum);
                if (idx === undefined) continue;
                hitText[idx] = 1;
                textMasks[idx] = textMasks[idx]! | bit;
              }
            }
          }
        }

        const buckets: number[][] = Array.from({ length: 9 }, () => []);
        const checkOwn = own !== undefined;
        const nameHitsArr = within !== "text" ? new Uint8Array(n) : null;
        const ownFlags = checkOwn ? new Uint8Array(n) : null;
        let eligibleCount = 0;
        for (let i = 0; i < n; i++) {
          const nm = nameMasks[i]!;
          const tm = textMasks[i]!;
          const kw = popcount8(nm | tm);
          if (kw < needPartial) continue;
          if (nameHitsArr !== null) nameHitsArr[i] = popcount8(nm);
          if (ownFlags !== null && isOwnPath(candidates[i]!.path, own)) ownFlags[i] = 1;
          buckets[kw]!.push(i);
          eligibleCount++;
        }
        if (eligibleCount > 0) {
          const visibleCands = new Map<Id, PartialCandidate>();
          const cmpIdx = (a: number, b: number) => {
            if (ownFlags !== null && ownFlags[a] !== ownFlags[b]) return ownFlags[b]! - ownFlags[a]!;
            if (nameHitsArr !== null && nameHitsArr[b] !== nameHitsArr[a]) return nameHitsArr[b]! - nameHitsArr[a]!;
            const hta = hitText[a]!;
            const htb = hitText[b]!;
            if (htb !== hta) return htb - hta;
            const ra = candidates[a]!;
            const rb = candidates[b]!;
            if (ra.updated_at !== rb.updated_at) return ra.updated_at < rb.updated_at ? 1 : -1;
            return ra.id < rb.id ? -1 : ra.id > rb.id ? 1 : 0;
          };
          outer: for (let kw = 8; kw >= needPartial; kw--) {
            const bucket = buckets[kw]!;
            if (bucket.length === 0) continue;
            if (bucket.length > 1) bucket.sort(cmpIdx);
            for (const idx of bucket) {
              if (hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost || visibleCands.size >= FIND_READS) break outer;
              const row = candidates[idx]!;
              if (taken.has(row.id)) continue;
              taken.add(row.id);
              if (await visible(row)) {
                if (matchesFilters(row)) {
                  const nm = nameMasks[idx]!;
                  visibleCands.set(row.id, {
                    row,
                    own: ownFlags !== null && ownFlags[idx] === 1,
                    nameMask: nm,
                    textMask: textMasks[idx]!,
                    knownWords: kw,
                    nameHits: nameHitsArr !== null ? nameHitsArr[idx]! : 0,
                    hitViaText: hitText[idx] === 1,
                  });
                } else if (hasFilters && ++filteredOut >= filteredOutMost) {
                  break outer;
                }
              }
            }
          }
          const moreStop = hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost || visibleCands.size >= FIND_READS;
          return finalizePartial(visibleCands, moreStop);
        }
      }

      const qNearChars = nearEligible ? [...strippedQ] : [];
      const atoms: FoundAtom[] = found.slice(0, most).map(hit => ({
        ...toAtom(loadedRows.get(hit.place.id) ?? this.#get.get(hit.place.id)!),
        found: hit.found,
        matched:
          hit.found === "name"
            ? hit.tier === "words"
              ? matchNameWordsInName(hit.place.name, nwPlan!, accented)
              : matchInName(hit.place.name, qComp, !accented, hit.tier!)
            : hit.found === "near"
              ? multiNear !== null
                ? matchNearMultiWordInName(hit.place.name, multiNear)
                : matchNearInName(hit.place.name, qNearChars)
              : (hit.matched ?? []),
      }));
      return { atoms, more: found.length > most || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost };
    };

    // SR11, SR12, SR14: road is chosen by the size of the asker's places (excluding secret folders) and
    // by whether the store has more than 2,000 roots: at most PLACES_MOST reads the places directly;
    // over that reads the indexes within a per-user, per-`in`, per-words budget near 90 % of MATCHES_MOST (or ROOTS_MATCHES_MOST).
    const everywhere = boundPlaces === null && scopeRange?.mode !== "under" && readableTops === null;
    const rawSpans: [string, string][] =
      scopeRange !== null && scopeRange.mode === "under"
        ? [[scopeRange.lower, scopeRange.upper]]
        : exactPlaces
          ? (readableTops ?? []).map(t => [t.path, t.path + "\u0001"] as [string, string])
          : (readableTops ?? []).flatMap(t => {
              const sub = below(t.path);
              return [
                [t.path, t.path + "\u0001"],
                [sub.lower, sub.upper],
              ] as [string, string][];
            });
    const cuts =
      boundPlaces !== null && scopeRange?.mode === "outside"
        ? [...secretCuts, [scopeRange.lower, scopeRange.upper] as [string, string]]
        : secretCuts;
    const spans = everywhere ? [] : subtractPathSpans(rawSpans, cuts);
    if (!everywhere && spans.length === 0) return { atoms: [], more: false };

    const ownTop =
      scopeRange !== null && scopeRange.mode === "under"
        ? undefined
        : (readableTops ?? []).find(t => t.path.includes(SEPARATOR));
    const ownRange = ownTop !== undefined ? below(ownTop.path) : null;
    const at: Record<string, string> = {
      $spans: JSON.stringify(spans),
      $roots: JSON.stringify((readableTops ?? []).filter(t => !t.path.includes(SEPARATOR)).map(t => t.path)),
      $ownExact: ownTop?.path ?? "",
      $lo: ownRange !== null ? ownRange.lower : scopeRange?.mode === "under" ? scopeRange.lower : "",
      $hi: ownRange !== null ? ownRange.upper : scopeRange?.mode === "under" ? scopeRange.upper : "",
      $outLo: scopeRange?.mode === "outside" ? scopeRange.lower : "",
      $outHi: scopeRange?.mode === "outside" ? scopeRange.upper : "",
    };

    const placesCap = searchBounds.placesMost;
    const size = everywhere
      ? Infinity
      : prepare<CountRow>(sqliteSearchSql.countPlaces()).getCount({ $spans: at.$spans!, $n: placesCap + 1 });
    if (!everywhere && size === 0) return { atoms: [], more: false };

    // SR12, SR15: `type` and `updated_since` run after `visible()` on every road so closed atoms
    // count toward `LIST_LOOK_AT_MOST` before filtering and filters leak no hidden metadata.
    if (!everywhere && size <= placesCap) {
      const all = prepare<PlaceSeenRow>(sqliteSearchSql.scanPlaces()).all({
        $spans: at.$spans!,
        $outLo: at.$outLo!,
        $outHi: at.$outHi!,
      });
      return await scoreCandidates(all.filter(x => !ID_NAMED_TYPES.has(x.type)));
    }

    // Fast Path A: only reached when everywhere or size > PLACES_MOST (e.g. a large folder that
    // hides most atoms behind closed subfolders, leaving <= FIND_READS visible descendants).
    const ownAt = own === undefined || secretIdSet.has(own) ? null : this.#place.get(own);
    if (scopeRange !== null && scopeRange.mode === "under") {
      const underId = (place as { under: Id }).under;
      const includeOwn =
        boundPlaces === null &&
        ownAt !== null &&
        ownAt !== undefined &&
        ownAt.path >= scopeRange.lower &&
        ownAt.path < scopeRange.upper &&
        (await visible(ownAt));
      const scanLimit = includeOwn ? FIND_READS + 2 : FIND_READS + 1;
      const scan = this.#scanPlacesAsSync(user, includeOwn ? [ownAt.id, underId] : underId, {
        permission,
        limit: scanLimit,
        maxVisited: 4 * scanLimit,
        order: "path",
        ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
      });
      const belowUnder = scan.places.filter(raw => raw.id !== underId && !ID_NAMED_TYPES.has(raw.type));
      if (!scan.truncated && belowUnder.length <= FIND_READS) {
        const candidates: (Place & { updated_at: string })[] = [];
        const added = new Set<Id>();
        for (const raw of belowUnder) {
          if (added.has(raw.id)) continue;
          added.add(raw.id);
          const row = this.#seen.get(raw.id);
          if (row) candidates.push(row);
        }
        return await scoreCandidates(candidates);
      }
    } else if (!exactPlaces && readableTops !== null && readableTops.length <= 64) {
      const scanTops =
        boundPlaces !== null
          ? scopeRange?.mode === "outside"
            ? readableTops.filter(t => matchesPlace(t.path))
            : readableTops
          : ownAt &&
              matchesPlace(ownAt.path) &&
              !readableTops.some(t => t.id === ownAt.id) &&
              (await visible(ownAt))
            ? [ownAt, ...readableTops]
            : readableTops;
      // Do NOT exclude `outside` itself from scanPlacesAs: `{ outside: target }` keeps `target`
      // and drops only strict descendants (enforced by `matchesPlace` below).
      const scan = this.#scanPlacesAsSync(
        user,
        scanTops.map(p => p.id),
        {
          permission,
          limit: FIND_READS + 1,
          maxVisited: 4 * (FIND_READS + 1),
          order: "path",
          ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
        },
      );
      if (!scan.truncated && scan.places.length <= FIND_READS) {
        const candidates: (Place & { updated_at: string })[] = [];
        const added = new Set<Id>();
        for (const raw of [...scanTops, ...scan.places]) {
          if (added.has(raw.id) || ID_NAMED_TYPES.has(raw.type) || !matchesPlace(raw.path)) continue;
          added.add(raw.id);
          const row = this.#seen.get(raw.id);
          if (row && (await visible(row))) candidates.push(row);
        }
        return await scoreCandidates(candidates);
      }
    }

    // Partial-only pass never runs on the index road (SR6: places road only).
    if (partialMode === "only") return { atoms: [], more: false };

    let work = everywhere
      ? drawSearchBudget(ROOTS_MATCHES_MOST, searchBounds.rootsMatchesMost, user, within, qWords)
      : drawSearchBudget(MATCHES_MOST, searchBounds.matchesMost, user, within, qWords);
    let visibleLeft = FIND_READS;
    let visibleStopped = false;
    let workCapHit = false;
    let subCapHit = false;
    const PAGE_OF = FIND_READS + 1;

    const run = async (
      src: SqliteSearchSource,
      take: (row: PlaceSeenRow) => Promise<boolean>,
      opts?: { match?: (row: PlaceSeenRow) => boolean; subBudget?: { left: number; hit: boolean } },
    ): Promise<void> => {
      if (work <= 0) {
        workCapHit = true;
        return;
      }
      const sub = opts?.subBudget;
      if (sub !== undefined && sub.left <= 0) {
        sub.hit = true;
        subCapHit = true;
        return;
      }
      const cap = sub !== undefined ? Math.min(work, sub.left) : work;
      const args: SqlParams = { ...src.bind, ...src.start };
      const many = prepare<CountRow>(sqliteSearchSql.tierCount(src)).getCount({ ...args, $n: cap + 1 });
      let cut: CutRow | null = null;
      if (many > cap) {
        cut = prepare<CutRow>(sqliteSearchSql.tierCut(src)).get({ ...args, $n: cap });
      }
      const spent = Math.min(many, cap);
      work -= spent;
      if (sub !== undefined) sub.left -= spent;
      const bySpans = boundPlaces !== null;
      const st = prepare<MatchRow>(sqliteSearchSql.tierPage(src, everywhere, cut !== null, bySpans));
      let cur: SqlParams = src.start;
      for (;;) {
        const all: SqlParams = { ...src.bind, ...cur, $outLo: at.$outLo!, $outHi: at.$outHi!, $n: PAGE_OF };
        if (!everywhere) {
          if (bySpans) {
            all.$spans = at.$spans!;
          } else {
            all.$roots = at.$roots!;
            all.$ownExact = at.$ownExact!;
            all.$lo = at.$lo!;
            all.$hi = at.$hi!;
          }
        }
        if (cut !== null) {
          if (cut.ckey !== undefined) all.$cutKey = cut.ckey;
          all.$cut = cut.cur;
        }
        const rows = st.all(all);
        for (const row of rows) {
          if (taken.has(row.id)) continue;
          if (ID_NAMED_TYPES.has(row.type)) {
            taken.add(row.id);
            continue;
          }
          if (opts?.match !== undefined && !opts.match(row)) continue;
          taken.add(row.id);
          if (!(await take(row))) {
            if (visibleStopped) return;
            if (hiddenAsked >= LIST_LOOK_AT_MOST) {
              workCapHit = true;
              return;
            }
            continue;
          }
          if (--visibleLeft <= 0) {
            visibleStopped = true;
            return;
          }
        }
        if (rows.length < PAGE_OF) break;
        const last = rows[rows.length - 1]!;
        cur = last.ckey !== undefined ? { $key: last.ckey, $cur: last.cur } : { $cur: last.cur };
      }
      if (cut !== null) {
        if (sub !== undefined && work > 0) {
          sub.hit = true;
          subCapHit = true;
        } else {
          workCapHit = true;
        }
      }
    };

    const takeFiltered = async (row: PlaceSeenRow, these: PlaceSeenRow[]): Promise<boolean> => {
      if (!(await visible(row))) return false;
      if (!matchesFilters(row)) {
        if (hasFilters && ++filteredOut >= filteredOutMost) visibleStopped = true;
        return false;
      }
      return these.push(row) > 0;
    };
    const runNameTier = async (kind: NameTier, src: SqliteSearchSource): Promise<void> => {
      const these: PlaceSeenRow[] = [];
      await run(src, row => takeFiltered(row, these));
      these.sort(compareNameTier);
      for (const row of these) found.push({ place: row, found: "name", tier: kind });
    };
    const going = () => found.length <= most && !visibleStopped && !workCapHit;

    // 1. SC9 + SR1 + SR3: name tiers (unless `in === "text"`).
    if (within !== "text") {
      const w = accented ? 0 : 2;
      await runNameTier("equal", sqliteSearchSql.nameKey(w, qNameKey, true));
      if (going()) await runNameTier("begins", sqliteSearchSql.nameKey(w, qNameKey, false));
      if (going()) await runNameTier("word", sqliteSearchSql.nameKey(w + 1, qNameKey, false, ""));
      if (qNameKeyLen >= 3 && going()) {
        await runNameTier("holds", sqliteSearchSql.holds(accented, qNameKey));
      }
      if (nwPlan !== null && going()) {
        const these: PlaceSeenRow[] = [];
        const wordsBudget = { left: Math.floor(work / 2), hit: false };
        if (wordsBudget.left <= 0) {
          subCapHit = true;
        } else {
          const probeWord = async (wordIdx: number): Promise<void> => {
            await run(
              sqliteSearchSql.nameKey(wordIdx, nwPlan.probe, false, ""),
              row => takeFiltered(row, these),
              {
                match: row => nameWordsMatch(row.name, nwPlan, accented),
                subBudget: wordsBudget,
              },
            );
          };
          await probeWord(w);
          if (going() && !wordsBudget.hit) await probeWord(w + 1);
          these.sort(compareNameTier);
          for (const row of these) found.push({ place: row, found: "name", tier: "words" });
        }
      }
    }

    // 2. SR7 + SR3 + SR16: text word index (unless `in === "names"`), ranked by local bands within SR16 budget.
    const exactThese: PlaceSeenRow[] = [];
    if (within !== "names" && qWords.length > 0 && going()) {
      await run(sqliteSearchSql.text(ftsQueryOfWords(qWords)), row => takeFiltered(row, exactThese));
      exactThese.sort(compareTextTier);
    }

    const collectFormsIndex = async (): Promise<PlaceSeenRow[]> => {
      // 2b. SR17 + SR3 + SR16: English word-form matches (excludes exact hits via FTS5 `NOT`).
      if (formPlan === null || !going()) return [];
      const these: PlaceSeenRow[] = [];
      await run(sqliteSearchSql.text(ftsFormsOnlyQueryOf(formPlan, ftsQueryOfWords(qWords))), row => takeFiltered(row, these));
      these.sort(compareTextTier);
      return these;
    };

    const runNearIndex = async (beforeForms: boolean): Promise<void> => {
      // 3. SR2 + SR3: near tier (one typo on a single word of 4..24 chars, or 1 edited word in a 2..8 word query).
      if (!((nearEligible || multiNear !== null) && going())) return;
      const qNearChars = nearEligible ? [...strippedQ] : [];
      if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
      const nearBudget = beforeForms ? { left: Math.floor(work / 2), hit: false } : undefined;
      if (nearBudget !== undefined && nearBudget.left <= 0) {
        subCapHit = true;
        return;
      }
      const delKeys = multiNear !== null ? multiNear.delKeys : delKeysOfWord(strippedQ);
      const these: PlaceSeenRow[] = [];
      for (const delKey of delKeys) {
        await run(
          sqliteSearchSql.near(delKey),
          row => takeFiltered(row, these),
          {
            match: row => (multiNear !== null ? nearMultiWordIn(strip(row.name), multiNear) : nearWordIn(strip(row.name), qNearChars)),
            ...(nearBudget !== undefined ? { subBudget: nearBudget } : {}),
          },
        );
        if (visibleStopped || workCapHit || (nearBudget?.hit ?? false)) break;
      }
      these.sort(compareNameTier);
      for (const place of these) found.push({ place, found: "near" });
    };

    // SR6 (SR2, SR16, SR17): when a further visible exact text matched, order exact and word-form
    // hits together by band (exact before form in the same band), then near names; otherwise near names before word forms.
    if (exactThese.length === 0) {
      await runNearIndex(within !== "names" && formPlan !== null);
      const formThese = await collectFormsIndex();
      if (formThese.length > 0) {
        const orderedForms =
          found.length >= most
            ? formThese
            : mergeRankedTextBatches({ scored: [], unscored: [] }, rankFormRows(formThese), own);
        for (const row of orderedForms) found.push({ place: row, found: "text", matched: [] });
      }
    } else if (found.length >= most) {
      for (const row of exactThese) found.push({ place: row, found: "text", matched: [] });
    } else {
      const exactBatch = rankTextRows(exactThese);
      const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
      const formThese = skipForms ? [] : await collectFormsIndex();
      const formsBatch: RankedTextBatch<PlaceSeenRow> =
        formThese.length > 0 ? rankFormRows(formThese) : { scored: [], unscored: [] };
      for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
        found.push({ place: row, found: "text", matched: [] });
      }
      await runNearIndex(false);
    }

    const qNearChars = nearEligible ? [...strippedQ] : [];
    const atoms: FoundAtom[] = found.slice(0, most).map(hit => ({
      ...toAtom(loadedRows.get(hit.place.id) ?? this.#get.get(hit.place.id)!),
      found: hit.found,
      matched:
        hit.found === "name"
          ? hit.tier === "words"
            ? matchNameWordsInName(hit.place.name, nwPlan!, accented)
            : matchInName(hit.place.name, qComp, !accented, hit.tier!)
          : hit.found === "near"
            ? multiNear !== null
              ? matchNearMultiWordInName(hit.place.name, multiNear)
              : matchNearInName(hit.place.name, qNearChars)
            : (hit.matched ?? []),
    }));
    return { atoms, more: found.length > most || visibleStopped || workCapHit || subCapHit };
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
    const savedTextLen = ws.textOps.length;
    const savedBodyLen = ws.bodyOps.length;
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
      ws.textOps.length = savedTextLen;
      ws.bodyOps.length = savedBodyLen;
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
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, textOps: [], bodyOps: [], sortingChecked: false };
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
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, textOps: [], bodyOps: [], sortingChecked: false };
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
      let savedTextLen = 0;
      let savedBodyLen = 0;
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
        savedTextLen = ws.textOps.length;
        savedBodyLen = ws.bodyOps.length;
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
          ws.textOps.length = savedTextLen;
          ws.bodyOps.length = savedBodyLen;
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
    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, textOps: [], bodyOps: [], sortingChecked: false };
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
      binIdsTaken: binId => this.#readOp(ctx, () => this.#binIdsTakenSync(binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, () => this.#binUsageSync(ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, () => this.#binAtomIdsSync(ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, () => this.#getDraftSync(userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, () => this.#listDraftMetasSync(userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, () => this.#listOpenedSync(userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, () => this.#isMemberPublicSync(user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, () => this.#keyFingerprintSync()),
      seedRevision: () => this.#readOp(ctx, () => this.#seedRevisionSync()),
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
      binIdsTaken: binId => this.#readOp(ctx, () => this.#binIdsTakenSync(binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, () => this.#binUsageSync(ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, () => this.#binAtomIdsSync(ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, () => this.#getDraftSync(userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, () => this.#listDraftMetasSync(userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, () => this.#listOpenedSync(userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, () => this.#isMemberPublicSync(user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, () => this.#keyFingerprintSync()),
      seedRevision: () => this.#readOp(ctx, () => this.#seedRevisionSync()),
      searchPathsOf: typeName => this.#readOp(ctx, () => this.#searchPathsOf(text(typeName, "type"))),
      reading: work => this.#runReading(work, ctx),
      create: (atom, by) => this.#writeOp(ctx, ws => this.#createSync(ws, atom, by)),
      update: (id, change, by) => this.#writeOp(ctx, ws => this.#updateSync(ws, id, change, by)),
      move: (id, parent_id, by) => this.#writeOp(ctx, ws => this.#moveSync(ws, id, parent_id, by)),
      remove: (id, by) => this.#writeOp(ctx, ws => this.#removeSync(ws, id, by)),
      setKeyFingerprint: fingerprint => this.#writeOp(ctx, () => this.#setKeyFingerprintSync(fingerprint)),
      setSeedRevision: revision => this.#writeOp(ctx, () => this.#setSeedRevisionSync(revision)),
      recordAgentTrail: (entry, limits) => this.#writeOp(ctx, () => this.#recordAgentTrailSync(entry, limits)),
      deleteAgentTrailAndReads: filter => this.#writeOp(ctx, () => this.#deleteAgentTrailAndReadsSync(filter)),
      purgeExpiredBinStep: (nowMs, limits) => this.#writeOp(ctx, () => this.#purgeExpiredBinStepSync(nowMs, limits)),
      moveToBin: input => this.#writeOp(ctx, ws => this.#moveToBinSync(ws, input)),
      deleteBinEntry: (binId, ownerId, nowMs) => this.#writeOp(ctx, () => this.#deleteBinEntrySync(binId, ownerId, nowMs)),
      emptyBinStep: (ownerId, nowMs, limits) => this.#writeOp(ctx, () => this.#emptyBinStepSync(ownerId, nowMs, limits)),
      transferBinToAdmin: removedUserId => this.#writeOp(ctx, () => this.#transferBinToAdminSync(removedUserId)),
      clearUserDraftsAndOpened: userId => this.#writeOp(ctx, () => this.#clearUserDraftsAndOpenedSync(userId)),
      insertBulkSubtree: input => this.#writeOp(ctx, ws => this.#insertBulkSubtreeSync(ws, input)),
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

  /**
   * P18. Which permission is asked of an atom: one named `atom.<x>` is asked of a system
   * atom as `system.<x>`; where there is no `system.<x>`, nothing is asked, and nobody
   * holds it there. Each is found once, when it is first needed.
   */
  /**
   * SC12: the folders kept out of the index of names, as the store has them now: read at each
   * write, so that an Atom that opened the store with another list writes by the store's.
   */
  #listed(): readonly string[] {
    const row = this.#nameIndexNow.get();
    const text = row ? row.value : null;
    if (text !== this.#listRead.text) {
      const kept = text === null ? null : (JSON.parse(text) as NameIndex | string[]);
      this.#listRead = { text, list: kept === null ? this.#unindexed : Array.isArray(kept) ? kept : kept.folders };
    }
    return this.#listRead.list;
  }

  /** SC12: whether an atom at `path` with `urn` is in the index of names: at or below none of the folders kept out of it. */
  #indexed(path: string, urn: string | null): boolean {
    const listed = this.#listed();
    if (listed.length === 0) return true;
    if (urn !== null && listed.includes(urn)) return false;
    for (const folder of listed) {
      const place = this.#placeByUrn.get(folder);
      if (place && isAtOrUnder(path, place.path)) return false;
    }
    return true;
  }

  /** SC9, SR1: keys of a name: separator-normalized folded (word 0, 1) and accent-stripped (word 2, 3), plus raw key when starting with a separator. */
  #keysOf(name: string): [number, string][] {
    const add = (base: number, key: string, out: [number, string][]) => {
      const norm = normalizeNameSep(key);
      out.push([base, norm]);
      const chars = [...norm];
      for (let i = 1; i < chars.length; i++) {
        if (chars[i - 1] === " " && chars[i] !== " ") out.push([base + 1, chars.slice(i).join("")]);
      }
      if (key.length > 0 && WORD_BREAKS.has(key[0]!) && key !== norm) {
        out.push([base, key]);
      }
    };
    const keys: [number, string][] = [];
    add(0, fold(name), keys);
    add(2, strip(name), keys);
    return keys;
  }

  /** SC12, SR1, SR2: name keys, deletion keys, and `name_text` row of an atom into the index. */
  #indexName(ws: WriteState, id: Id, name: string): void {
    for (const [word, key] of this.#keysOf(name)) this.#nameKeyPut.run(word, key, id);
    for (const del of delKeysOfName(name)) this.#nameDelPut.run(del, id);
    // Its row in the full-text table is written when the outermost transaction ends: SQLite's
    // full-text table writes what it holds at every savepoint, which each operation is.
    ws.textOps.push(id);
  }

  /** SR5, SR7: marks an atom's body text dirty in append-only order to preserve last-written order across savepoints. */
  #touchBodyText(ws: WriteState, id: Id): void {
    ws.bodyOps.push(id);
  }

  /** SC12, SR5: name and body text of an atom into the index. */
  #index(ws: WriteState, id: Id, name: string): void {
    this.#indexName(ws, id, name);
    this.#touchBodyText(ws, id);
  }

  /** SC12, SR1, SR2: name keys, deletion keys, and `name_text` row of an atom out of the index. */
  #unindexName(ws: WriteState, id: Id, name: string): void {
    for (const [word, key] of this.#keysOf(name)) this.#nameKeyDrop.run(word, key, id);
    for (const del of delKeysOfName(name)) this.#nameDelDrop.run(del, id);
    ws.textOps.push(id);
  }

  /** SC12, SR5: the names and body texts of an atom and everything below it out of the index, before they go. */
  #unindexBelow(ws: WriteState, path: string, lower: string, upper: string): void {
    for (const { id } of this.#textedBelow.iterate(path, lower, upper)) ws.textOps.push(id);
    for (const { id } of this.#bodyTextedBelow.iterate(path, lower, upper)) ws.bodyOps.push(id);
    for (const atom of this.#subtreeNames.iterate(path, lower, upper)) {
      for (const [word, key] of this.#keysOf(atom.name)) this.#nameKeyDrop.run(word, key, atom.id);
      for (const del of delKeysOfName(atom.name)) this.#nameDelDrop.run(del, atom.id);
    }
  }

  /**
   * SC12: the rows of `name_text` of the atoms marked, written as the store has them now, at the
   * end of the outermost transaction: what was undone inside it is not written.
   */
  #writeTexts(ws: WriteState, clear = true): void {
    if (ws.textOps.length === 0) return;
    const unique = new Set(ws.textOps);
    for (const id of unique) {
      const found = this.#nameRowOf.get(id);
      if (found) {
        this.#nameTextDrop.run(found.row);
        this.#nameRowDrop.run(id);
      }
      const atom = this.#nameOf.get(id);
      if (atom && this.#indexed(atom.path, atom.urn)) {
        // Folded (SC9) and accent-stripped (SR1) separator-normalized forms.
        const put = this.#nameTextPut.run(nameIndexText(fold(atom.name)), nameIndexText(strip(atom.name))) as { lastInsertRowid: number | bigint };
        this.#nameRowPut.run(id, Number(put.lastInsertRowid));
      }
    }
    if (clear) ws.textOps.length = 0;
  }

  /**
   * SR5, SR7: the rows of `atom_text` of the atoms marked, written in last-written order at the
   * end of the outermost transaction (savepoint-safe like `#writeTexts`).
   */
  #writeBodyTexts(ws: WriteState, clear = true): void {
    if (ws.bodyOps.length === 0) return;
    // Deduplicate keeping each atom at its LAST touched position so SR7 newest-written-first order is exact.
    const seen = new Set<Id>();
    const ordered: Id[] = [];
    for (let i = ws.bodyOps.length - 1; i >= 0; i--) {
      const id = ws.bodyOps[i]!;
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    ordered.reverse();
    const pathsByType = new Map<string, SearchPath[]>();
    const pathsFor = (typeName: string): SearchPath[] => {
      let cached = pathsByType.get(typeName);
      if (cached === undefined) {
        cached = this.#searchPathsOf(typeName);
        pathsByType.set(typeName, cached);
      }
      return cached;
    };
    for (const id of ordered) {
      const found = this.#atomTextRowOf.get(id);
      if (found) {
        this.#atomTextDrop.run(found.row);
        this.#atomTextRowDrop.run(id);
      }
      const atom = this.#bodyOf.get(id);
      if (atom && this.#indexed(atom.path, atom.urn)) {
        const paths = pathsFor(atom.type);
        if (paths.length > 0) {
          const body = strip(extractText(JSON.parse(atom.doc) as JsonObject, paths));
          if (body.length > 0) {
            const put = this.#atomTextPut.run(body) as { lastInsertRowid: number | bigint };
            this.#atomTextRowPut.run(id, Number(put.lastInsertRowid));
          }
        }
      }
    }
    if (clear) ws.bodyOps.length = 0;
  }

  /** SR5: whether an atom change could affect any type's search paths. */
  #touchesTypes(parent_id: Id | null, type: string, urn: string | null): boolean {
    if (urn === "types") return true;
    if (type !== ATOM_TYPE || parent_id === null) return false;
    const types = this.#placeByUrn.get("types");
    return types !== null && parent_id === types.id;
  }

  /** SR4, SR5: effective `search: true` paths of `typeName` and its `extends` chain, in order. */
  #searchPathsOf(typeName: string): SearchPath[] {
    const types = this.#placeByUrn.get("types");
    if (!types) return [];
    const collected: SearchPath[] = [];
    const seenPaths = new Set<string>();
    const seenTypes = new Set<string>();
    let currentName: string | null = typeName;
    for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
      if (seenTypes.has(currentName)) break;
      seenTypes.add(currentName);
      const row = this.#typeChild.get(types.id, currentName);
      if (!row) break;
      // SR4, SR5, FL9: Atom's own types outside the closed 5-URN `type/atom.file*` allowlist mark none and inherit none.
      if (isNonSearchableBuiltinTypeUrn(row.urn)) {
        if (depth === 0) return [];
        const doc = JSON.parse(row.doc) as JsonObject;
        currentName = typeof doc.extends === "string" && doc.extends !== BASE_TYPE ? doc.extends : null;
        continue;
      }
      const doc = JSON.parse(row.doc) as JsonObject;
      for (const path of searchPathsOfTypeAtom(row.urn, doc)) {
        if (!seenPaths.has(path.name)) {
          seenPaths.add(path.name);
          collected.push(path);
        }
      }
      currentName = typeof doc.extends === "string" && doc.extends !== BASE_TYPE ? doc.extends : null;
    }
    return collected;
  }

  /** SR5: effective search paths of every type currently under `types`. */
  #allTypeSearchPaths(): Map<string, SearchPath[]> {
    const result = new Map<string, SearchPath[]>();
    const types = this.#placeByUrn.get("types");
    if (!types) return result;
    const rawByName = new Map<string, { urn: string | null; doc: JsonObject }>();
    let after = "";
    for (;;) {
      const batch = this.#typeChildren.all(types.id, after, PAGE_LIMIT);
      if (batch.length === 0) break;
      for (const row of batch) {
        rawByName.set(row.name, { urn: row.urn, doc: JSON.parse(row.doc) as JsonObject });
        after = row.name;
      }
      if (batch.length < PAGE_LIMIT) break;
    }
    for (const typeName of rawByName.keys()) {
      const collected: SearchPath[] = [];
      const seenPaths = new Set<string>();
      const seenTypes = new Set<string>();
      let currentName: string | null = typeName;
      for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
        if (seenTypes.has(currentName)) break;
        seenTypes.add(currentName);
        const entry = rawByName.get(currentName);
        if (!entry) break;
        if (isNonSearchableBuiltinTypeUrn(entry.urn)) {
          if (depth === 0) break;
          currentName = typeof entry.doc.extends === "string" && entry.doc.extends !== BASE_TYPE ? entry.doc.extends : null;
          continue;
        }
        for (const path of searchPathsOfTypeAtom(entry.urn, entry.doc)) {
          if (!seenPaths.has(path.name)) {
            seenPaths.add(path.name);
            collected.push(path);
          }
        }
        currentName = typeof entry.doc.extends === "string" && entry.doc.extends !== BASE_TYPE ? entry.doc.extends : null;
      }
      result.set(typeName, collected);
    }
    return result;
  }

  /** SR5: types whose current effective search-path fingerprint differs from `type_search`. */
  #pendingSweepTypes(): { type: string; paths: SearchPath[]; fingerprint: string }[] {
    const current = this.#allTypeSearchPaths();
    const stored = new Map<string, string>();
    let after = "";
    for (;;) {
      const batch = this.#typeSearchList.all(after, PAGE_LIMIT);
      if (batch.length === 0) break;
      for (const row of batch) {
        stored.set(row.type, row.fingerprint);
        after = row.type;
      }
      if (batch.length < PAGE_LIMIT) break;
    }
    const allNames = new Set<string>([...current.keys(), ...stored.keys()]);
    const pending: { type: string; paths: SearchPath[]; fingerprint: string }[] = [];
    for (const name of [...allNames].sort()) {
      const paths = current.get(name) ?? [];
      const fp = fingerprintOfPaths(paths);
      const kept = stored.get(name) ?? "";
      if (fp !== kept) pending.push({ type: name, paths, fingerprint: fp });
    }
    return pending;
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
      this.#insert.run({ ...op.row, sort_key: key });
    } else {
      const r = op.row;
      this.#write.run(r.name, key, r.type, r.system, r.doc, r.config, r.urn, r.revision, r.updated_at, r.updated_by, r.updated_via, r.id);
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
          const parsed = JSON.parse(row.value) as NameIndex | string[];
          const folders = Array.isArray(parsed) ? parsed : (parsed.folders ?? []);
          this.#db.prepare(STATEMENTS.setNameIndex).run(JSON.stringify({ folders, fold: "" }));
        }
      })
      .immediate();
  }

  /**
   * SC12, SC13, SR10. The indexes of names and text as the store keeps them, for the folders kept
   * out and the current folding/accent-stripping fingerprint: built anew, holding the store, where
   * never built (an upgraded store) or built for other folders or another folding.
   */
  #settleNames(said: readonly string[] | undefined): void {
    const stored = (): NameIndex | null => {
      const row = this.#db.prepare<{ value: string }, []>(STATEMENTS.nameIndex).get();
      return row ? (JSON.parse(row.value) as NameIndex) : null;
    };
    const foldersOf = (now: NameIndex | string[] | null): string[] | undefined => (Array.isArray(now) ? now : now?.folders);
    const want = (now: NameIndex | null): NameIndex => ({ folders: said === undefined ? (foldersOf(now) ?? []) : [...new Set(said)].sort(), fold: FOLDING });
    const same = (a: NameIndex | null, b: NameIndex) => a !== null && JSON.stringify(a.folders) === JSON.stringify(b.folders) && a.fold === b.fold;
    const before = stored();
    this.#unindexed = want(before).folders;
    if (same(before, want(before))) return;
    this.#db
      .transaction(() => {
        const now = stored();
        const next = want(now);
        this.#unindexed = next.folders;
        if (same(now, next)) return;
        this.#rebuildSearchIndexes(next.folders);
      })
      .immediate();
  }

  /** SC12, SR5, CL6: clears and rebuilds all derived search tables inside the current write transaction. */
  #rebuildSearchIndexes(folders: readonly string[]): void {
    const next: NameIndex = { folders: [...new Set(folders)].sort(), fold: FOLDING };
    this.#unindexed = next.folders;
    this.#listRead = { text: null, list: next.folders };
    this.#db.prepare(STATEMENTS.setNameIndex).run(JSON.stringify(next));
    this.#db.run("delete from name_key");
    this.#db.run("delete from name_del");
    // The whole full-text tables at once: a row at a time, a million take seconds.
    this.#db.run("insert into name_text (name_text) values ('delete-all')");
    this.#db.run("delete from name_row");
    this.#db.run("insert into atom_text (atom_text) values ('delete-all')");
    this.#db.run("delete from atom_text_row");
    this.#db.run("delete from type_search");

    const pathsByType = this.#allTypeSearchPaths();
    for (const [typeName, paths] of pathsByType) {
      const fp = fingerprintOfPaths(paths);
      if (fp !== "") this.#typeSearchPut.run(typeName, fp);
    }

    const ws: WriteState = { by: null, committedPaths: [], typesTouched: false, textOps: [], bodyOps: [], sortingChecked: false };
    // SR5: build the word table in oldest-first order so the last written stays the last changed.
    for (const row of this.#db
      .query<{ id: string; path: string; name: string; type: string; doc: string; urn: string | null }, []>(
        "select id, path, name, type, doc, urn from atom order by updated_at asc, id asc",
      )
      .iterate()) {
      if (!this.#indexed(row.path, row.urn)) continue;
      this.#indexName(ws, row.id, row.name);
      const paths = pathsByType.get(row.type);
      if (paths && paths.length > 0) {
        const body = strip(extractText(JSON.parse(row.doc) as JsonObject, paths));
        if (body.length > 0) {
          const put = this.#atomTextPut.run(body) as { lastInsertRowid: number | bigint };
          this.#atomTextRowPut.run(row.id, Number(put.lastInsertRowid));
        }
      }
    }
    this.#writeTexts(ws);
    ws.bodyOps.length = 0;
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

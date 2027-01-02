// CL1–CL5, CL9, CL10: PostgreSQL 16+ kernel implementation on `Bun.SQL`, sharing the exact
// async `Kernel` contract, rules, folding, search tiers, and invariants with `SqliteKernel`.

import { AsyncLocalStorage } from "node:async_hooks";
import { SQL, type ReservedSQL, type TransactionSQL } from "bun";
import {
  AtomError,
  CHANGES_KEPT,
  DEPTH_LIMIT,
  GROUP_GRANTS_LIMIT,
  GRANT_LIMIT,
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
  type NewAtom,
  type Page,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../contract/model";
import { nameOf } from "./failures";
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
  type LinkSweepState,
  type PendingLinkRow,
  type SupersedesIncomingBatch,
} from "./edges";
import {
  dropUniqueAnchorEdgesBulkPg,
  dropUniqueAnchorEdgesForAtomPg,
  prepareEdgeInsertsBulkPg,
  prepareEdgeInsertsForAtomPg,
  supersedesIncomingBatchPg,
  supersedesOutgoingPairsPg,
} from "./edges-pg";
import {
  delKeysOfName,
  fold,
  nameIndexText,
  normalizeNameSep,
  SORTING,
  strip,
} from "./fold";

import { sortKey } from "../shared/sort-key";
import type {
  AgentReadBatch,
  AgentReadDay,
  AgentTrailEntry,
  AgentTrailLightEntry,
  AgentTrailInput,
  AgentTrailKind,
  AgentTrailLimits,
  AgentTrailUsage,
  ExportMeta,
  ExportRow,
  FindFilters,
  FindPlace,
  ImportOptions,
  Kernel,
  Place,
  PlaceMeta,
  ReadTx,
  ScanPlacesOptions,
  ScanPlacesResult,
  SubtreeSummary,
  WriteTx,
} from "./kernel";

import {
  AGENT_TRAIL_MAX_BYTES,
  AGENT_TRAIL_MAX_COUNT,
  AGENT_TRAIL_RETENTION_MS,
  agentTrailEntryBytes,
  ASK_AT_MOST,
  CLOSING_AT_MOST,
  COUNTED_AT_MOST,

  later,
  LIST_LOOK_AT_MOST,
  LOOK_AT_MOST,
  TYPE_READS_AT_MOST,
} from "./kernel";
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
  isIndexedFromPaths,
  vecAdvanceBackfillPg,
  vecClaimQueuePg,
  vecDrainOldGenPg,
  vecDropSubtreeByIdsPg,
  vecDropSubtreeByPathPg,
  vecEnqueueManyPg,
  vecEnqueueSweptPg,
  vecFailQueuePg,
  vecMeaningConfigPg,
  vecMetaPg,
  vecNextWakeAtPg,
  vecPatchDoorCalibrationPg,
  vecPruneFloorPg,
  vecQueueCountsPg,
  vecQueueIdsInPathsPg,
  vecDiskBytesPg,
  vecReadAtomRowsPg,
  vecReadEligiblePg,
  vecReadSlicePg,
  vecReadStateSincePg,
  vecSetModelPg,
  vecStateByAtomIdsPg,
  vecWriteAtomPg,
  type PgVecHost,
} from "./vec/store-postgres";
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
  LIGHT_ATOM_SQL_PG,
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
import { Marks, newKey } from "./mark";
import type { AgentRateBackend, EphemeralBackend, EphemeralRow, ProcessStateBackend, ProcessStateRow } from "./operational";
import { createPostgresSql, parsePostgresUrl } from "./pg-url";
import {
  asked,
  below,
  isAtOrUnder,
  newId,
  pathUnder,
  readConfig,
  readDoc,
  readExpecting,
  readUrn,
  roleOf,
  SEPARATOR,
  text,
  makerOf,
  type Maker,
  textOrNull,
  levelOf,
} from "./rules";
import { nameIndexKeysOf } from "./search-rank";
import type { QueryScope, QueryWordSearchResult } from "./query-words";
import { queryScopeOfPg, queryWordSearchAsPg } from "./search/postgres-query";
import { findAsPg, type PgSearchHost } from "./search/postgres";
import {
  allTypeSearchPathsPg,
  indexedPg,
  indexNamePg,
  indexPg,
  listedPg,
  pendingSweepTypesPg,
  putAtomTextPg,
  rebuildSearchIndexesPg,
  searchPathsOfPg,
  settleNamesPg,
  sweepBatchPg,
  sweepPg,
  touchesTypesPg,
  unindexBelowPg,
  unindexNamePg,
  unindexRowsPg,
  writeBodyTextsPg,
  writeTextsPg,
  type PgSweepCursor,
  type PgWordsHost,
} from "./search/postgres-words";
import { FORMAT, type StoreOptions } from "./store";
import {
  extractFrontmatterTagsFromDocJson,
  markdownTypesFromTypeRows,
  sameParsedTags,
  type AtomTagRow,
  type ParsedTag,
  type TagSource,
} from "./tags";
import {
  extractText,
  isNonSearchableBuiltinTypeUrn,
  pgTokensOf,
  SWEEP_TEXT_BYTES,
  trigramsOf,
  type SearchPath,
} from "./text";

/** CL3, CL5: 64-bit PostgreSQL advisory lock keys (strict lock order: `UPGRADE_LOCK_KEY` -> `STORE_WRITE_LOCK`). */
export const STORE_WRITE_LOCK = 6_410_298_311_201;
export const UPGRADE_LOCK_KEY = 6_410_298_311_202;

/** CL2: minimum supported PostgreSQL `server_version_num` (16.0.0). */
const MIN_PG_VERSION_NUM = 160_000;
const DEFAULT_WAIT_MS = 5000;
const LONGEST_WAIT_MS = 2 ** 31 - 1;
const DEFAULT_UPGRADE_SECONDS = 300;
const WHOLE_AT_A_TIME = 64;
const IMPORT_BATCH_SIZE = 250;

const ROOTS = "";
const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
const GRANT_TO_GROUP = "atom.rbac.group";
const FIXED = new Set([GRANT_LIST, GRANT_TO_USER, GRANT_TO_GROUP]);
const SYSTEM = "system";
const KEPT = ["rbac", "roles", "groups", "permissions"] as const;
const ATOM_TYPE = "atom.type";
const BASE_TYPE = "atom";
const MEMBERS = "members";

/** CL2: complete PostgreSQL core + search + operational DDL (`COLLATE "C"` on every string column & index). */
const PG_CORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS atom (
    id          text COLLATE "C" PRIMARY KEY,
    parent_id   text COLLATE "C",
    path        text COLLATE "C" NOT NULL,
    name        text COLLATE "C" NOT NULL,
    sort_key    text COLLATE "C" NOT NULL,
    type        text COLLATE "C" NOT NULL,
    system      smallint NOT NULL,
    doc         text NOT NULL,
    config      text,
    urn         text COLLATE "C",
    revision    integer NOT NULL DEFAULT 1,
    created_at  text COLLATE "C" NOT NULL,
    updated_at  text COLLATE "C" NOT NULL,
    created_by  text COLLATE "C",
    updated_by  text COLLATE "C",
    created_via text COLLATE "C",
    updated_via text COLLATE "C",
    text_by     text COLLATE "C",
    text_via    text COLLATE "C"
  )`,
  `CREATE TABLE IF NOT EXISTS store (
    name  text COLLATE "C" PRIMARY KEY,
    value text NOT NULL
  ) WITH (fillfactor = 50)`,
  `CREATE TABLE IF NOT EXISTS change (
    number       bigint PRIMARY KEY,
    kind         text COLLATE "C" NOT NULL,
    id           text COLLATE "C" NOT NULL,
    parent_id    text COLLATE "C",
    path         text COLLATE "C" NOT NULL,
    name         text COLLATE "C" NOT NULL,
    type         text COLLATE "C" NOT NULL,
    revision     integer NOT NULL,
    at           text COLLATE "C" NOT NULL,
    by           text COLLATE "C",
    from_parent  text COLLATE "C",
    from_path    text COLLATE "C",
    was_name     text COLLATE "C",
    was_type     text COLLATE "C",
    atoms        integer,
    for_user     text COLLATE "C",
    allowed_by   text COLLATE "C"
  )`,
  `CREATE TABLE IF NOT EXISTS name_key (
    word  smallint NOT NULL,
    key   text COLLATE "C" NOT NULL,
    id    text COLLATE "C" NOT NULL,
    PRIMARY KEY (word, key, id)
  )`,
  `CREATE TABLE IF NOT EXISTS name_text (
    id         text COLLATE "C" PRIMARY KEY,
    name       text NOT NULL,
    plain      text NOT NULL,
    name_trgm  text[] NOT NULL,
    plain_trgm text[] NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS name_del (
    del text COLLATE "C" NOT NULL,
    id  text COLLATE "C" NOT NULL,
    PRIMARY KEY (del, id)
  )`,
  `CREATE TABLE IF NOT EXISTS atom_text (
    id  text COLLATE "C" PRIMARY KEY,
    seq bigint NOT NULL,
    tsv tsvector NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS type_search (
    type        text COLLATE "C" PRIMARY KEY,
    fingerprint text COLLATE "C" NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_trail (
    seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id    text COLLATE "C" NOT NULL,
    agent_id    text COLLATE "C" NOT NULL,
    atom_id     text COLLATE "C" NOT NULL,
    kind        text COLLATE "C" NOT NULL,
    at_ms       bigint NOT NULL,
    at          text COLLATE "C" NOT NULL,
    allowed_by  text COLLATE "C",
    revision    integer NOT NULL,
    name        text COLLATE "C" NOT NULL,
    type        text COLLATE "C" NOT NULL,
    parent_id   text COLLATE "C",
    from_parent text COLLATE "C",
    atoms       integer,
    was_doc     text,
    was_config  text,
    was_urn     text COLLATE "C",
    bytes       integer NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_reads (
    agent_id text COLLATE "C" NOT NULL,
    owner_id text COLLATE "C" NOT NULL,
    day      text COLLATE "C" NOT NULL,
    count    bigint NOT NULL,
    PRIMARY KEY (agent_id, day)
  )`,
  `CREATE TABLE IF NOT EXISTS draft (
    user_id  text COLLATE "C" NOT NULL,
    atom_id  text COLLATE "C" NOT NULL,
    app      text COLLATE "C" NOT NULL,
    revision integer NOT NULL,
    base     text COLLATE "C",
    text     text NOT NULL,
    at       bigint NOT NULL,
    PRIMARY KEY (user_id, atom_id, app)
  )`,
  `CREATE TABLE IF NOT EXISTS opened (
    user_id text COLLATE "C" NOT NULL,
    atom_id text COLLATE "C" NOT NULL,
    at      bigint NOT NULL,
    PRIMARY KEY (user_id, atom_id)
  )`,
  `CREATE TABLE IF NOT EXISTS bin (
    id            text COLLATE "C" PRIMARY KEY,
    owner_id      text COLLATE "C",
    was_owner     text COLLATE "C",
    by            text COLLATE "C",
    by_via        text COLLATE "C",
    by_allowed_by text COLLATE "C",
    from_parent   text COLLATE "C",
    name          text COLLATE "C" NOT NULL,
    root_id       text COLLATE "C" NOT NULL,
    root_type     text COLLATE "C" NOT NULL,
    at            bigint NOT NULL,
    atoms         integer NOT NULL,
    bytes         integer NOT NULL,
    share_count   integer NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bin_atom (
    bin_id      text COLLATE "C" NOT NULL,
    id          text COLLATE "C" NOT NULL,
    parent_id   text COLLATE "C",
    path        text COLLATE "C" NOT NULL,
    name        text COLLATE "C" NOT NULL,
    type        text COLLATE "C" NOT NULL,
    system      smallint NOT NULL,
    doc         text NOT NULL,
    config      text,
    urn         text COLLATE "C",
    revision    integer NOT NULL,
    created_at  text COLLATE "C" NOT NULL,
    updated_at  text COLLATE "C" NOT NULL,
    created_by  text COLLATE "C",
    updated_by  text COLLATE "C",
    created_via text COLLATE "C",
    updated_via text COLLATE "C",
    text_by     text COLLATE "C",
    text_via    text COLLATE "C",
    PRIMARY KEY (bin_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS bin_grant (
    bin_id       text COLLATE "C" NOT NULL,
    atom_id      text COLLATE "C" NOT NULL,
    kind         text COLLATE "C" NOT NULL,
    principal_id text COLLATE "C" NOT NULL,
    role_id      text COLLATE "C" NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS atom_edge (
    from_id    text COLLATE "C" NOT NULL,
    kind       text COLLATE "C" NOT NULL,
    anchor_key text COLLATE "C" NOT NULL,
    to_id      text COLLATE "C" NOT NULL,
    weight     double precision NOT NULL DEFAULT 1.0 CHECK (weight > 0),
    CHECK (from_id <> to_id),
    PRIMARY KEY (from_id, kind, anchor_key, to_id)
  )`,
  `CREATE TABLE IF NOT EXISTS atom_link_pending (
    from_id text COLLATE "C" NOT NULL,
    key     text COLLATE "C" NOT NULL,
    PRIMARY KEY (from_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS link_wake (
    key           text COLLATE "C" NOT NULL,
    atom_id       text COLLATE "C" NOT NULL,
    by            text COLLATE "C",
    by_via        text COLLATE "C",
    by_token      text COLLATE "C",
    after_from_id text COLLATE "C" NOT NULL DEFAULT '',
    PRIMARY KEY (key, atom_id)
  )`,
  `CREATE TABLE IF NOT EXISTS bin_link (
    bin_id  text COLLATE "C" NOT NULL,
    from_id text COLLATE "C" NOT NULL,
    key     text COLLATE "C" NOT NULL,
    to_id   text COLLATE "C" NOT NULL,
    PRIMARY KEY (bin_id, from_id, key, to_id)
  )`,
  `CREATE TABLE IF NOT EXISTS atom_vec (
    atom_id      text COLLATE "C" NOT NULL,
    chunk_no     integer NOT NULL CHECK (chunk_no >= 0 AND chunk_no <= 65535),
    gen          integer NOT NULL CHECK (gen >= 0),
    kind         text COLLATE "C" NOT NULL CHECK (kind IN ('passage', 'question')),
    path_key     text COLLATE "C" NOT NULL CHECK (length(path_key) > 0),
    start_u16    integer NOT NULL CHECK (start_u16 >= 0),
    end_u16      integer NOT NULL CHECK (end_u16 >= start_u16),
    heading_u16  integer NOT NULL CHECK (heading_u16 >= -1),
    vec          bytea NOT NULL CHECK (octet_length(vec) >= 5),
    content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
    input_hash   bytea NOT NULL CHECK (octet_length(input_hash) = 32),
    PRIMARY KEY (atom_id, chunk_no)
  )`,
  `CREATE TABLE IF NOT EXISTS vec_state (
    atom_id text COLLATE "C" PRIMARY KEY,
    seq     bigint NOT NULL CHECK (seq >= 1),
    gen     integer NOT NULL CHECK (gen >= 0),
    rows    integer NOT NULL CHECK (rows >= 0)
  )`,
  `CREATE TABLE IF NOT EXISTS vec_queue (
    atom_id    text COLLATE "C" PRIMARY KEY,
    updated_at bigint NOT NULL CHECK (updated_at >= 0),
    token      text COLLATE "C" NOT NULL,
    attempts   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    retry_at   bigint NOT NULL DEFAULT 0 CHECK (retry_at >= 0)
  )`,
  `CREATE TABLE IF NOT EXISTS atom_tag (
    atom_id text COLLATE "C" NOT NULL,
    tag_key text COLLATE "C" NOT NULL CHECK (octet_length(tag_key) > 0 AND octet_length(tag_key) <= 64),
    display text COLLATE "C" NOT NULL CHECK (octet_length(display) > 0 AND octet_length(display) <= 64),
    source  text COLLATE "C" NOT NULL DEFAULT 'frontmatter' CHECK (source IN ('frontmatter', 'agent', 'suggested')),
    PRIMARY KEY (atom_id, tag_key, source)
  )`,
];

/**
 * ST5, AG12, AG13: what a PostgreSQL store of the format before is brought to, by the format it
 * leads to; the tables of a new store are made whole by `PG_CORE_DDL`. Plain DDL, as on SQLite:
 * a store that already has such a column or table fails at the upgrade, loudly.
 */
const PG_STEPS: Record<number, readonly string[]> = {
  10: [
    `ALTER TABLE atom ADD COLUMN created_via text COLLATE "C"`,
    `ALTER TABLE atom ADD COLUMN updated_via text COLLATE "C"`,
    `ALTER TABLE change ADD COLUMN for_user text COLLATE "C"`,
    `ALTER TABLE change ADD COLUMN allowed_by text COLLATE "C"`,
  ],
  11: [
    `CREATE TABLE agent_trail (
      seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      owner_id    text COLLATE "C" NOT NULL,
      agent_id    text COLLATE "C" NOT NULL,
      atom_id     text COLLATE "C" NOT NULL,
      kind        text COLLATE "C" NOT NULL,
      at_ms       bigint NOT NULL,
      at          text COLLATE "C" NOT NULL,
      allowed_by  text COLLATE "C",
      revision    integer NOT NULL,
      name        text COLLATE "C" NOT NULL,
      type        text COLLATE "C" NOT NULL,
      parent_id   text COLLATE "C",
      from_parent text COLLATE "C",
      atoms       integer,
      was_doc     text,
      was_config  text,
      was_urn     text COLLATE "C",
      bytes       integer NOT NULL
    )`,
    `CREATE TABLE agent_reads (
      agent_id text COLLATE "C" NOT NULL,
      owner_id text COLLATE "C" NOT NULL,
      day      text COLLATE "C" NOT NULL,
      count    bigint NOT NULL,
      PRIMARY KEY (agent_id, day)
    )`,
  ],
  12: [
    // FL9, ST3, ST12: closed 5-URN `type/atom.file*` allowlist for `atom_text` search indexing;
    // empty SQL step so Format-11 Atoms refuse to open Format-12 stores instead of wiping `atom_text`.
  ],
  13: [
    // FL10, FL14, SU8, ST12, W17: `registry/avioos` joins W17's KEPT set; empty SQL step so
    // Format-12 Atoms refuse to open Format-13 stores instead of allowing writes under `@avioos`.
  ],
  14: [
    `CREATE TABLE draft (
      user_id  text COLLATE "C" NOT NULL,
      atom_id  text COLLATE "C" NOT NULL,
      app      text COLLATE "C" NOT NULL,
      revision integer NOT NULL,
      text     text NOT NULL,
      at       bigint NOT NULL,
      PRIMARY KEY (user_id, atom_id, app)
    )`,
    `CREATE TABLE opened (
      user_id text COLLATE "C" NOT NULL,
      atom_id text COLLATE "C" NOT NULL,
      at      bigint NOT NULL,
      PRIMARY KEY (user_id, atom_id)
    )`,
    `CREATE TABLE bin (
      id            text COLLATE "C" PRIMARY KEY,
      owner_id      text COLLATE "C",
      was_owner     text COLLATE "C",
      by            text COLLATE "C",
      by_via        text COLLATE "C",
      by_allowed_by text COLLATE "C",
      from_parent   text COLLATE "C",
      name          text COLLATE "C" NOT NULL,
      root_id       text COLLATE "C" NOT NULL,
      root_type     text COLLATE "C" NOT NULL,
      at            bigint NOT NULL,
      atoms         integer NOT NULL,
      bytes         integer NOT NULL,
      share_count   integer NOT NULL
    )`,
    `CREATE TABLE bin_atom (
      bin_id      text COLLATE "C" NOT NULL,
      id          text COLLATE "C" NOT NULL,
      parent_id   text COLLATE "C",
      path        text COLLATE "C" NOT NULL,
      name        text COLLATE "C" NOT NULL,
      type        text COLLATE "C" NOT NULL,
      system      smallint NOT NULL,
      doc         text NOT NULL,
      config      text,
      urn         text COLLATE "C",
      revision    integer NOT NULL,
      created_at  text COLLATE "C" NOT NULL,
      updated_at  text COLLATE "C" NOT NULL,
      created_by  text COLLATE "C",
      updated_by  text COLLATE "C",
      created_via text COLLATE "C",
      updated_via text COLLATE "C",
      PRIMARY KEY (bin_id, id)
    )`,
    `CREATE TABLE bin_grant (
      bin_id       text COLLATE "C" NOT NULL,
      atom_id      text COLLATE "C" NOT NULL,
      kind         text COLLATE "C" NOT NULL,
      principal_id text COLLATE "C" NOT NULL,
      role_id      text COLLATE "C" NOT NULL
    )`,
  ],
  15: [
    `ALTER TABLE draft ADD COLUMN base text COLLATE "C"`,
  ],
  16: [
    `ALTER TABLE atom ADD COLUMN sort_key text COLLATE "C"`,
  ],
  17: [
    // GR1–GR3 (Format 17): internal nullable `text_by`/`text_via` + link/edge/pending/wake/bin_link tables.
    `ALTER TABLE atom ADD COLUMN text_by text COLLATE "C"`,
    `ALTER TABLE atom ADD COLUMN text_via text COLLATE "C"`,
    `ALTER TABLE bin_atom ADD COLUMN text_by text COLLATE "C"`,
    `ALTER TABLE bin_atom ADD COLUMN text_via text COLLATE "C"`,
    `CREATE TABLE atom_edge (
      from_id    text COLLATE "C" NOT NULL,
      kind       text COLLATE "C" NOT NULL,
      anchor_key text COLLATE "C" NOT NULL,
      to_id      text COLLATE "C" NOT NULL,
      weight     double precision NOT NULL DEFAULT 1.0 CHECK (weight > 0),
      CHECK (from_id <> to_id),
      PRIMARY KEY (from_id, kind, anchor_key, to_id)
    )`,
    `CREATE TABLE atom_link_pending (
      from_id text COLLATE "C" NOT NULL,
      key     text COLLATE "C" NOT NULL,
      PRIMARY KEY (from_id, key)
    )`,
    `CREATE TABLE link_wake (
      key           text COLLATE "C" NOT NULL,
      atom_id       text COLLATE "C" NOT NULL,
      by            text COLLATE "C",
      by_via        text COLLATE "C",
      by_token      text COLLATE "C",
      after_from_id text COLLATE "C" NOT NULL DEFAULT '',
      PRIMARY KEY (key, atom_id)
    )`,
    `CREATE TABLE bin_link (
      bin_id  text COLLATE "C" NOT NULL,
      from_id text COLLATE "C" NOT NULL,
      key     text COLLATE "C" NOT NULL,
      to_id   text COLLATE "C" NOT NULL,
      PRIMARY KEY (bin_id, from_id, key, to_id)
    )`,
  ],
  18: [
    // GR1–GR3 (Format 18): write-time link/ref/trigger edges, Bin link anchors, and delete/kept-out demotion.
    // Empty SQL step so Format-17 Atoms stop (ST12).
  ],
  19: [
    // SM6, SM7, SM8b, SM9, SM10 (Format 19): derived vector tables (excluded from ST8 exports).
    `CREATE TABLE atom_vec (
      atom_id      text COLLATE "C" NOT NULL,
      chunk_no     integer NOT NULL CHECK (chunk_no >= 0 AND chunk_no <= 65535),
      gen          integer NOT NULL CHECK (gen >= 0),
      kind         text COLLATE "C" NOT NULL CHECK (kind IN ('passage', 'question')),
      path_key     text COLLATE "C" NOT NULL CHECK (length(path_key) > 0),
      start_u16    integer NOT NULL CHECK (start_u16 >= 0),
      end_u16      integer NOT NULL CHECK (end_u16 >= start_u16),
      heading_u16  integer NOT NULL CHECK (heading_u16 >= -1),
      vec          bytea NOT NULL CHECK (octet_length(vec) >= 5),
      content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
      input_hash   bytea NOT NULL CHECK (octet_length(input_hash) = 32),
      PRIMARY KEY (atom_id, chunk_no)
    )`,
    `CREATE TABLE vec_state (
      atom_id text COLLATE "C" PRIMARY KEY,
      seq     bigint NOT NULL CHECK (seq >= 1),
      gen     integer NOT NULL CHECK (gen >= 0),
      rows    integer NOT NULL CHECK (rows >= 0)
    )`,
    `CREATE TABLE vec_queue (
      atom_id    text COLLATE "C" PRIMARY KEY,
      updated_at bigint NOT NULL CHECK (updated_at >= 0),
      token      text COLLATE "C" NOT NULL,
      attempts   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      retry_at   bigint NOT NULL DEFAULT 0 CHECK (retry_at >= 0)
    )`,
  ],
  20: [
    // GR8 (Format 20): derived tag table (excluded from ST8 exports), plus GR9/GR10 partial unique indexes via PG_INDEX_DDL.
    `CREATE TABLE atom_tag (
      atom_id text COLLATE "C" NOT NULL,
      tag_key text COLLATE "C" NOT NULL CHECK (octet_length(tag_key) > 0 AND octet_length(tag_key) <= 64),
      display text COLLATE "C" NOT NULL CHECK (octet_length(display) > 0 AND octet_length(display) <= 64),
      source  text COLLATE "C" NOT NULL DEFAULT 'frontmatter' CHECK (source IN ('frontmatter', 'agent', 'suggested')),
      PRIMARY KEY (atom_id, tag_key, source)
    )`,
    `DROP INDEX IF EXISTS atom_ix_type`,
  ],
};

const PG_OPERATIONAL_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ephemeral (
    kind       text COLLATE "C" NOT NULL,
    key_digest text COLLATE "C" NOT NULL,
    payload    bytea NOT NULL,
    expires_at bigint NOT NULL,
    PRIMARY KEY (kind, key_digest)
  )`,
  `CREATE INDEX IF NOT EXISTS ephemeral_ix_expires ON ephemeral (expires_at)`,
  `CREATE TABLE IF NOT EXISTS process_state (
    replica_id text COLLATE "C" PRIMARY KEY,
    updated_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    payload    text NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_rate (
    bucket     text COLLATE "C" PRIMARY KEY,
    count      integer NOT NULL,
    prev_count integer NOT NULL DEFAULT 0,
    expires_at bigint NOT NULL
  )`,
  `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = 'agent_rate'::regclass AND attname = 'prev_count' AND NOT attisdropped
    ) THEN
      ALTER TABLE agent_rate ADD COLUMN IF NOT EXISTS prev_count integer NOT NULL DEFAULT 0;
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS agent_rate_ix_expires ON agent_rate (expires_at)`,
];

const PG_INDEX_DDL: readonly string[] = [
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_ix_sibling ON atom ((coalesce(parent_id, '') COLLATE "C"), name COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS atom_ix_order ON atom ((coalesce(parent_id, '') COLLATE "C"), sort_key COLLATE "C", name COLLATE "C")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_ix_path ON atom (path COLLATE "C")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_ix_urn_one ON atom (urn COLLATE "C") WHERE urn IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS atom_ix_kind ON atom ((coalesce(parent_id, '') COLLATE "C"), type COLLATE "C", name COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS atom_ix_type_at ON atom (type COLLATE "C", updated_at COLLATE "C", id COLLATE "C")`,
  // GR8 (ST3): index-only keyset scan by `(type, id)` for bounded visible-note counting in Related.
  `CREATE INDEX IF NOT EXISTS atom_ix_type_id ON atom (type COLLATE "C", id COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS name_text_ix_trgm ON name_text USING gin (name_trgm)`,
  `CREATE INDEX IF NOT EXISTS name_text_ix_plain_trgm ON name_text USING gin (plain_trgm)`,
  // CL4: GIN (tsv) alone — NO competing `seq DESC` B-tree index that invites backward full-table scans.
  `CREATE INDEX IF NOT EXISTS atom_text_ix_tsv ON atom_text USING gin (tsv)`,
  // AG13: operational per-agent trail & approximate daily reads indexes.
  `CREATE INDEX IF NOT EXISTS agent_trail_ix_owner_at ON agent_trail (owner_id COLLATE "C", at_ms)`,
  `CREATE INDEX IF NOT EXISTS agent_trail_ix_agent_seq ON agent_trail (agent_id COLLATE "C", seq DESC)`,
  `CREATE INDEX IF NOT EXISTS agent_trail_ix_agent_atom_rev ON agent_trail (agent_id COLLATE "C", atom_id COLLATE "C", revision)`,
  `CREATE INDEX IF NOT EXISTS agent_reads_ix_owner_day ON agent_reads (owner_id COLLATE "C", day COLLATE "C")`,
  // #297: operational drafts, recently opened, and Bin indexes.
  `CREATE INDEX IF NOT EXISTS draft_ix_user_at ON draft (user_id COLLATE "C", at)`,
  `CREATE INDEX IF NOT EXISTS draft_ix_atom ON draft (atom_id COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS opened_ix_user_at ON opened (user_id COLLATE "C", at DESC)`,
  `CREATE INDEX IF NOT EXISTS opened_ix_atom ON opened (atom_id COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS bin_ix_owner_at ON bin ((coalesce(owner_id, '') COLLATE "C"), at DESC, id COLLATE "C" DESC)`,
  `CREATE INDEX IF NOT EXISTS bin_ix_at ON bin (at, id COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS bin_atom_ix_path ON bin_atom (bin_id COLLATE "C", path COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS bin_grant_ix_bin_atom ON bin_grant (bin_id COLLATE "C", atom_id COLLATE "C")`,
  // GR1, GR2, GR4: reverse edge lookup, single-target `'link'` invariant, and waiting-link key lookup.
  `CREATE INDEX IF NOT EXISTS atom_edge_ix_to ON atom_edge (to_id COLLATE "C", kind COLLATE "C", from_id COLLATE "C", anchor_key COLLATE "C")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_edge_ix_link_one ON atom_edge (from_id COLLATE "C", anchor_key COLLATE "C") WHERE kind = 'link'`,
  `CREATE INDEX IF NOT EXISTS atom_link_pending_ix_key ON atom_link_pending (key COLLATE "C", from_id COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS link_wake_ix_atom ON link_wake (atom_id COLLATE "C")`,
  // SM6, SM8b, SM9, SM10 (Format 19): derived vector indexes (no `gen` column on `atom_vec_ix_input`).
  `CREATE INDEX IF NOT EXISTS atom_vec_ix_gen ON atom_vec (gen, atom_id COLLATE "C", chunk_no)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_vec_ix_input ON atom_vec (atom_id COLLATE "C", kind COLLATE "C", input_hash)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS vec_state_ix_seq ON vec_state (seq)`,
  `CREATE INDEX IF NOT EXISTS vec_queue_ix_order ON vec_queue (updated_at DESC, atom_id COLLATE "C")`,
  // GR2 (d4), ST3: partial index for daily round skipping Bin-reclaimable incoming anchors (`to_id <> ''`).
  `CREATE INDEX IF NOT EXISTS atom_ix_bin_link_from_key ON bin_link (from_id COLLATE "C", key COLLATE "C") WHERE to_id <> ''`,
  // GR8, GR9, GR10 (Format 20): tag index + single-target partial unique indexes for 'quote' and 'supersedes'.
  `CREATE INDEX IF NOT EXISTS atom_tag_ix_key ON atom_tag (tag_key COLLATE "C", atom_id COLLATE "C", source COLLATE "C", display COLLATE "C")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_edge_ix_quote_one ON atom_edge (from_id COLLATE "C", anchor_key COLLATE "C") WHERE kind = 'quote'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS atom_edge_ix_supersedes_one ON atom_edge (from_id COLLATE "C", anchor_key COLLATE "C") WHERE kind = 'supersedes'`,
];

interface Row {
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
  /** AG12: the agent beside its owner, where an agent wrote. */
  created_via?: string | null;
  updated_via?: string | null;
  /** GR1 (Format 17): user who last wrote `doc.text` (`""` for system writer, `null` for no text or pre-format-17); internal only. */
  text_by?: string | null;
  /** GR1 (Format 17): agent that last wrote `doc.text` (`null` when not written by an agent); internal only. */
  text_via?: string | null;
  /** H14 (#309): stored sort key; never exposed by `toAtom()`. */
  sort_key?: string;
}

interface NameIndex {
  folders: string[];
  fold: string;
}

interface PgWriteState {
  by: Maker | null;
  committedPaths: string[];
  typesTouched: boolean;
  linkWakeKeys: string[];
  linkPendingAdded: boolean;
  linkSweepNeeded: boolean;
  textOps: Id[];
  bodyOps: Id[];
  /** SM8b (Format 19): atom ids to enqueue into `vec_queue` at commit (only populated when `vecModelActive` is true). */
  vecOps: Id[];
  /** Pre-loaded `store['vec_model'].dim` from the single-RTT `STORE_WRITE_LOCK` preload (`null` when OFF; never loads `probe_vec`). */
  vecDim: number | null;
  /** Pre-loaded `store['vec_gen']` from the single-RTT `STORE_WRITE_LOCK` preload (`null` when meaning was never enabled). */
  vecGen: number | null;
  /** SM8b (Format 19): set true when a write tx actually enqueues rows into `vec_queue` (fires `onVecQueued` post-commit). */
  vecQueued: boolean;
  changeLast: number | null;
  changeDirty: boolean;
  textSeq: number | null;
  textSeqDirty: boolean;
  /** Pre-loaded `name_index` folder list inside this locked write tx (avoids repeated `store` reads). */
  listedFolders: readonly string[] | null;
  /** Freshly created atoms in this tx (avoids re-SELECTing atom + deleting non-existent `atom_text`). */
  freshCreated: Map<Id, { type: string; doc: string; indexed: boolean }>;
  /** ST19: whether this write tx has already checked `store['sorting']` against `SORTING`. */
  sortingChecked: boolean;
}

interface PgTxContext {
  readonly owner: PostgresKernel;
  readonly parent: PgTxContext | null;
  readonly kind: "read" | "write";
  readonly inWrite: boolean;
  readonly pg: TransactionSQL;
  readonly writeState: PgWriteState | null;
  active: boolean;
  subLocked: boolean;
  subWaiters: Array<() => void>;
}

interface Asking {
  left: number;
}

interface Who {
  lists: Id;
  roles: Id | null;
  groups: Id | null;
}

interface Seen {
  place: Place;
  held?: boolean;
  mark: string;
}

interface PgChangeRow {
  number: string | number;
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
}

function tooNew(found: number, known: number): AtomError {
  return new AtomError("store.too_new", `store has format ${found}, this Atom reads up to ${known}`);
}

function counted(n: unknown, most: number = TYPE_READS_AT_MOST): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > most) {
    throw new AtomError("input.invalid", `a whole number from 1 to ${most}`);
  }
  return n;
}

function whole(value: unknown, unless: number, least: number, most: number, what: string): number {
  if (value === undefined) return unless;
  if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > most) {
    throw new AtomError("input.invalid", `${what}: a whole number from ${least} to ${most}`);
  }
  return value;
}

function closedOf(closing: unknown): Set<Id> {
  if (closing === undefined) return new Set();
  if (!Array.isArray(closing)) throw new AtomError("input.invalid", `closing: at most ${CLOSING_AT_MOST} ids`);
  const closed = new Set<Id>();
  for (let i = 0; i < closing.length; i++) {
    closed.add(text(closing[i], "closing"));
    if (closed.size > CLOSING_AT_MOST) throw new AtomError("input.invalid", `closing: at most ${CLOSING_AT_MOST} ids`);
  }
  return closed;
}

function listOf(...parts: string[]): string {
  return JSON.stringify(parts);
}

function sizeOf(row: Row): number {
  return Buffer.byteLength(row.doc, "utf8") + (row.config === null ? 0 : Buffer.byteLength(row.config, "utf8"));
}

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

function toAtom(row: Row): Atom {
  const atom: Atom = {
    id: row.id,
    parent_id: row.parent_id,
    path: row.path.split(SEPARATOR),
    name: row.name,
    type: row.type,
    system: Number(row.system) === 1,
    doc: JSON.parse(row.doc) as JsonObject,
    config: row.config === null ? null : (JSON.parse(row.config) as JsonObject),
    urn: row.urn,
    revision: Number(row.revision),
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
  // AG12: the agent beside its owner, only where an agent wrote.
  if (row.created_via != null) atom.created_via = row.created_via;
  if (row.updated_via != null) atom.updated_via = row.updated_via;
  return atom;
}

function toChange(row: PgChangeRow): Change {
  const change: Change = {
    number: Number(row.number),
    kind: row.kind,
    id: row.id,
    parent_id: row.parent_id,
    path: row.path.split(SEPARATOR),
    name: row.name,
    type: row.type,
    revision: Number(row.revision),
    at: row.at,
    by: row.by,
  };
  if (row.from_path !== null) change.from = { parent_id: row.from_parent, path: row.from_path.split(SEPARATOR) };
  if (row.was_name !== null && row.was_type !== null) change.was = { name: row.was_name, type: row.was_type };
  if (row.atoms !== null) change.atoms = Number(row.atoms);
  // AG12: of an agent's change, the user it acted for, and who allowed it.
  if (row.for_user != null) change.for = row.for_user;
  if (row.allowed_by != null) change.allowed_by = row.allowed_by;
  return change;
}

function normalizeRow(row: Row): Row {
  return {
    ...row,
    system: Number(row.system),
    revision: Number(row.revision),
  };
}

function normalizePlace(row: Place): Place {
  return {
    ...row,
    system: Number(row.system),
  };
}

/**
 * ST5, ST19 (#309): recomputes `atom.sort_key` for every row in bounded `id` batches without
 * holding all names in memory, then stamps `store['sorting'] = SORTING`. Runs inside the caller's
 * write transaction under `STORE_WRITE_LOCK`.
 */
export async function backfillSortKeysPg(pg: TransactionSQL, batchSize = 2_000): Promise<void> {
  let lastId = "";
  for (;;) {
    const batch = await pg<{ id: string; name: string }[]>`
      SELECT id, name FROM atom WHERE id > ${lastId} ORDER BY id ASC LIMIT ${batchSize}
    `;
    if (batch.length === 0) break;
    const ids = batch.map(r => r.id);
    const keys = batch.map(r => sortKey(r.name));
    await pg`
      UPDATE atom AS a
      SET sort_key = v.sort_key
      FROM UNNEST(${pg.array(ids, "TEXT")}::text[], ${pg.array(keys, "TEXT")}::text[]) AS v(id, sort_key)
      WHERE a.id = v.id AND a.sort_key IS DISTINCT FROM v.sort_key
    `;
    lastId = batch[batch.length - 1]!.id;
    if (batch.length < batchSize) break;
  }
  await pg`
    INSERT INTO store (name, value) VALUES ('sorting', ${SORTING})
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
  `;
}

function unindexedFoldersFromPgStoreValue(raw: string | undefined): string[] {
  if (raw === undefined || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
  if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { folders?: unknown }).folders)) {
    return (parsed as { folders: unknown[] }).folders.filter((v): v is string => typeof v === "string");
  }
  return [];
}

/**
 * GR8 (Format 20): populates `atom_tag` from existing indexed Markdown notes' `doc.fields.tags`
 * in bounded per-type keyset batches (using `atom_ix_type_at`, filtering `doc` for `"tags"`, and
 * capping loaded `doc` bytes per sub-batch at `SWEEP_TEXT_BYTES`) under `STORE_WRITE_LOCK`.
 */
export async function backfillTagsPg(pg: TransactionSQL, batchSize = 200): Promise<void> {
  const [typesRoot] = await pg<{ id: string }[]>`SELECT id FROM atom WHERE urn = 'types'`;
  const typeRows = typesRoot
    ? await pg<{ name: string; doc: string }[]>`
        SELECT name, doc FROM atom WHERE parent_id = ${typesRoot.id} AND type = 'atom.type'
      `
    : [];
  const markdownTypes = markdownTypesFromTypeRows(typeRows);
  const [nameIndexRow] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
  const folderUrns = unindexedFoldersFromPgStoreValue(nameIndexRow?.value);
  const unindexedPaths: string[] = [];
  if (folderUrns.length > 0) {
    const pathRows = await pg<{ path: string }[]>`
      SELECT path FROM atom WHERE urn = ANY(${pg.array(folderUrns, "TEXT")})
    `;
    for (const r of pathRows) unindexedPaths.push(r.path);
  }
  const flushIds = async (ids: string[]) => {
    if (ids.length === 0) return;
    const docRows = await pg<{ id: string; doc: string }[]>`
      SELECT id, doc FROM atom WHERE id = ANY(${pg.array(ids, "TEXT")})
    `;
    const atomIds: string[] = [];
    const tagKeys: string[] = [];
    const displays: string[] = [];
    for (const row of docRows) {
      for (const tag of extractFrontmatterTagsFromDocJson(row.doc)) {
        atomIds.push(row.id);
        tagKeys.push(tag.tag_key);
        displays.push(tag.display);
      }
    }
    if (atomIds.length > 0) {
      await pg`
        INSERT INTO atom_tag (atom_id, tag_key, display, source)
        SELECT v.atom_id, v.tag_key, v.display, 'frontmatter'
        FROM UNNEST(
          ${pg.array(atomIds, "TEXT")}::text[],
          ${pg.array(tagKeys, "TEXT")}::text[],
          ${pg.array(displays, "TEXT")}::text[]
        ) AS v(atom_id, tag_key, display)
        ON CONFLICT (atom_id, tag_key, source) DO UPDATE SET display = EXCLUDED.display
      `;
    }
  };
  for (const typeName of [...markdownTypes].sort()) {
    let lastAt = "";
    let lastId = "";
    for (;;) {
      const batch = await pg<{ id: string; path: string; updated_at: string; doc_bytes: number }[]>`
        SELECT id, path, updated_at, octet_length(doc)::int AS doc_bytes
        FROM atom
        WHERE type = ${typeName}
          AND (updated_at COLLATE "C", id COLLATE "C") > (${lastAt}::text COLLATE "C", ${lastId}::text COLLATE "C")
          AND strpos(doc, '"tags"') > 0
        ORDER BY updated_at COLLATE "C" ASC, id COLLATE "C" ASC
        LIMIT ${batchSize}
      `;
      if (batch.length === 0) break;
      let chunkIds: string[] = [];
      let chunkBytes = 0;
      for (const row of batch) {
        lastAt = row.updated_at;
        lastId = row.id;
        if (unindexedPaths.some(p => row.path === p || row.path.startsWith(`${p}/`))) continue;
        const size = Number(row.doc_bytes);
        if (chunkIds.length > 0 && chunkBytes + size > SWEEP_TEXT_BYTES) {
          await flushIds(chunkIds);
          chunkIds = [];
          chunkBytes = 0;
        }
        chunkIds.push(row.id);
        chunkBytes += size;
      }
      await flushIds(chunkIds);
      if (batch.length < batchSize) break;
    }
  }
}

function waitOfPg(wait: number | undefined): number {
  if (wait === undefined) return DEFAULT_WAIT_MS;
  if (typeof wait !== "number" || Number.isNaN(wait) || wait < 0) {
    throw new AtomError("input.invalid", "wait: milliseconds, zero or more, or Infinity");
  }
  if (wait === Infinity) return Infinity;
  return Math.min(Math.trunc(wait), LONGEST_WAIT_MS);
}

/**
 * CL1–CL5, CL9, CL10: PostgreSQL 16+ `Kernel` implementation on `Bun.SQL`.
 */
export class PostgresKernel implements Kernel {
  readonly kind = "postgres" as const;
  readonly copy: string | null = null;
  readonly ephemeral: EphemeralBackend;
  readonly processState: ProcessStateBackend;
  readonly agentRate: AgentRateBackend;

  readonly #sql: SQL;
  readonly #format: number;
  readonly #durability: "full" | "normal";
  readonly #waitMs: number;
  readonly #remembers: number;
  readonly #marks: Marks;
  readonly #upgradeSeconds: number;
  readonly #als = new AsyncLocalStorage<PgTxContext>();
  readonly #onCommit = new Set<(paths: readonly string[]) => void>();
  readonly #onTypeChange = new Set<() => void>();
  readonly #onLinkWake = new Set<(keys: readonly string[]) => void>();
  readonly #onLinkPending = new Set<() => void>();
  readonly #onLinkSweepNeeded = new Set<() => void>();
  readonly #onVecQueued = new Set<() => void>();
  readonly storeKind = "postgres" as const;

  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;
  #activeTx = 0;
  #unindexed: readonly string[] = [];
  #listRead: { text: string | null; list: readonly string[] } = { text: null, list: [] };
  #sweepCursor: PgSweepCursor | null = null;

  private constructor(
    sql: SQL,
    format: number,
    durability: "full" | "normal",
    waitMs: number,
    kept: number,
    marks: Marks,
    unindexed: readonly string[],
    upgradeSeconds: number,
  ) {
    this.#sql = sql;
    this.#format = format;
    this.#durability = durability;
    this.#waitMs = waitMs;
    this.#remembers = kept;
    this.#marks = marks;
    this.#unindexed = unindexed;
    this.#upgradeSeconds = upgradeSeconds;
    this.ephemeral = this.#makeEphemeralBackend();
    this.processState = this.#makeProcessStateBackend();
    this.agentRate = this.#makeAgentRateBackend();
  }

  /**
   * CL1, CL2, CL5: opens a PostgreSQL 16+ UTF-8 store, verifies version & encoding read-only,
   * initializes or checks format under `UPGRADE_LOCK_KEY` -> `STORE_WRITE_LOCK`, enforces
   * `AVIOOS_UPGRADE_COPY` on non-empty older-format stores, settles derived tables/indexes/marks,
   * and returns a ready `PostgresKernel`.
   */
  static async open(url: string, options: StoreOptions = {}): Promise<PostgresKernel> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new AtomError("input.invalid", "options: an object, or nothing");
    }
    if (options.durability !== undefined && options.durability !== "full" && options.durability !== "normal") {
      throw new AtomError("input.invalid", "durability: full or normal");
    }
    const durability = options.durability ?? "full";
    const waitMs = waitOfPg(options.wait);
    const kept = options.plan?.kept ?? CHANGES_KEPT;
    if (!Number.isInteger(kept) || kept < 1) {
      throw new AtomError("input.invalid", "kept: a whole number, 1 or more");
    }
    const targetFormat = options.plan?.format ?? FORMAT;
    const upgradeSeconds = options.upgradeSeconds ?? DEFAULT_UPGRADE_SECONDS;
    if (!Number.isInteger(upgradeSeconds) || upgradeSeconds < 1 || upgradeSeconds > 3600) {
      throw new AtomError("input.invalid", "upgradeSeconds: a whole number from 1 to 3600");
    }
    const upgradeCopy = options.upgradeCopy ?? null;
    if (upgradeCopy !== null && (!Number.isInteger(upgradeCopy) || upgradeCopy < 1)) {
      throw new AtomError("input.invalid", "upgradeCopy: a whole number, 1 or more");
    }

    if (options.poolMax !== undefined && (!Number.isInteger(options.poolMax) || options.poolMax < 1 || options.poolMax > 200)) {
      throw new AtomError("input.invalid", "poolMax: a whole number from 1 to 200");
    }
    const connectOpts = parsePostgresUrl(url, { max: Math.max(options.poolMax ?? 10, 4) });
    const sql = createPostgresSql(connectOpts);

    try {
      // CL2: probe PostgreSQL version (>= 16) and server_encoding (UTF8) read-only before any write.
      let verNum = 0;
      let encoding = "";
      try {
        const [probe] = await sql<{ ver: string; enc: string }[]>`
          SELECT current_setting('server_version_num') AS ver, current_setting('server_encoding') AS enc
        `;
        verNum = Number(probe?.ver ?? 0);
        encoding = probe?.enc ?? "";
      } catch (error) {
        throw nameOf(error, "postgres");
      }
      if (!Number.isFinite(verNum) || verNum < MIN_PG_VERSION_NUM) {
        throw new AtomError("store.unsupported", `PostgreSQL 16 or later is required (found server_version_num ${verNum})`);
      }
      if (encoding.toUpperCase() !== "UTF8") {
        throw new AtomError("store.unsupported", `PostgreSQL server_encoding must be UTF8 (found ${encoding || "unknown"})`);
      }

      // CL5: serialize initialization, format upgrades, and `#settleNames()` search rebuilds across
      // replicas under `UPGRADE_LOCK_KEY` (strict lock order: `UPGRADE_LOCK_KEY` -> `STORE_WRITE_LOCK`).
      return await PostgresKernel.#runUnderUpgradeLock(sql, upgradeSeconds, async () => {
        // Read-only schema check before writing anything.
        let atomReg: string | null = null;
        let storeReg: string | null = null;
        try {
          const [regs] = await sql<{ a: string | null; s: string | null }[]>`
            SELECT to_regclass('atom')::text AS a, to_regclass('store')::text AS s
          `;
          atomReg = regs?.a ?? null;
          storeReg = regs?.s ?? null;
        } catch (error) {
          throw nameOf(error, "postgres");
        }

        if ((atomReg === null) !== (storeReg === null)) {
          throw new AtomError("store.failed", "database has an incomplete or incompatible Atom schema");
        }

        const isBrandNew = atomReg === null && storeReg === null;
        if (isBrandNew) {
          let existingTables: { tablename: string }[];
          try {
            existingTables = await sql<{ tablename: string }[]>`
              SELECT tablename FROM pg_tables WHERE schemaname = current_schema()
            `;
          } catch (error) {
            throw nameOf(error, "postgres");
          }
          if (existingTables.length > 0) {
            throw new AtomError("store.failed", "PostgreSQL database contains existing non-Atom tables");
          }
        }
        let currentFormat: number | null = null;

        if (!isBrandNew) {
          let fmtRow: { value: string } | undefined;
          try {
            [fmtRow] = await sql<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
          } catch (error) {
            throw nameOf(error, "postgres");
          }
          if (!fmtRow || !/^[1-9]\d*$/.test(fmtRow.value)) {
            throw new AtomError("store.failed", "store has no valid format number");
          }
          currentFormat = Number(fmtRow.value);
          // ST4 / CL5: fail closed before any write if store is newer than this Atom.
          if (currentFormat > targetFormat) {
            throw tooNew(currentFormat, targetFormat);
          }

          if (currentFormat < targetFormat) {
            // CL5 / ST6 pre-upgrade copy guard: refuse unbacked upgrade on non-empty PostgreSQL store.
            let nonEmpty = false;
            try {
              const [hasAtom] = await sql`SELECT 1 FROM atom LIMIT 1`;
              const [hasChange] = await sql`SELECT 1 FROM change LIMIT 1`;
              const [hasMeta] = await sql`SELECT 1 FROM store WHERE name IN ('key_fingerprint', 'seed_revision') LIMIT 1`;
              nonEmpty = Boolean(hasAtom || hasChange || hasMeta);
            } catch (error) {
              throw nameOf(error, "postgres");
            }
            if (nonEmpty && upgradeCopy !== currentFormat) {
              throw new AtomError(
                "store.failed",
                `PostgreSQL store is at format ${currentFormat} (this Atom writes format ${targetFormat}); back up the database and set AVIOOS_UPGRADE_COPY=${currentFormat} to upgrade`,
              );
            }
          }
        }

        // Write initialization / format upgrade / derived tables & indexes under STORE_WRITE_LOCK.
        let resolvedMarkKey = "";
        try {
          await sql.begin(async pgTx => {
            await pgTx`SELECT set_config('synchronous_commit', ${durability === "full" ? "on" : "off"}, true)`;
            await pgTx`SELECT pg_advisory_xact_lock(${STORE_WRITE_LOCK})`;

            // Re-check format inside STORE_WRITE_LOCK so no concurrent writer raced ahead.
            if (!isBrandNew) {
              const [recheck] = await pgTx<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
              if (!recheck || !/^[1-9]\d*$/.test(recheck.value)) {
                throw new AtomError("store.failed", "store has no valid format number");
              }
              const liveFmt = Number(recheck.value);
              if (liveFmt > targetFormat) throw tooNew(liveFmt, targetFormat);
              currentFormat = liveFmt;
            }

            if (isBrandNew) {
              for (const ddl of PG_CORE_DDL) await pgTx.unsafe(ddl);
              for (const ddl of PG_OPERATIONAL_DDL) await pgTx.unsafe(ddl);
              for (const ddl of PG_INDEX_DDL) await pgTx.unsafe(ddl);
            } else if (currentFormat !== null && currentFormat < targetFormat) {
              // CL5, ST11: a step that changes a table waits for every reading of it (another replica's, an
              // ST8 export) and, while it waits, holds back every read of it on every replica. It waits no
              // longer than the upgrade's bound: past it the upgrade fails `store.busy` (55P03), the store
              // stays at its format, and the next start tries again.
              await pgTx`SELECT set_config('lock_timeout', ${`${upgradeSeconds * 1000}ms`}, true)`;
              // ST5, AG12, AG13: run format steps BEFORE operational DDL and derived indexes so new tables
              // (such as format 11's `agent_trail` and `agent_reads`) are created by their step and fail
              // loudly if a stray table already exists, then indexed idempotently.
              for (let step = currentFormat + 1; step <= targetFormat; step++) {
                for (const stmt of PG_STEPS[step] ?? []) await pgTx.unsafe(stmt);
                if (step === 16) {
                  await backfillSortKeysPg(pgTx);
                  await pgTx.unsafe(`ALTER TABLE atom ALTER COLUMN sort_key SET NOT NULL`);
                }
                if (step === 20) {
                  await backfillTagsPg(pgTx);
                }
              }
              if (options.plan?.steps) {
                for (let step = currentFormat + 1; step <= targetFormat; step++) {
                  const stmts = options.plan.steps[step];
                  if (stmts) {
                    for (const stmt of stmts) await pgTx.unsafe(stmt);
                  }
                }
              }
              for (const ddl of PG_OPERATIONAL_DDL) await pgTx.unsafe(ddl);
              for (const ddl of PG_INDEX_DDL) await pgTx.unsafe(ddl);
            } else {
              // Ensure derived operational tables and indexes exist idempotently (`ST3`, `CL5`).
              await pgTx`SELECT set_config('lock_timeout', ${`${upgradeSeconds * 1000}ms`}, true)`;
              for (const ddl of PG_OPERATIONAL_DDL) await pgTx.unsafe(ddl);
              for (const ddl of PG_INDEX_DDL) await pgTx.unsafe(ddl);
            }

            if (isBrandNew || (currentFormat !== null && currentFormat < targetFormat)) {
              await pgTx`
                INSERT INTO store (name, value) VALUES ('format', ${String(targetFormat)})
                ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
              `;
              await pgTx`
                INSERT INTO store (name, value) VALUES ('change_last', '0')
                ON CONFLICT (name) DO NOTHING
              `;
              await pgTx`
                INSERT INTO store (name, value) VALUES ('text_seq', '0')
                ON CONFLICT (name) DO NOTHING
              `;
              if (isBrandNew) {
                await pgTx`
                  INSERT INTO store (name, value) VALUES ('sorting', ${SORTING})
                  ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
                `;
              }
            }

            // Ensure mark_key exists (`ST3`).
            const [existingKey] = await pgTx<{ value: string }[]>`SELECT value FROM store WHERE name = 'mark_key'`;
            if (existingKey) {
              resolvedMarkKey = existingKey.value;
            } else {
              resolvedMarkKey = newKey();
              await pgTx`INSERT INTO store (name, value) VALUES ('mark_key', ${resolvedMarkKey})`;
            }
          });
        } catch (error) {
          throw nameOf(error, "postgres");
        }

        const marks = new Marks(resolvedMarkKey);
        const kernel = new PostgresKernel(sql, targetFormat, durability, waitMs, kept, marks, [], upgradeSeconds);
        await kernel.#settleSortingPg();
        await kernel.#settleNames(options.unindexed);
        return kernel;
      });
    } catch (error) {
      try {
        await sql.close();
      } catch {
        // Ignore close error on failed open.
      }
      throw error;
    }
  }

  /** CL5: reserves a dedicated connection and holds session advisory lock `UPGRADE_LOCK_KEY` for `work()`. */
  static async #runUnderUpgradeLock<T>(sql: SQL, seconds: number, work: () => Promise<T>): Promise<T> {
    let reserved: ReservedSQL;
    try {
      reserved = await sql.reserve();
    } catch (error) {
      throw nameOf(error, "postgres");
    }
    let locked = false;
    let closeOnExit = false;
    try {
      const timeoutMs = seconds * 1000;
      try {
        await reserved`SELECT set_config('statement_timeout', ${`${timeoutMs}ms`}, false)`;
        await reserved`SELECT pg_advisory_lock(${UPGRADE_LOCK_KEY})`;
        locked = true;
      } catch (error) {
        closeOnExit = true;
        throw nameOf(error, "postgres");
      }
      try {
        await reserved`SELECT set_config('statement_timeout', '0', false)`;
      } catch (error) {
        closeOnExit = true;
        throw nameOf(error, "postgres");
      }
      return await work();
    } catch (error) {
      closeOnExit = true;
      throw error;
    } finally {
      if (closeOnExit) {
        // CL5: error paths call `reserved.close()` so PostgreSQL drops the session lock immediately.
        try {
          await reserved.close();
        } catch {
          // Ignore close error.
        }
      } else {
        try {
          if (locked) await reserved`SELECT pg_advisory_unlock(${UPGRADE_LOCK_KEY})`;
          await reserved.release();
        } catch {
          try {
            await reserved.close();
          } catch {
            // Ignore close error.
          }
        }
      }
    }
  }

  /** CL5: runs server startup work (seed, key fingerprint, setup code, seed upgrades) under `UPGRADE_LOCK_KEY`. */
  async withUpgradeLock<T>(work: () => Promise<T>, options?: { seconds?: number }): Promise<T> {
    if (this.#isClosed) throw new AtomError("store.closed");
    const seconds = options?.seconds ?? this.#upgradeSeconds;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      throw new AtomError("input.invalid", "seconds: a whole number from 1 to 3600");
    }
    return await PostgresKernel.#runUnderUpgradeLock(this.#sql, seconds, work);
  }

  /** CL14: fast read-only probe confirming PostgreSQL answers and `format <= this.#format`. */
  async ping(): Promise<boolean> {
    if (this.#isClosed) return false;
    try {
      const [row] = await this.#sql<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
      if (!row) return false;
      const live = Number(row.value);
      return Number.isInteger(live) && live <= this.#format;
    } catch {
      return false;
    }
  }

  /** SQLite-only diagnostic pragma; unsupported on PostgreSQL. */
  pragma(_name: "synchronous" | "fullfsync" | "journal_mode" | "user_version" | "busy_timeout"): unknown {
    throw new AtomError("store.unsupported", "pragma is only available on SQLite stores");
  }

  onCommit(listener: (paths: readonly string[]) => void): () => void {
    this.#onCommit.add(listener);
    return () => {
      this.#onCommit.delete(listener);
    };
  }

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

  onVecQueued(listener: () => void): () => void {
    this.#onVecQueued.add(listener);
    return () => {
      this.#onVecQueued.delete(listener);
    };
  }

  transaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T> {
    return this.#runTransaction(work, by, false, undefined);
  }

  tryTransaction<T>(work: (tx: WriteTx) => T | Promise<T>, by?: Asked): Promise<T> {
    return this.#runTransaction(work, by, true, undefined);
  }

  reading<T>(work: (tx: ReadTx) => T | Promise<T>): Promise<T> {
    return this.#runReading(work, undefined);
  }

  // ---- Public Kernel operations (delegate via active tx or standalone tx) ----

  create(atom: NewAtom, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, (pg, ws) => this.#createPg(pg, ws, atom, by));
  }

  get(id: Id): Promise<Atom | null> {
    return this.#readOp(undefined, pg => this.#getPg(pg, id));
  }

  getMany(ids: readonly Id[]): Promise<Atom[]> {
    return this.#readOp(undefined, pg => this.#getManyPg(pg, ids));
  }

  child(parent_id: Id | null, name: string): Promise<Atom | null> {
    return this.#readOp(undefined, pg => this.#childPg(pg, parent_id, name));
  }

  children(parent_id: Id | null, page?: PageRequest): Promise<Page> {
    return this.#readOp(undefined, pg => this.#childrenPg(pg, parent_id, page));
  }

  subtree(id: Id, page?: PageRequest): Promise<Page> {
    return this.#readOp(undefined, pg => this.#subtreePg(pg, id, page));
  }

  byUrn(urn: string): Promise<Atom | null> {
    return this.#readOp(undefined, pg => this.#byUrnPg(pg, urn));
  }

  update(id: Id, change: AtomChange, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, (pg, ws) => this.#updatePg(pg, ws, id, change, by));
  }

  move(id: Id, parent_id: Id | null, by?: Asked): Promise<Atom> {
    return this.#writeOp(undefined, (pg, ws) => this.#movePg(pg, ws, id, parent_id, by));
  }

  remove(id: Id, by?: Asked): Promise<number> {
    return this.#writeOp(undefined, (pg, ws) => this.#removePg(pg, ws, id, by));
  }

  changes(after?: number, limit?: number): Promise<Changes> {
    return this.#changesOp(undefined, after, limit);
  }

  governing(atom_id: Id): Promise<Id | null> {
    return this.#readOp(undefined, pg => this.#governingPublicPg(pg, atom_id));
  }

  listedBelow(atom_id: Id, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, pg => this.#listedBelowPg(pg, atom_id, limit));
  }

  ofTypeAtLeast(type: string, n: number): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#ofTypeAtLeastPg(pg, type, n));
  }

  childrenOfTypeAtLeast(parent_id: Id | null, type: string, n: number): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#childrenOfTypeAtLeastPg(pg, parent_id, type, n));
  }

  typesOfChildren(parent_id: Id | null, limit: number): Promise<string[]> {
    return this.#readOp(undefined, pg => this.#typesOfChildrenPg(pg, parent_id, limit));
  }

  namesOfChildren(parent_id: Id | null, limit: number, after?: string): Promise<string[]> {
    return this.#readOp(undefined, pg => this.#namesOfChildrenPg(pg, parent_id, limit, after));
  }

  keyFingerprint(): Promise<string | null> {
    return this.#readOp(undefined, pg => this.#keyFingerprintPg(pg));
  }

  setKeyFingerprint(fingerprint: string): Promise<void> {
    return this.#writeOp(undefined, pg => this.#setKeyFingerprintPg(pg, fingerprint));
  }

  seedRevision(): Promise<number | null> {
    return this.#readOp(undefined, pg => this.#seedRevisionPg(pg));
  }

  setSeedRevision(revision: number): Promise<void> {
    return this.#writeOp(undefined, pg => this.#setSeedRevisionPg(pg, revision));
  }

  can(user_id: Id, permission: string, atom_id: Id): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#canPg(pg, user_id, permission, atom_id));
  }

  canMany(user_id: Id, permissions: readonly string[], atom_ids: readonly Id[]): Promise<Map<Id, ReadonlySet<string>>> {
    return this.#readOp(undefined, pg => this.#canManyPg(pg, user_id, permissions, atom_ids));
  }

  canBudgeted(
    user_id: Id,
    permission: string,
    atom_id: Id,
    asking: { left: number },
    cache?: Map<string, boolean>,
  ): Promise<boolean | null> {
    return this.#readOp(undefined, pg => this.#canBudgetedPg(pg, user_id, permission, atom_id, asking, cache));
  }

  place(id: Id): Promise<Place | null> {
    return this.#readOp(undefined, pg => this.#placePg(pg, id));
  }

  places(ids: readonly Id[]): Promise<Map<Id, Place>> {
    return this.#readOp(undefined, pg => this.#placesPg(pg, ids));
  }

  placeByUrn(urn: string): Promise<Place | null> {
    return this.#readOp(undefined, pg => this.#placeByUrnPg(pg, urn));
  }

  childPlace(parent_id: Id | null, name: string): Promise<Place | null> {
    return this.#readOp(undefined, pg => this.#childPlacePg(pg, parent_id, name));
  }

  placesOfChildren(parent_id: Id | null, limit: number, after?: string, options?: { order?: "name" | "sort" }): Promise<Place[]> {
    return this.#readOp(undefined, pg => this.#placesOfChildrenPg(pg, parent_id, limit, after, options));
  }

  scanPlacesAs(user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions): Promise<ScanPlacesResult> {
    return this.#readOp(undefined, pg => this.#scanPlacesAsPg(pg, user_id, root_id, options));
  }

  subtreeSummary(id: Id, limit?: number): Promise<SubtreeSummary | null> {
    return this.#readOp(undefined, pg => this.#subtreeSummaryPg(pg, id, limit));
  }

  agentTrailUsage(ownerId: Id, nowMs: number, limits?: AgentTrailLimits): Promise<AgentTrailUsage> {
    return this.#readOp(undefined, pg => this.#agentTrailUsagePg(pg, ownerId, nowMs, limits));
  }

  listAgentTrail(agentId: Id, nowMs: number, options?: { afterSeq?: number; limit?: number }): Promise<{ entries: AgentTrailEntry[]; nextSeq: number | null }> {
    return this.#readOp(undefined, pg => this.#listAgentTrailPg(pg, agentId, nowMs, options));
  }

  listOwnerAgentTrailSince(ownerId: Id, sinceMs: number, nowMs: number, limit?: number): Promise<{ entries: AgentTrailLightEntry[]; truncated: boolean }> {
    return this.#readOp(undefined, pg => this.#listOwnerAgentTrailSincePg(pg, ownerId, sinceMs, nowMs, limit));
  }

  getAgentTrailEntry(agentId: Id, seq: number, nowMs: number): Promise<AgentTrailEntry | null> {
    return this.#readOp(undefined, pg => this.#getAgentTrailEntryPg(pg, agentId, seq, nowMs));
  }

  countAgentTrailRevisions(agentId: Id, atomId: Id, afterRevision: number, upToRevision: number): Promise<number> {
    return this.#readOp(undefined, pg => this.#countAgentTrailRevisionsPg(pg, agentId, atomId, afterRevision, upToRevision));
  }

  agentTrailCountsByAgent(ownerId: Id | null, nowMs: number): Promise<Map<Id, { count: number; lastAt: string | null }>> {
    return this.#readOp(undefined, pg => this.#agentTrailCountsByAgentPg(pg, ownerId, nowMs));
  }

  listAgentReads(agentId: Id, cutoffDay: string): Promise<AgentReadDay[]> {
    return this.#readOp(undefined, pg => this.#listAgentReadsPg(pg, agentId, cutoffDay));
  }

  agentReadTotalsByAgent(ownerId: Id | null, cutoffDay: string): Promise<Map<Id, number>> {
    return this.#readOp(undefined, pg => this.#agentReadTotalsByAgentPg(pg, ownerId, cutoffDay));
  }

  recordAgentTrail(entry: AgentTrailInput, limits?: AgentTrailLimits): Promise<number> {
    return this.#writeOp(undefined, pg => this.#recordAgentTrailPg(pg, entry, limits));
  }

  deleteAgentTrailAndReads(filter: { agentId: Id } | { ownerId: Id }): Promise<void> {
    return this.#writeOp(undefined, pg => this.#deleteAgentTrailAndReadsPg(pg, filter));
  }

  subtreeBinStats(atomId: Id, maxAtoms: number, maxBytes: number): Promise<SubtreeBinStats | null> {
    return this.#readOp(undefined, pg => this.#subtreeBinStatsPg(pg, atomId, maxAtoms, maxBytes));
  }

  getBinEntry(binId: Id, nowMs: number): Promise<BinEntry | null> {
    return this.#readOp(undefined, pg => this.#getBinEntryPg(pg, binId, nowMs));
  }

  listBin(ownerId: Id | null, nowMs: number, page?: PageRequest): Promise<{ entries: BinEntry[]; next: string | null }> {
    return this.#readOp(undefined, pg => this.#listBinPg(pg, ownerId, nowMs, page));
  }

  binAtoms(binId: Id): Promise<BinAtomRow[]> {
    return this.#readOp(undefined, pg => this.#binAtomsPg(pg, binId));
  }

  binGrants(binId: Id): Promise<BinGrantRow[]> {
    return this.#readOp(undefined, pg => this.#binGrantsPg(pg, binId));
  }

  binGrantSnapshot(listedAtomIds: readonly Id[]): Promise<BinGrantRow[]> {
    return this.#readOp(undefined, pg => this.#binGrantSnapshotPg(pg, listedAtomIds));
  }

  edgesFrom(fromIds: readonly Id[], kind?: EdgeKind): Promise<EdgeRow[]> {
    return this.#readOp(undefined, pg => this.#edgesFromPg(pg, fromIds, kind));
  }

  atomPlacesMeta(ids: readonly Id[]): Promise<Map<Id, PlaceMeta>> {
    return this.#readOp(undefined, pg => this.#atomPlacesMetaPg(pg, ids));
  }

  edgesFromBounded(fromId: Id, limit: number, kinds?: readonly EdgeKind[]): Promise<EdgeRow[]> {
    return this.#readOp(undefined, pg => this.#edgesFromBoundedPg(pg, fromId, limit, kinds));
  }

  backlinkFromIdsPage(toId: Id, kind: EdgeKind, afterFromId: string, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, pg => this.#backlinkFromIdsPagePg(pg, toId, kind, afterFromId, limit));
  }

  supersedesIncomingBatch(targetIds: readonly Id[], capPerTarget = 64, capTotal = 2_000): Promise<SupersedesIncomingBatch> {
    return this.#readOp(undefined, pg => supersedesIncomingBatchPg(pg, targetIds, capPerTarget, capTotal));
  }

  supersedesOutgoingPairs(fromIds: readonly Id[], toIds: readonly Id[]): Promise<Set<string>> {
    return this.#readOp(undefined, pg => supersedesOutgoingPairsPg(pg, fromIds, toIds));
  }

  tagsOfAtom(atomId: Id): Promise<Array<{ tag_key: string; display: string; source: TagSource }>> {
    return this.#readOp(undefined, pg => this.#tagsOfAtomPg(pg, atomId));
  }

  tagsOfAtoms(atomIds: readonly Id[]): Promise<AtomTagRow[]> {
    return this.#readOp(undefined, pg => this.#tagsOfAtomsPg(pg, atomIds));
  }

  tagAtomIdsPage(tagKey: string, afterAtomId: string, limit: number, afterSource?: string): Promise<Array<{ atom_id: Id; display: string; source: TagSource }>> {
    return this.#readOp(undefined, pg => this.#tagAtomIdsPagePg(pg, tagKey, afterAtomId, limit, afterSource));
  }

  tagKeyPage(opts: { prefix?: string; afterKey: string; afterAtomId: string; afterSource?: string; limit: number }): Promise<AtomTagRow[]> {
    return this.#readOp(undefined, pg => this.#tagKeyPagePg(pg, opts));
  }

  markdownTypeNames(): Promise<string[]> {
    return this.#readOp(undefined, pg => this.#markdownTypeNamesPg(pg));
  }

  atomIdsByTypesPage(types: readonly string[], afterId: string, limit: number): Promise<Id[]> {
    return this.#readOp(undefined, pg => this.#atomIdsByTypesPagePg(pg, types, afterId, limit));
  }

  pendingLinksFrom(fromIds: readonly Id[]): Promise<PendingLinkRow[]> {
    return this.#readOp(undefined, pg => this.#pendingLinksFromPg(pg, fromIds));
  }

  pendingLinksExist(pairs: readonly { from_id: Id; key: string }[]): Promise<Set<string>> {
    return this.#readOp(undefined, pg => this.#pendingLinksExistPg(pg, pairs));
  }

  binLinks(binId: Id): Promise<BinLinkRow[]> {
    return this.#readOp(undefined, pg => this.#binLinksPg(pg, binId));
  }

  placesByUrn(urns: readonly string[]): Promise<Map<string, Place>> {
    return this.#readOp(undefined, pg => this.#placesByUrnPg(pg, urns));
  }

  childrenByExactNames(pairs: readonly { parent_id: Id | null; name: string }[]): Promise<Place[]> {
    return this.#readOp(undefined, pg => this.#childrenByExactNamesPg(pg, pairs));
  }

  unindexedIds(): Promise<ReadonlySet<Id>> {
    return this.#readOp(undefined, pg => this.#unindexedIdsPg(pg));
  }

  childrenByFoldedKeys(parentIds: readonly (Id | null)[], foldedKeys: readonly string[], perKeyLimit: number): Promise<FoldedLookupResult> {
    return this.#readOp(undefined, pg => this.#childrenByFoldedKeysPg(pg, parentIds, foldedKeys, perKeyLimit));
  }

  atomsByFoldedKeys(foldedKeys: readonly string[], perKeyLimit: number, totalLimit: number): Promise<FoldedLookupResult> {
    return this.#readOp(undefined, pg => this.#atomsByFoldedKeysPg(pg, foldedKeys, perKeyLimit, totalLimit));
  }

  childrenPlacesBounded(parentIds: readonly (Id | null)[], perParentLimit: number, totalLimit: number): Promise<FolderScanResult> {
    return this.#readOp(undefined, pg => this.#childrenPlacesBoundedPg(pg, parentIds, perParentLimit, totalLimit));
  }

  textAuthorsByIds(ids: readonly Id[]): Promise<Map<Id, AtomTextAuthorRow>> {
    return this.#readOp(undefined, pg => this.#textAuthorsByIdsPg(pg, ids));
  }

  hasLinkWake(skipKeys?: ReadonlySet<string>): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#hasLinkWakePg(pg, skipKeys));
  }

  pendingLinksForKey(key: string, afterFromId: string, limit: number): Promise<{ from_id: Id; doc_bytes: number }[]> {
    return this.#readOp(undefined, pg => this.#pendingLinksForKeyPg(pg, key, afterFromId, limit));
  }

  linkWakeCursor(afterKey: string, skipKeys?: ReadonlySet<string>): Promise<{ key: string; after_from_id: string } | null> {
    return this.#readOp(undefined, pg => this.#linkWakeCursorPg(pg, afterKey, skipKeys));
  }

  linkSweepState(): Promise<LinkSweepState> {
    return this.#readOp(undefined, pg => this.#linkSweepStatePg(pg));
  }

  atomsForLinkSweep(afterId: string, limit: number): Promise<{ id: Id; doc_bytes: number }[]> {
    return this.#readOp(undefined, pg => this.#atomsForLinkSweepPg(pg, afterId, limit));
  }

  hasPendingLinks(): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#hasPendingLinksPg(pg));
  }

  pendingLinksPage(afterFromId: string, afterKey: string, limit: number): Promise<{ from_id: Id; key: string; doc_bytes: number }[]> {
    return this.#readOp(undefined, pg => this.#pendingLinksPagePg(pg, afterFromId, afterKey, limit));
  }

  existingFoldedNameKeys(foldedKeys: readonly string[]): Promise<Set<string>> {
    return this.#readOp(undefined, pg => this.#existingFoldedNameKeysPg(pg, foldedKeys));
  }

  applyEdgeDiff(diff: EdgeDiff): Promise<void> {
    return this.#writeOp(undefined, (pg, ws) => this.#applyEdgeDiffPg(pg, ws, diff));
  }

  applyBulkEdgeOps(ops: BulkEdgeOps): Promise<void> {
    return this.#writeOp(undefined, (pg, ws) => this.#applyBulkEdgeOpsPg(pg, ws, ops));
  }

  enqueueLinkWakes(keys: readonly string[]): Promise<number> {
    return this.#writeOp(undefined, (pg, ws) => this.#enqueueLinkWakesPg(pg, ws, keys));
  }

  finishLinkWake(key: string, afterFromId: string, done: boolean): Promise<void> {
    return this.#writeOp(undefined, pg => this.#finishLinkWakePg(pg, key, afterFromId, done));
  }

  setLinkSweepState(patch: { parser?: string; cursor?: string; dailyAt?: number; dailyCursor?: string }): Promise<void> {
    return this.#writeOp(undefined, pg => this.#setLinkSweepStatePg(pg, patch));
  }

  backfillTextAuthors(rows: readonly { id: Id; text_by: string; text_via: string | null }[]): Promise<void> {
    return this.#writeOp(undefined, pg => this.#backfillTextAuthorsPg(pg, rows));
  }

  markLinkSweepNeeded(): Promise<void> {
    return this.#writeOp(undefined, (pg, ws) => this.#markLinkSweepNeededPg(pg, ws));
  }

  binIdsTaken(binId: Id): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#binIdsTakenPg(pg, binId));
  }

  binUsage(ownerId: Id | null, nowMs: number): Promise<{ entries: number; bytes: number }> {
    return this.#readOp(undefined, pg => this.#binUsagePg(pg, ownerId, nowMs));
  }

  binAtomIds(ownerIds: readonly (Id | null)[], atomIds: readonly Id[], nowMs: number): Promise<ReadonlySet<Id>> {
    return this.#readOp(undefined, pg => this.#binAtomIdsPg(pg, ownerIds, atomIds, nowMs));
  }

  getDraft(userId: Id, atomId: Id, app?: string): Promise<DraftEntry | null> {
    return this.#readOp(undefined, pg => this.#getDraftPg(pg, userId, atomId, app));
  }

  listDraftMetas(userId: Id, limit?: number): Promise<DraftMeta[]> {
    return this.#readOp(undefined, pg => this.#listDraftMetasPg(pg, userId, limit));
  }

  listOpened(userId: Id, limit?: number): Promise<OpenedEntry[]> {
    return this.#readOp(undefined, pg => this.#listOpenedPg(pg, userId, limit));
  }

  purgeExpiredBinStep(nowMs: number, limits?: BinPurgeLimits): Promise<BinPurgeResult> {
    return this.#writeOp(undefined, pg => this.#purgeExpiredBinStepPg(pg, nowMs, limits));
  }

  moveToBin(input: MoveToBinInput): Promise<{ removed: number; binId: Id }> {
    return this.#writeOp(undefined, (pg, ws) => this.#moveToBinPg(pg, ws, input));
  }

  deleteBinEntry(binId: Id, ownerId: Id | null, nowMs: number): Promise<boolean> {
    return this.#writeOp(undefined, pg => this.#deleteBinEntryPg(pg, binId, ownerId, nowMs));
  }

  emptyBinStep(ownerId: Id | null, nowMs: number, limits?: BinPurgeLimits): Promise<{ removedEntries: number; more: boolean }> {
    return this.#writeOp(undefined, pg => this.#emptyBinStepPg(pg, ownerId, nowMs, limits));
  }

  transferBinToAdmin(removedUserId: Id): Promise<number> {
    return this.#writeOp(undefined, pg => this.#transferBinToAdminPg(pg, removedUserId));
  }

  clearUserDraftsAndOpened(userId: Id): Promise<void> {
    return this.#writeOp(undefined, pg => this.#clearUserDraftsAndOpenedPg(pg, userId));
  }

  insertBulkSubtree(input: BulkSubtreeInsertInput): Promise<Atom> {
    return this.#writeOp(undefined, (pg, ws) => this.#insertBulkSubtreePg(pg, ws, input));
  }

  /** #297: saves a draft OUTSIDE `STORE_WRITE_LOCK` (uses a per-user advisory lock for the 50-draft cap). */
  async putDraft(entry: DraftEntry): Promise<void> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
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
    this.#activeTx++;
    try {
      await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        await pg`SELECT pg_advisory_xact_lock(hashtext('draft:' || ${uid}))`;
        const [existing] = await pg<{ one: number }[]>`
          SELECT 1 AS one FROM draft WHERE user_id = ${uid} AND atom_id = ${aid} AND app = ${app}
        `;
        if (!existing) {
          const [cnt] = await pg<{ n: number | string }[]>`
            SELECT count(*)::int AS n FROM draft WHERE user_id = ${uid}
          `;
          if (Number(cnt?.n ?? 0) >= DRAFT_MAX_PER_USER) throw new AtomError("draft.full");
        }
        await pg`
          INSERT INTO draft (user_id, atom_id, app, revision, base, text, at)
          VALUES (${uid}, ${aid}, ${app}, ${entry.revision}, ${base}, ${entry.text}, ${entry.at})
          ON CONFLICT (user_id, atom_id, app) DO UPDATE
          SET revision = EXCLUDED.revision, base = EXCLUDED.base, text = EXCLUDED.text, at = EXCLUDED.at
        `;
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  /** #297: deletes a draft OUTSIDE `STORE_WRITE_LOCK`. */
  async deleteDraft(userId: Id, atomId: Id, app?: string): Promise<boolean> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const appClean = app === undefined ? undefined : text(app, "app");
    this.#activeTx++;
    try {
      return await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        const rows =
          appClean !== undefined
            ? await pg<{ atom_id: string }[]>`
                DELETE FROM draft WHERE user_id = ${uid} AND atom_id = ${aid} AND app = ${appClean} RETURNING atom_id
              `
            : await pg<{ atom_id: string }[]>`
                DELETE FROM draft WHERE user_id = ${uid} AND atom_id = ${aid} RETURNING atom_id
              `;
        return rows.length > 0;
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  /** FL15: atomically deletes a matching draft or rebases a newer same-base draft after save (OUTSIDE `STORE_WRITE_LOCK`). */
  async reconcileDraftAfterSave(
    userId: Id,
    atomId: Id,
    app: string,
    savedText: string,
    prevBase: string | null,
    newRevision: number,
    newBase: string | null,
  ): Promise<"deleted" | "rebased" | "none"> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const appClean = text(app, "app");
    if (typeof savedText !== "string" || savedText.includes("\u0000") || !savedText.isWellFormed()) {
      throw new AtomError("input.invalid", "text");
    }
    const prevBaseClean = validateDraftBase(prevBase);
    const newBaseClean = validateDraftBase(newBase);
    if (!Number.isInteger(newRevision) || newRevision < 1) throw new AtomError("input.invalid", "revision");
    this.#activeTx++;
    try {
      return await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        await pg`SELECT pg_advisory_xact_lock(hashtext('draft:' || ${uid}))`;
        const deleted = await pg<{ atom_id: string }[]>`
          DELETE FROM draft
          WHERE user_id = ${uid} AND atom_id = ${aid} AND app = ${appClean} AND text = ${savedText}
          RETURNING atom_id
        `;
        if (deleted.length > 0) return "deleted";
        if (prevBaseClean !== null && newBaseClean !== null) {
          const updated = await pg<{ atom_id: string }[]>`
            UPDATE draft
            SET revision = ${newRevision}, base = ${newBaseClean}
            WHERE user_id = ${uid} AND atom_id = ${aid} AND app = ${appClean} AND base = ${prevBaseClean} AND text <> ${savedText}
            RETURNING atom_id
          `;
          if (updated.length > 0) return "rebased";
        }
        return "none";
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  /** #297: records recently opened atoms OUTSIDE `STORE_WRITE_LOCK`, pruning each user to the last 50 under a per-user advisory lock. */
  async recordOpened(entries: readonly OpenedEntry[]): Promise<void> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    if (entries.length === 0) return;
    const clean = entries.map(e => {
      if (!Number.isSafeInteger(e.at)) throw new AtomError("input.invalid", "at");
      return { userId: text(e.userId, "user_id"), atomId: text(e.atomId, "atom_id"), at: e.at };
    });
    const ordered = clean.sort((a, b) =>
      a.userId !== b.userId ? (a.userId < b.userId ? -1 : 1) : a.atomId < b.atomId ? -1 : a.atomId > b.atomId ? 1 : 0,
    );
    const touchedUsers = [...new Set(ordered.map(e => e.userId))];
    this.#activeTx++;
    try {
      await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        // Deterministic per-user lock order prevents 40P01 deadlocks and transient >50 counts under concurrent writes.
        for (const uid of touchedUsers) {
          await pg`SELECT pg_advisory_xact_lock(hashtext('opened:' || ${uid}))`;
        }
        for (const e of ordered) {
          // A50: FOR KEY SHARE serializes against concurrent atom/user deletion so an in-flight flush never resurrects a removed row.
          await pg`
            INSERT INTO opened (user_id, atom_id, at)
            SELECT ${e.userId}, ${e.atomId}, ${e.at}
            WHERE EXISTS (SELECT 1 FROM atom WHERE id = ${e.userId} AND type = 'atom.user' FOR KEY SHARE)
              AND EXISTS (SELECT 1 FROM atom WHERE id = ${e.atomId} FOR KEY SHARE)
            ON CONFLICT (user_id, atom_id) DO UPDATE SET at = GREATEST(opened.at, EXCLUDED.at)
          `;
        }
        for (const uid of touchedUsers) {
          await pg`
            DELETE FROM opened
            WHERE user_id = ${uid}
              AND atom_id NOT IN (
                SELECT atom_id FROM opened WHERE user_id = ${uid} ORDER BY at DESC, atom_id ASC LIMIT ${OPENED_MAX_PER_USER}
              )
          `;
        }
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  #vecHost(): PgVecHost {
    return {
      loadUnindexedPaths: async pg => {
        const listed = new Set(await this.#listedPg(pg));
        if (listed.size === 0) return { listed, paths: [] };
        const rows = await pg<{ path: string }[]>`SELECT path FROM atom WHERE urn = ANY(${pg.array([...listed], "TEXT")})`;
        return { listed, paths: rows.map(r => r.path) };
      },
      searchPathsOf: (pg, typeName) => this.#searchPathsOfPg(pg, typeName),
      newId,
    };
  }

  /** SM6, SM8b, SM9, SM10, SM12 (Format 19): reads `store['vec_*']` metadata outside `STORE_WRITE_LOCK`. */
  vecMeta(): Promise<VecConfigState> {
    return this.#readOp(undefined, pg => vecMetaPg(pg));
  }

  vecMeaningConfig(): Promise<VecMeaningConfig> {
    return this.#readOp(undefined, pg => vecMeaningConfigPg(pg));
  }

  /** SM9, SM12 (Format 19): sets or clears `store['vec_model']`, advancing monotonic `vec_gen` and resetting backfill cursor. */
  vecSetModel(model: VecModelState | null, options?: VecSetModelOptions): Promise<{ gen: number; seq: number }> {
    return this.#writeOp(undefined, async (pg, ws) => {
      const res = await vecSetModelPg(pg, model, options);
      ws.vecDim = model !== null ? model.dim : null;
      ws.vecGen = res.gen;
      if (model !== null) ws.vecQueued = true;
      return res;
    });
  }

  vecPatchDoorCalibration(expectedGen: number, doorMid: number | null, doorSpread: number | null): Promise<boolean> {
    if (!Number.isInteger(expectedGen) || expectedGen < 0) {
      throw new AtomError("input.invalid", "expectedGen must be a non-negative integer");
    }
    return this.#writeOp(undefined, async (pg, ws) => {
      const patched = await vecPatchDoorCalibrationPg(pg, expectedGen, doorMid, doorSpread);
      if (patched) ws.vecQueued = true;
      return patched;
    });
  }

  /** SM6 (Format 19): diffs and replaces one atom's `atom_vec` rows in <= 6 RTTs (deletes stale rows before inserts). */
  async vecWriteAtom(input: VecWriteAtomInput): Promise<VecWriteAtomResult> {
    const atomId = text(input.atomId, "atom_id");
    const token = text(input.token, "token");
    if (!Number.isInteger(input.gen) || input.gen < 0) {
      throw new AtomError("input.invalid", "gen must be a non-negative integer");
    }
    return await this.#writeOp(undefined, (pg, ws) =>
      vecWriteAtomPg(this.#vecHost(), pg, { vecDim: ws.vecDim, vecGen: ws.vecGen }, { ...input, token }, atomId),
    );
  }

  /** SM10 (Format 19): lean first-load slice selecting only `(atom_id, chunk_no, kind, vec)` outside `STORE_WRITE_LOCK`. */
  vecReadSlice(gen: number, after: VecSliceCursor | null, limit?: number): Promise<VecSlicePage> {
    if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
    const cursor = after === null ? null : { atomId: text(after.atomId, "atom_id"), chunkNo: after.chunkNo };
    return this.#readOp(undefined, pg => vecReadSlicePg(pg, gen, cursor, limit));
  }

  /** SM10 (Format 19): keyset-paginated `vec_state` changes strictly after `afterSeq` (outside `STORE_WRITE_LOCK`). */
  vecReadStateSince(afterSeq: number, limit: number): Promise<VecStateRow[]> {
    return this.#readOp(undefined, pg => vecReadStateSincePg(pg, afterSeq, limit));
  }

  /** SM10 (Format 19): reads all `atom_vec` rows of `atomIds` for `gen` (outside `STORE_WRITE_LOCK`). */
  vecReadAtomRows(atomIds: readonly Id[], gen: number): Promise<Map<Id, VecRowRecord[]>> {
    if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
    if (atomIds.length === 0) return Promise.resolve(new Map());
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, pg => vecReadAtomRowsPg(pg, clean, gen));
  }

  vecStateByAtomIds(atomIds: readonly Id[]): Promise<Map<Id, { seq: number; gen: number; rows: number }>> {
    if (atomIds.length === 0) return Promise.resolve(new Map());
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, pg => vecStateByAtomIdsPg(pg, clean));
  }

  vecQueueIdsInPaths(
    spans: readonly [string, string][] | null,
    outRange: readonly [string, string] | null,
    limit: number,
  ): Promise<Id[]> {
    const cap = whole(limit, 65, 1, 200, "limit");
    return this.#readOp(undefined, pg => vecQueueIdsInPathsPg(pg, spans, outRange, cap));
  }

  vecReadEligible(atomIds: readonly Id[]): Promise<VecEligibleResult> {
    const clean = atomIds.map(id => text(id, "atom_id"));
    return this.#readOp(undefined, pg => vecReadEligiblePg(this.#vecHost(), pg, clean));
  }

  vecNextWakeAt(nowMs: number, quietMs?: number): Promise<number | null> {
    return this.#readOp(undefined, pg => vecNextWakeAtPg(pg, nowMs, quietMs));
  }

  vecQueueCounts(nowMs: number): Promise<VecQueueCounts> {
    return this.#readOp(undefined, pg => vecQueueCountsPg(pg, nowMs));
  }

  vecDiskBytes(): Promise<number> {
    return this.#readOp(undefined, pg => vecDiskBytesPg(pg));
  }

  /** SM9, SM12 (Format 19): deletes up to `limit` (<= 2,000) rows with `gen < currentGen` using `atom_vec_ix_gen`. */
  vecDrainOldGen(currentGen: number, limit?: number): Promise<{ deleted: number; more: boolean }> {
    if (!Number.isInteger(currentGen) || currentGen < 0) {
      throw new AtomError("input.invalid", "currentGen must be a non-negative integer");
    }
    return this.#writeOp(undefined, pg => vecDrainOldGenPg(pg, currentGen, limit));
  }

  /** SM10 (Format 19): prunes ONLY `rows = 0` entries from `vec_state` up to `maxSeq` and advances `store['vec_floor']`. */
  vecPruneFloor(maxSeq: number, limit?: number): Promise<{ pruned: number; floor: number }> {
    return this.#writeOp(undefined, pg => vecPruneFloorPg(pg, maxSeq, limit));
  }

  /** SM8b (Format 19): claims quiet, due `vec_queue` rows OUTSIDE `STORE_WRITE_LOCK` via `FOR UPDATE SKIP LOCKED`. */
  async vecClaimQueue(options: { nowMs: number; quietMs?: number; leaseMs?: number; limit?: number }): Promise<VecQueueItem[]> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    this.#activeTx++;
    try {
      return await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        return await vecClaimQueuePg(pg, options);
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  /** SM8b (Format 19): reschedules a claimed `vec_queue` row OUTSIDE `STORE_WRITE_LOCK` if its token still matches. */
  async vecFailQueue(atomId: Id, token: string, nextRetryAtMs: number): Promise<boolean> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    const aid = text(atomId, "atom_id");
    const tok = text(token, "token");
    this.#activeTx++;
    try {
      return await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        return await vecFailQueuePg(pg, aid, tok, nextRetryAtMs);
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  /** SM8b (Format 19): fills `vec_queue` with up to `limit` (<= 500) unindexed atoms and advances `store['vec_fill_after']` atomically. */
  vecAdvanceBackfill(limit?: number): Promise<VecBackfillResult> {
    return this.#writeOp(undefined, async (pg, ws) => {
      const res = await vecAdvanceBackfillPg(this.#vecHost(), pg, { vecDim: ws.vecDim, vecGen: ws.vecGen }, limit);
      if (res.enqueued > 0) ws.vecQueued = true;
      return res;
    });
  }

  /** AG13, ST12, ST13: operational daily read count upsert outside `STORE_WRITE_LOCK` (zero C1 changes, skips deleted agents). */
  async addAgentReads(batch: readonly AgentReadBatch[], cutoffDay: string): Promise<void> {
    if (this.#closed || this.#closing) throw new AtomError("store.closed");
    if (batch.length === 0) return;
    // Deterministic lock order across replicas to prevent 40P01 deadlocks on overlapping (agent_id, day) upserts.
    const ordered = [...batch].sort((a, b) => (a.agentId !== b.agentId ? (a.agentId < b.agentId ? -1 : 1) : a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    this.#activeTx++;
    try {
      await this.#sql.begin(async pg => {
        await this.#currentPg(pg);
        for (const item of ordered) {
          if (!Number.isInteger(item.count) || item.count <= 0) continue;
          await pg`
            INSERT INTO agent_reads (agent_id, owner_id, day, count)
            SELECT ${item.agentId}, ${item.ownerId}, ${item.day}, ${item.count}
            WHERE EXISTS (SELECT 1 FROM atom WHERE id = ${item.agentId} AND type = 'atom.agent' FOR KEY SHARE)
            ON CONFLICT (agent_id, day) DO UPDATE SET count = agent_reads.count + EXCLUDED.count
          `;
        }
        await pg`DELETE FROM agent_reads WHERE day < ${cutoffDay}`;
      });
    } catch (error) {
      if (error instanceof AtomError) throw error;
      if (this.#closed || this.#closing) throw new AtomError("store.closed");
      throw nameOf(error, "postgres");
    } finally {
      this.#activeTx--;
    }
  }

  isMember(user_id: Id, group_id: Id): Promise<boolean> {
    return this.#readOp(undefined, pg => this.#isMemberPublicPg(pg, user_id, group_id));
  }

  searchPathsOf(typeName: string): Promise<SearchPath[]> {
    return this.#readOp(undefined, pg => this.#searchPathsOfPg(pg, text(typeName, "type")));
  }

  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<PageAs> {
    return this.#readOp(undefined, pg => this.#childrenAsPg(pg, user_id, permission, parent_id, page, also));
  }

  childrenAsLight(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<LightPageAs> {
    return this.#readOp(undefined, pg => this.#childrenAsLightPg(pg, user_id, permission, parent_id, page, also));
  }

  subtreeAs(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): Promise<PageAs> {
    return this.#readOp(undefined, pg => this.#subtreeAsPg(pg, user_id, permission, id, page, also, closing));
  }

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
    return this.#readOp(undefined, pg => queryScopeOfPg(this.#searchHost(null), pg, user_id, permission, options));
  }

  async sweepPending(): Promise<string[]> {
    return await this.#readOp(undefined, async pg => (await pendingSweepTypesPg(this.#wordsHost(), pg)).map(entry => entry.type));
  }

  sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }> {
    return sweepBatchPg(
      this.#wordsHost(),
      { get: () => this.#sweepCursor, set: next => (this.#sweepCursor = next) },
      {
        isClosed: () => this.#isClosed,
        readOp: fn => this.#readOp(undefined, fn),
        writeOp: fn => this.#writeOp(undefined, fn),
        sweepPending: () => this.sweepPending(),
        onSwept: async (pg, ws, items) => {
          const full = ws as PgWriteState;
          if (full.vecDim !== null && items.length > 0) {
            await vecEnqueueSweptPg(pg, items, newId);
            full.vecQueued = true;
          }
        },
      },
      options,
    );
  }

  sweep(): Promise<number> {
    return sweepPg(() => this.#closed, () => this.sweepBatch());
  }

  /** CL6 (ST8): streams every atom in parent-before-child UTF-8 path order inside one REPEATABLE READ snapshot. */
  async exportSnapshot(
    onHeader: (meta: ExportMeta, tx: ReadTx) => void | Promise<void>,
    onAtom: (row: ExportRow, tx: ReadTx) => void | Promise<void>,
    onLink?: (row: ExportLinkRow, tx: ReadTx) => void | Promise<void>,
  ): Promise<void> {
    await this.reading(async tx => {
      const ctx = this.#als.getStore()!;
      let meta: ExportMeta;
      try {
        meta = {
          format: this.#format,
          seed_revision: await this.#seedRevisionPg(ctx.pg),
          unindexed: [...(await this.#listedPg(ctx.pg))],
        };
      } catch (error) {
        throw nameOf(error);
      }
      await onHeader(meta, tx);
      let after = "";
      for (;;) {
        let batch: Row[];
        try {
          batch = await ctx.pg<Row[]>`
            SELECT id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
            FROM atom
            WHERE path > ${after}
            ORDER BY path ASC
            LIMIT ${PAGE_LIMIT}
          `;
        } catch (error) {
          throw nameOf(error);
        }
        if (batch.length === 0) break;
        for (const raw of batch) {
          const row = normalizeRow(raw);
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
            batch = await ctx.pg<{ from_id: string; anchor_key: string; to_id: string }[]>`
              SELECT from_id, anchor_key, to_id
              FROM atom_edge
              WHERE kind = 'link'
                AND (from_id, anchor_key) >= (${afterFrom}::text COLLATE "C", ${afterKey}::text COLLATE "C")
                AND (from_id, kind, anchor_key, to_id) > (${afterFrom}::text COLLATE "C", 'link'::text COLLATE "C", ${afterKey}::text COLLATE "C", ${afterTo}::text COLLATE "C")
              ORDER BY from_id ASC, kind ASC, anchor_key ASC, to_id ASC
              LIMIT ${LINK_EXPORT_BATCH}
            `;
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

  /** CL6, CL7 (ST8): atomically bulk-loads a verified stream via batched multi-row inserts into an empty PostgreSQL store. */
  async importSnapshot(input: ImportOptions): Promise<{ atoms: number; links: number }> {
    return await this.transaction(async () => {
      const ctx = this.#als.getStore()!;
      const pg = ctx.pg;
      let empty = false;
      try {
        const [a] = await pg`SELECT 1 FROM atom LIMIT 1`;
        const [c] = await pg`SELECT 1 FROM change LIMIT 1`;
        const [m] = await pg`SELECT 1 FROM store WHERE name IN ('key_fingerprint', 'seed_revision') LIMIT 1`;
        empty = !a && !c && !m;
      } catch (error) {
        throw nameOf(error);
      }
      if (!empty) {
        throw new AtomError("store.failed", "target store is not empty");
      }

      let atoms = 0;
      let links = 0;
      let insertActive = true;
      const batch: ExportRow[] = [];

      const flushBatch = async (): Promise<void> => {
        if (batch.length === 0) return;
        const rows = batch.splice(0, batch.length);
        try {
          await this.#writeAtomPg(pg, ctx.writeState!, { kind: "insertMany", rows });
        } catch (error) {
          throw nameOf(error);
        }
      };

      const bulkInsert = (row: ExportRow): void => {
        if (!insertActive) throw new AtomError("input.invalid", "transaction has ended");
        batch.push(row);
        atoms++;
      };

      const prevUnindexed = this.#unindexed;
      const prevListRead = this.#listRead;
      try {
        for await (const row of input.rows) {
          bulkInsert(row);
          if (batch.length >= IMPORT_BATCH_SIZE) await flushBatch();
        }
        await flushBatch();
        if (input.links) {
          const unindexedFolderIds = new Set<Id>();
          if (input.unindexed.length > 0) {
            for (const p of (await this.#placesByUrnPg(pg, input.unindexed)).values()) unindexedFolderIds.add(p.id);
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
              links += await this.#applyImportedLinksPg(pg, linkBatch.splice(0, linkBatch.length), seenKeysByFrom, unindexedFolderIds);
            }
          }
          if (linkBatch.length > 0) {
            links += await this.#applyImportedLinksPg(pg, linkBatch, seenKeysByFrom, unindexedFolderIds);
          }
        }
        if (input.onBeforeCommit) {
          await input.onBeforeCommit(bulkInsert);
        }
        await flushBatch();
        try {
          if (input.seed_revision !== null) {
            await this.#setSeedRevisionPg(pg, input.seed_revision);
          }
          await this.#rebuildSearchIndexesPg(pg, ctx.writeState!, input.unindexed);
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

  /** ST13 / CL1: refuses while any transaction or reading is active; otherwise closes the connection pool. */
  async close(): Promise<void> {
    if (this.#closed) return;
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
        await this.#sql.close();
      } catch (error) {
        throw nameOf(error);
      }
    })();
    await this.#closePromise;
  }

  // ---- Transaction, savepoint, sub-lock, and handle machinery (CL1, CL3, ST13, ST18, C7, VT7) ----

  get #isClosed(): boolean {
    return this.#closed || this.#closing;
  }

  #isCtxActive(ctx: PgTxContext): boolean {
    for (let cur: PgTxContext | null = ctx; cur !== null; cur = cur.parent) {
      if (!cur.active) return false;
    }
    return true;
  }

  #resolveCtx(explicit: PgTxContext | undefined): PgTxContext | null {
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

  #acquireSubLock(parent: PgTxContext): Promise<void> {
    if (!parent.subLocked) {
      parent.subLocked = true;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      parent.subWaiters.push(resolve);
    });
  }

  #releaseSubLock(parent: PgTxContext): void {
    const next = parent.subWaiters.shift();
    if (next !== undefined) next();
    else parent.subLocked = false;
  }

  async #currentPg(pg: TransactionSQL): Promise<void> {
    const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
    if (!row) throw new AtomError("store.failed", "store has no format number");
    const live = Number(row.value);
    if (live !== this.#format) throw tooNew(live, this.#format);
  }

  async #readOp<T>(explicit: PgTxContext | undefined, fn: (pg: TransactionSQL) => Promise<T>): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null) {
      try {
        return await fn(ctx.pg);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(async () => {
      const inner = this.#als.getStore()!;
      try {
        return await fn(inner.pg);
      } catch (error) {
        throw nameOf(error);
      }
    }, undefined);
  }

  async #writeOp<T>(explicit: PgTxContext | undefined, fn: (pg: TransactionSQL, ws: PgWriteState) => Promise<T>): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null) {
      if (ctx.kind === "read") throw new AtomError("input.invalid", "a write inside a reading");
      await this.#acquireSubLock(ctx);
      try {
        if (this.#closed) throw new AtomError("store.closed");
        if (!this.#isCtxActive(ctx)) throw new AtomError("input.invalid", "transaction has ended");
        return await this.#writeOpInside(ctx.pg, ctx.writeState!, fn);
      } finally {
        this.#releaseSubLock(ctx);
      }
    }
    return await this.#runTransaction(
      async () => {
        const inner = this.#als.getStore()!;
        try {
          return await fn(inner.pg, inner.writeState!);
        } catch (error) {
          throw nameOf(error);
        }
      },
      undefined,
      false,
      undefined,
    );
  }

  async #writeOpInside<T>(pg: TransactionSQL, ws: PgWriteState, fn: (pg: TransactionSQL, ws: PgWriteState) => Promise<T>): Promise<T> {
    const savedLen = ws.committedPaths.length;
    const savedTypesTouched = ws.typesTouched;
    const savedLinkWakeLen = ws.linkWakeKeys.length;
    const savedLinkPendingAdded = ws.linkPendingAdded;
    const savedLinkSweepNeeded = ws.linkSweepNeeded;
    const savedTextLen = ws.textOps.length;
    const savedBodyLen = ws.bodyOps.length;
    const savedVecLen = ws.vecOps.length;
    const savedVecDim = ws.vecDim;
    const savedVecGen = ws.vecGen;
    const savedChangeLast = ws.changeLast;
    const savedChangeDirty = ws.changeDirty;
    const savedTextSeq = ws.textSeq;
    const savedTextSeqDirty = ws.textSeqDirty;
    const savedListedFolders = ws.listedFolders;
    const savedFreshCreated = new Map(ws.freshCreated);
    const savedSortingChecked = ws.sortingChecked;
    try {
      return await pg.savepoint(async sp => {
        try {
          return await fn(sp, ws);
        } catch (error) {
          throw nameOf(error);
        }
      });
    } catch (error) {
      ws.committedPaths.length = savedLen;
      ws.typesTouched = savedTypesTouched;
      ws.linkWakeKeys.length = savedLinkWakeLen;
      ws.linkPendingAdded = savedLinkPendingAdded;
      ws.linkSweepNeeded = savedLinkSweepNeeded;
      ws.textOps.length = savedTextLen;
      ws.bodyOps.length = savedBodyLen;
      ws.vecOps.length = savedVecLen;
      ws.vecDim = savedVecDim;
      ws.vecGen = savedVecGen;
      ws.changeLast = savedChangeLast;
      ws.changeDirty = savedChangeDirty;
      ws.textSeq = savedTextSeq;
      ws.textSeqDirty = savedTextSeqDirty;
      ws.listedFolders = savedListedFolders;
      ws.freshCreated = savedFreshCreated;
      ws.sortingChecked = savedSortingChecked;
      throw nameOf(error);
    }
  }

  async #changesOp(explicit: PgTxContext | undefined, after: number | undefined, limit: number | undefined): Promise<Changes> {
    if (this.#closed) throw new AtomError("store.closed");
    const ctx = this.#resolveCtx(explicit);
    if (ctx !== null && ctx.inWrite) {
      throw new AtomError("input.invalid", "changes: not inside a transaction");
    }
    const from = whole(after, 0, 0, Number.MAX_SAFE_INTEGER, "after");
    const most = whole(limit, PAGE, 1, PAGE_LIMIT, "limit");
    return await this.#readOp(explicit, pg => this.#changesPg(pg, from, most));
  }

  async #findAsOp(
    explicit: PgTxContext | undefined,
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
        return await this.#findAsPg(ctx.pg, ctx.writeState, user_id, permission, sought, limit, also, from, within, place, filters);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(async () => {
      const inner = this.#als.getStore()!;
      try {
        return await this.#findAsPg(inner.pg, null, user_id, permission, sought, limit, also, from, within, place, filters);
      } catch (error) {
        throw nameOf(error);
      }
    }, undefined);
  }

  async #queryWordSearchAsOp(
    explicit: PgTxContext | undefined,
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
        return await queryWordSearchAsPg(this.#searchHost(ctx.writeState), ctx.pg, user_id, permission, question, options);
      } catch (error) {
        throw nameOf(error);
      }
    }
    return await this.#runReading(async () => {
      const inner = this.#als.getStore()!;
      try {
        return await queryWordSearchAsPg(this.#searchHost(null), inner.pg, user_id, permission, question, options);
      } catch (error) {
        throw nameOf(error);
      }
    }, undefined);
  }

  async #runReading<T>(work: (tx: ReadTx) => T | Promise<T>, explicit: PgTxContext | undefined): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const outer = this.#resolveCtx(explicit);
    if (outer !== null) {
      const child: PgTxContext = {
        owner: this,
        parent: outer,
        kind: "read",
        inWrite: outer.inWrite,
        pg: outer.pg,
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
    this.#activeTx++;
    try {
      let caught: unknown;
      let hasCaught = false;
      try {
        return await this.#sql.begin("isolation level repeatable read, read only", async pgTx => {
          try {
            if (this.#isClosed) throw new AtomError("store.closed");
            await this.#currentPg(pgTx);
          } catch (error) {
            throw nameOf(error);
          }
          const ctx: PgTxContext = {
            owner: this,
            parent: null,
            kind: "read",
            inWrite: false,
            pg: pgTx,
            writeState: null,
            active: true,
            subLocked: false,
            subWaiters: [],
          };
          const tx = this.#makeReadTx(ctx);
          try {
            return await this.#als.run(ctx, () => work(tx));
          } catch (err) {
            caught = err;
            hasCaught = true;
            throw err;
          } finally {
            ctx.active = false;
          }
        });
      } catch (error) {
        if (hasCaught) throw caught;
        throw nameOf(error);
      }
    } finally {
      this.#activeTx--;
    }
  }

  async #runTransaction<T>(
    work: (tx: WriteTx) => T | Promise<T>,
    by: Asked | undefined,
    tryNow: boolean,
    explicit: PgTxContext | undefined,
  ): Promise<T> {
    if (this.#closed) throw new AtomError("store.closed");
    const outer = this.#resolveCtx(explicit);
    if (outer !== null) {
      if (outer.kind === "read") throw new AtomError("input.invalid", "a write inside a reading");
      const said = makerOf(by);
      await this.#acquireSubLock(outer);
      const ws = outer.writeState!;
      let savedCaptured = false;
      let savedBy: Maker | null = null;
      let savedLen = 0;
      let savedTypesTouched = false;
      let savedLinkWakeLen = 0;
      let savedLinkPendingAdded = false;
      let savedLinkSweepNeeded = false;
      let savedTextLen = 0;
      let savedBodyLen = 0;
      let savedVecLen = 0;
      let savedVecDim: number | null = null;
      let savedVecGen: number | null = null;
      let savedChangeLast: number | null = null;
      let savedChangeDirty = false;
      let savedTextSeq: number | null = null;
      let savedTextSeqDirty = false;
      let savedListedFolders: readonly string[] | null = null;
      let savedFreshCreated: Map<Id, { type: string; doc: string; indexed: boolean }> | null = null;
      let savedSortingChecked = false;
      try {
        if (this.#closed) throw new AtomError("store.closed");
        if (!this.#isCtxActive(outer)) throw new AtomError("input.invalid", "transaction has ended");
        savedBy = ws.by;
        savedLen = ws.committedPaths.length;
        savedTypesTouched = ws.typesTouched;
        savedLinkWakeLen = ws.linkWakeKeys.length;
        savedLinkPendingAdded = ws.linkPendingAdded;
        savedLinkSweepNeeded = ws.linkSweepNeeded;
        savedTextLen = ws.textOps.length;
        savedBodyLen = ws.bodyOps.length;
        savedVecLen = ws.vecOps.length;
        savedVecDim = ws.vecDim;
        savedVecGen = ws.vecGen;
        savedChangeLast = ws.changeLast;
        savedChangeDirty = ws.changeDirty;
        savedTextSeq = ws.textSeq;
        savedTextSeqDirty = ws.textSeqDirty;
        savedListedFolders = ws.listedFolders;
        savedFreshCreated = new Map(ws.freshCreated);
        savedSortingChecked = ws.sortingChecked;
        savedCaptured = true;

        let caught: unknown;
        let hasCaught = false;
        try {
          return await outer.pg.savepoint(async spTx => {
            const child: PgTxContext = {
              owner: this,
              parent: outer,
              kind: "write",
              inWrite: true,
              pg: spTx,
              writeState: ws,
              active: true,
              subLocked: false,
              subWaiters: [],
            };
            const tx = this.#makeWriteTx(child);
            if (said !== null) ws.by = said;
            try {
              const result = await this.#als.run(child, () => work(tx));
              child.active = false;
              if (!this.#isCtxActive(outer)) throw new AtomError("input.invalid", "transaction has ended");
              return result;
            } catch (err) {
              child.active = false;
              caught = err;
              hasCaught = true;
              throw err;
            } finally {
              child.active = false;
            }
          });
        } catch (error) {
          if (savedCaptured && this.#isCtxActive(outer)) {
            ws.committedPaths.length = savedLen;
            ws.typesTouched = savedTypesTouched;
            ws.linkWakeKeys.length = savedLinkWakeLen;
            ws.linkPendingAdded = savedLinkPendingAdded;
            ws.linkSweepNeeded = savedLinkSweepNeeded;
            ws.textOps.length = savedTextLen;
            ws.bodyOps.length = savedBodyLen;
            ws.vecOps.length = savedVecLen;
            ws.vecDim = savedVecDim;
            ws.vecGen = savedVecGen;
            ws.changeLast = savedChangeLast;
            ws.changeDirty = savedChangeDirty;
            ws.textSeq = savedTextSeq;
            ws.textSeqDirty = savedTextSeqDirty;
            ws.listedFolders = savedListedFolders;
            if (savedFreshCreated !== null) ws.freshCreated = savedFreshCreated;
            ws.sortingChecked = savedSortingChecked;
          }
          if (hasCaught) throw caught;
          throw nameOf(error);
        }
      } finally {
        if (savedCaptured && this.#isCtxActive(outer)) ws.by = savedBy;
        this.#releaseSubLock(outer);
      }
    }

    if (this.#isClosed) throw new AtomError("store.closed");
    const saidBy = makerOf(by);
    this.#activeTx++;
    const ws: PgWriteState = {
      by: saidBy,
      committedPaths: [],
      typesTouched: false,
      linkWakeKeys: [],
      linkPendingAdded: false,
      linkSweepNeeded: false,
      textOps: [],
      bodyOps: [],
      vecOps: [],
      vecDim: null,
      vecGen: null,
      vecQueued: false,
      changeLast: null,
      changeDirty: false,
      textSeq: null,
      textSeqDirty: false,
      listedFolders: null,
      freshCreated: new Map(),
      sortingChecked: false,
    };
    let committed = false;
    try {
      let caught: unknown;
      let hasCaught = false;
      let result!: T;
      try {
        result = await this.#sql.begin(async pgTx => {
          try {
            if (this.#isClosed) throw new AtomError("store.closed");
            const syncVal = this.#durability === "full" ? "on" : "off";
            // CL1 / ST10 / CL3 / ST11 / VT7: set durability + lock_timeout and acquire single write lock.
            if (tryNow || this.#waitMs === 0) {
              const [lockRow] = await pgTx<{ ok: boolean }[]>`
                SELECT
                  set_config('synchronous_commit', ${syncVal}, true),
                  pg_try_advisory_xact_lock(${STORE_WRITE_LOCK}) AS ok
              `;
              if (!lockRow?.ok) {
                throw new AtomError("store.busy", "another Atom is writing to this store");
              }
            } else if (Number.isFinite(this.#waitMs)) {
              await pgTx`
                SELECT
                  set_config('synchronous_commit', ${syncVal}, true),
                  set_config('lock_timeout', ${`${this.#waitMs}ms`}, true)
              `;
              await pgTx`SELECT pg_advisory_xact_lock(${STORE_WRITE_LOCK})`;
            } else {
              await pgTx`
                SELECT
                  set_config('synchronous_commit', ${syncVal}, true),
                  set_config('lock_timeout', '0', true)
              `;
              await pgTx`SELECT pg_advisory_xact_lock(${STORE_WRITE_LOCK})`;
            }
            // ST12 + forced lock_timeout reset + single-RTT preload of format, name_index, change_last, text_seq, validated vec_model.dim, vec_gen under STORE_WRITE_LOCK.
            const metaRows = await pgTx<{ name: string; value: string | null }[]>`
              SELECT name,
                CASE
                  WHEN name = 'vec_model' THEN
                    CASE
                      WHEN pg_input_is_valid(value, 'jsonb') THEN
                        CASE
                          WHEN jsonb_typeof(value::jsonb) = 'object'
                            AND (value::jsonb->>'quant') = 'int8'
                            AND (value::jsonb->>'dim') ~ '^[1-9][0-9]{0,3}$'
                          THEN
                            CASE
                              WHEN (value::jsonb->>'dim')::int <= 4096 THEN (value::jsonb->>'dim')
                              ELSE NULL
                            END
                          ELSE NULL
                        END
                      ELSE NULL
                    END
                  ELSE value
                END AS value
              FROM store
              WHERE name IN ('format', 'name_index', 'change_last', 'text_seq', 'vec_model', 'vec_gen')
              UNION ALL
              SELECT '_lt', set_config('lock_timeout', '0', true)
            `;
            let liveFormat: number | null = null;
            let rawNameIndex: string | null = null;
            for (const r of metaRows) {
              if (r.value === null) continue;
              if (r.name === "format") liveFormat = /^[1-9]\d*$/.test(r.value) ? Number(r.value) : NaN;
              else if (r.name === "name_index") rawNameIndex = r.value;
              else if (r.name === "change_last") ws.changeLast = Number(r.value);
              else if (r.name === "text_seq") ws.textSeq = Number(r.value);
              else if (r.name === "vec_model") ws.vecDim = /^\d+$/.test(r.value) ? Number(r.value) : null;
              else if (r.name === "vec_gen") ws.vecGen = /^\d+$/.test(r.value) ? Number(r.value) : null;
            }
            if (liveFormat === null || !Number.isInteger(liveFormat)) {
              throw new AtomError("store.failed", "store has no valid format number");
            }
            if (liveFormat !== this.#format) {
              throw tooNew(liveFormat, this.#format);
            }
            if (rawNameIndex !== this.#listRead.text) {
              const keptIdx = rawNameIndex === null ? null : (JSON.parse(rawNameIndex) as NameIndex | string[]);
              this.#listRead = {
                text: rawNameIndex,
                list: keptIdx === null ? this.#unindexed : Array.isArray(keptIdx) ? keptIdx : keptIdx.folders,
              };
            }
            ws.listedFolders = this.#listRead.list;
          } catch (error) {
            throw nameOf(error);
          }

          const ctx: PgTxContext = {
            owner: this,
            parent: null,
            kind: "write",
            inWrite: true,
            pg: pgTx,
            writeState: ws,
            active: true,
            subLocked: false,
            subWaiters: [],
          };
          const tx = this.#makeWriteTx(ctx);
          let out: T;
          try {
            out = await this.#als.run(ctx, () => work(tx));
          } catch (err) {
            caught = err;
            hasCaught = true;
            throw err;
          } finally {
            ctx.active = false;
          }

          try {
            await this.#writeTextsPg(pgTx, ws, true);
            await this.#writeBodyTextsPg(pgTx, ws, true);
            if (ws.vecOps.length > 0 && ws.vecDim !== null) {
              await vecEnqueueManyPg(this.#vecHost(), pgTx, ws.vecOps);
              ws.vecOps.length = 0;
              ws.vecQueued = true;
            }
            await this.#flushCountersPg(pgTx, ws);
          } catch (error) {
            throw nameOf(error);
          }
          return out;
        });
        committed = true;
      } catch (error) {
        if (hasCaught) throw caught;
        throw nameOf(error);
      }
      return result;
    } finally {
      this.#activeTx--;
      if (committed) this.#notifyCommit(ws);
    }
  }

  #notifyCommit(ws: PgWriteState): void {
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

  #makeReadTx(ctx: PgTxContext): ReadTx {
    return {
      get: id => this.#readOp(ctx, pg => this.#getPg(pg, id)),
      getMany: ids => this.#readOp(ctx, pg => this.#getManyPg(pg, ids)),
      child: (parent_id, name) => this.#readOp(ctx, pg => this.#childPg(pg, parent_id, name)),
      children: (parent_id, page) => this.#readOp(ctx, pg => this.#childrenPg(pg, parent_id, page)),
      subtree: (id, page) => this.#readOp(ctx, pg => this.#subtreePg(pg, id, page)),
      byUrn: urn => this.#readOp(ctx, pg => this.#byUrnPg(pg, urn)),
      can: (user_id, permission, atom_id) => this.#readOp(ctx, pg => this.#canPg(pg, user_id, permission, atom_id)),
      canMany: (user_id, permissions, atom_ids) => this.#readOp(ctx, pg => this.#canManyPg(pg, user_id, permissions, atom_ids)),
      canBudgeted: (user_id, permission, atom_id, asking, cache) =>
        this.#readOp(ctx, pg => this.#canBudgetedPg(pg, user_id, permission, atom_id, asking, cache)),
      governing: atom_id => this.#readOp(ctx, pg => this.#governingPublicPg(pg, atom_id)),
      listedBelow: (atom_id, limit) => this.#readOp(ctx, pg => this.#listedBelowPg(pg, atom_id, limit)),
      ofTypeAtLeast: (type, n) => this.#readOp(ctx, pg => this.#ofTypeAtLeastPg(pg, type, n)),
      childrenOfTypeAtLeast: (parent_id, type, n) => this.#readOp(ctx, pg => this.#childrenOfTypeAtLeastPg(pg, parent_id, type, n)),
      typesOfChildren: (parent_id, limit) => this.#readOp(ctx, pg => this.#typesOfChildrenPg(pg, parent_id, limit)),
      namesOfChildren: (parent_id, limit, after) => this.#readOp(ctx, pg => this.#namesOfChildrenPg(pg, parent_id, limit, after)),
      childrenAs: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, pg => this.#childrenAsPg(pg, user_id, permission, parent_id, page, also)),
      childrenAsLight: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, pg => this.#childrenAsLightPg(pg, user_id, permission, parent_id, page, also)),
      subtreeAs: (user_id, permission, id, page, also, closing) =>
        this.#readOp(ctx, pg => this.#subtreeAsPg(pg, user_id, permission, id, page, also, closing)),
      findAs: (user_id, permission, sought, limit, also, from, within, place, filters) =>
        this.#findAsOp(ctx, user_id, permission, sought, limit, also, from, within === undefined ? "all" : within, place, filters),
      queryWordSearchAs: (user_id, permission, question, options) =>
        this.#queryWordSearchAsOp(ctx, user_id, permission, question, options),
      queryScopeOf: (user_id, permission, options) =>
        this.#readOp(ctx, pg => queryScopeOfPg(this.#searchHost(ctx.writeState), pg, user_id, permission, options)),
      vecMeta: () => this.#readOp(ctx, pg => vecMetaPg(pg)),
      vecReadAtomRows: (atomIds, gen) => {
        if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, pg => vecReadAtomRowsPg(pg, clean, gen));
      },
      vecStateByAtomIds: atomIds => {
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, pg => vecStateByAtomIdsPg(pg, clean));
      },
      vecQueueIdsInPaths: (spans, outRange, limit) => {
        const cap = whole(limit, 65, 1, 200, "limit");
        return this.#readOp(ctx, pg => vecQueueIdsInPathsPg(pg, spans, outRange, cap));
      },
      place: id => this.#readOp(ctx, pg => this.#placePg(pg, id)),
      places: ids => this.#readOp(ctx, pg => this.#placesPg(pg, ids)),
      placeByUrn: urn => this.#readOp(ctx, pg => this.#placeByUrnPg(pg, urn)),
      childPlace: (parent_id, name) => this.#readOp(ctx, pg => this.#childPlacePg(pg, parent_id, name)),
      placesOfChildren: (parent_id, limit, after, options) => this.#readOp(ctx, pg => this.#placesOfChildrenPg(pg, parent_id, limit, after, options)),
      scanPlacesAs: (user_id, root_id, options) => this.#readOp(ctx, pg => this.#scanPlacesAsPg(pg, user_id, root_id, options)),
      subtreeSummary: (id, limit) => this.#readOp(ctx, pg => this.#subtreeSummaryPg(pg, id, limit)),
      agentTrailUsage: (ownerId, nowMs, limits) => this.#readOp(ctx, pg => this.#agentTrailUsagePg(pg, ownerId, nowMs, limits)),
      listAgentTrail: (agentId, nowMs, options) => this.#readOp(ctx, pg => this.#listAgentTrailPg(pg, agentId, nowMs, options)),
      listOwnerAgentTrailSince: (ownerId, sinceMs, nowMs, limit) =>
        this.#readOp(ctx, pg => this.#listOwnerAgentTrailSincePg(pg, ownerId, sinceMs, nowMs, limit)),
      getAgentTrailEntry: (agentId, seq, nowMs) => this.#readOp(ctx, pg => this.#getAgentTrailEntryPg(pg, agentId, seq, nowMs)),
      countAgentTrailRevisions: (agentId, atomId, afterRevision, upToRevision) =>
        this.#readOp(ctx, pg => this.#countAgentTrailRevisionsPg(pg, agentId, atomId, afterRevision, upToRevision)),
      agentTrailCountsByAgent: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#agentTrailCountsByAgentPg(pg, ownerId, nowMs)),
      listAgentReads: (agentId, cutoffDay) => this.#readOp(ctx, pg => this.#listAgentReadsPg(pg, agentId, cutoffDay)),
      agentReadTotalsByAgent: (ownerId, cutoffDay) => this.#readOp(ctx, pg => this.#agentReadTotalsByAgentPg(pg, ownerId, cutoffDay)),
      subtreeBinStats: (atomId, maxAtoms, maxBytes) => this.#readOp(ctx, pg => this.#subtreeBinStatsPg(pg, atomId, maxAtoms, maxBytes)),
      getBinEntry: (binId, nowMs) => this.#readOp(ctx, pg => this.#getBinEntryPg(pg, binId, nowMs)),
      listBin: (ownerId, nowMs, page) => this.#readOp(ctx, pg => this.#listBinPg(pg, ownerId, nowMs, page)),
      binAtoms: binId => this.#readOp(ctx, pg => this.#binAtomsPg(pg, binId)),
      binGrants: binId => this.#readOp(ctx, pg => this.#binGrantsPg(pg, binId)),
      binGrantSnapshot: listedAtomIds => this.#readOp(ctx, pg => this.#binGrantSnapshotPg(pg, listedAtomIds)),
      edgesFrom: (fromIds, kind) => this.#readOp(ctx, pg => this.#edgesFromPg(pg, fromIds, kind)),
      atomPlacesMeta: ids => this.#readOp(ctx, pg => this.#atomPlacesMetaPg(pg, ids)),
      edgesFromBounded: (fromId, limit, kinds) => this.#readOp(ctx, pg => this.#edgesFromBoundedPg(pg, fromId, limit, kinds)),
      backlinkFromIdsPage: (toId, kind, afterFromId, limit) => this.#readOp(ctx, pg => this.#backlinkFromIdsPagePg(pg, toId, kind, afterFromId, limit)),
      supersedesIncomingBatch: (targetIds, capPerTarget, capTotal) => this.#readOp(ctx, pg => supersedesIncomingBatchPg(pg, targetIds, capPerTarget, capTotal)),
      supersedesOutgoingPairs: (fromIds, toIds) => this.#readOp(ctx, pg => supersedesOutgoingPairsPg(pg, fromIds, toIds)),
      tagsOfAtom: atomId => this.#readOp(ctx, pg => this.#tagsOfAtomPg(pg, atomId)),
      tagsOfAtoms: atomIds => this.#readOp(ctx, pg => this.#tagsOfAtomsPg(pg, atomIds)),
      tagAtomIdsPage: (tagKey, afterAtomId, limit, afterSource) => this.#readOp(ctx, pg => this.#tagAtomIdsPagePg(pg, tagKey, afterAtomId, limit, afterSource)),
      tagKeyPage: opts => this.#readOp(ctx, pg => this.#tagKeyPagePg(pg, opts)),
      markdownTypeNames: () => this.#readOp(ctx, pg => this.#markdownTypeNamesPg(pg)),
      atomIdsByTypesPage: (types, afterId, limit) => this.#readOp(ctx, pg => this.#atomIdsByTypesPagePg(pg, types, afterId, limit)),
      pendingLinksFrom: fromIds => this.#readOp(ctx, pg => this.#pendingLinksFromPg(pg, fromIds)),
      pendingLinksExist: pairs => this.#readOp(ctx, pg => this.#pendingLinksExistPg(pg, pairs)),
      binLinks: binId => this.#readOp(ctx, pg => this.#binLinksPg(pg, binId)),
      placesByUrn: urns => this.#readOp(ctx, pg => this.#placesByUrnPg(pg, urns)),
      childrenByExactNames: pairs => this.#readOp(ctx, pg => this.#childrenByExactNamesPg(pg, pairs)),
      unindexedIds: () => this.#readOp(ctx, pg => this.#unindexedIdsPg(pg)),
      childrenByFoldedKeys: (parentIds, foldedKeys, perKeyLimit) => this.#readOp(ctx, pg => this.#childrenByFoldedKeysPg(pg, parentIds, foldedKeys, perKeyLimit)),
      atomsByFoldedKeys: (foldedKeys, perKeyLimit, totalLimit) => this.#readOp(ctx, pg => this.#atomsByFoldedKeysPg(pg, foldedKeys, perKeyLimit, totalLimit)),
      childrenPlacesBounded: (parentIds, perParentLimit, totalLimit) => this.#readOp(ctx, pg => this.#childrenPlacesBoundedPg(pg, parentIds, perParentLimit, totalLimit)),
      textAuthorsByIds: ids => this.#readOp(ctx, pg => this.#textAuthorsByIdsPg(pg, ids)),
      hasLinkWake: skipKeys => this.#readOp(ctx, pg => this.#hasLinkWakePg(pg, skipKeys)),
      pendingLinksForKey: (key, afterFromId, limit) => this.#readOp(ctx, pg => this.#pendingLinksForKeyPg(pg, key, afterFromId, limit)),
      linkWakeCursor: (afterKey, skipKeys) => this.#readOp(ctx, pg => this.#linkWakeCursorPg(pg, afterKey, skipKeys)),
      linkSweepState: () => this.#readOp(ctx, pg => this.#linkSweepStatePg(pg)),
      atomsForLinkSweep: (afterId, limit) => this.#readOp(ctx, pg => this.#atomsForLinkSweepPg(pg, afterId, limit)),
      hasPendingLinks: () => this.#readOp(ctx, pg => this.#hasPendingLinksPg(pg)),
      pendingLinksPage: (afterFromId, afterKey, limit) => this.#readOp(ctx, pg => this.#pendingLinksPagePg(pg, afterFromId, afterKey, limit)),
      existingFoldedNameKeys: foldedKeys => this.#readOp(ctx, pg => this.#existingFoldedNameKeysPg(pg, foldedKeys)),
      binIdsTaken: binId => this.#readOp(ctx, pg => this.#binIdsTakenPg(pg, binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#binUsagePg(pg, ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, pg => this.#binAtomIdsPg(pg, ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, pg => this.#getDraftPg(pg, userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, pg => this.#listDraftMetasPg(pg, userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, pg => this.#listOpenedPg(pg, userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, pg => this.#isMemberPublicPg(pg, user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, pg => this.#keyFingerprintPg(pg)),
      seedRevision: () => this.#readOp(ctx, pg => this.#seedRevisionPg(pg)),
      vecMeaningConfig: () => this.#readOp(ctx, pg => vecMeaningConfigPg(pg)),
      searchPathsOf: typeName => this.#readOp(ctx, pg => this.#searchPathsOfPg(pg, text(typeName, "type"))),
      changes: (after, limit) => this.#changesOp(ctx, after, limit),
      reading: work => this.#runReading(work, ctx),
    };
  }

  #makeWriteTx(ctx: PgTxContext): WriteTx {
    return {
      get: id => this.#readOp(ctx, pg => this.#getPg(pg, id)),
      getMany: ids => this.#readOp(ctx, pg => this.#getManyPg(pg, ids)),
      child: (parent_id, name) => this.#readOp(ctx, pg => this.#childPg(pg, parent_id, name)),
      children: (parent_id, page) => this.#readOp(ctx, pg => this.#childrenPg(pg, parent_id, page)),
      subtree: (id, page) => this.#readOp(ctx, pg => this.#subtreePg(pg, id, page)),
      byUrn: urn => this.#readOp(ctx, pg => this.#byUrnPg(pg, urn)),
      can: (user_id, permission, atom_id) => this.#readOp(ctx, pg => this.#canPg(pg, user_id, permission, atom_id)),
      canMany: (user_id, permissions, atom_ids) => this.#readOp(ctx, pg => this.#canManyPg(pg, user_id, permissions, atom_ids)),
      canBudgeted: (user_id, permission, atom_id, asking, cache) =>
        this.#readOp(ctx, pg => this.#canBudgetedPg(pg, user_id, permission, atom_id, asking, cache)),
      governing: atom_id => this.#readOp(ctx, pg => this.#governingPublicPg(pg, atom_id)),
      listedBelow: (atom_id, limit) => this.#readOp(ctx, pg => this.#listedBelowPg(pg, atom_id, limit)),
      ofTypeAtLeast: (type, n) => this.#readOp(ctx, pg => this.#ofTypeAtLeastPg(pg, type, n)),
      childrenOfTypeAtLeast: (parent_id, type, n) => this.#readOp(ctx, pg => this.#childrenOfTypeAtLeastPg(pg, parent_id, type, n)),
      typesOfChildren: (parent_id, limit) => this.#readOp(ctx, pg => this.#typesOfChildrenPg(pg, parent_id, limit)),
      namesOfChildren: (parent_id, limit, after) => this.#readOp(ctx, pg => this.#namesOfChildrenPg(pg, parent_id, limit, after)),
      childrenAs: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, pg => this.#childrenAsPg(pg, user_id, permission, parent_id, page, also)),
      childrenAsLight: (user_id, permission, parent_id, page, also) =>
        this.#readOp(ctx, pg => this.#childrenAsLightPg(pg, user_id, permission, parent_id, page, also)),
      subtreeAs: (user_id, permission, id, page, also, closing) =>
        this.#readOp(ctx, pg => this.#subtreeAsPg(pg, user_id, permission, id, page, also, closing)),
      findAs: (user_id, permission, sought, limit, also, from, within, place, filters) =>
        this.#findAsOp(ctx, user_id, permission, sought, limit, also, from, within === undefined ? "all" : within, place, filters),
      queryWordSearchAs: (user_id, permission, question, options) =>
        this.#queryWordSearchAsOp(ctx, user_id, permission, question, options),
      queryScopeOf: (user_id, permission, options) =>
        this.#readOp(ctx, pg => queryScopeOfPg(this.#searchHost(ctx.writeState), pg, user_id, permission, options)),
      vecMeta: () => this.#readOp(ctx, pg => vecMetaPg(pg)),
      vecReadAtomRows: (atomIds, gen) => {
        if (!Number.isInteger(gen) || gen < 0) throw new AtomError("input.invalid", "gen must be a non-negative integer");
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, pg => vecReadAtomRowsPg(pg, clean, gen));
      },
      vecStateByAtomIds: atomIds => {
        if (atomIds.length === 0) return Promise.resolve(new Map());
        const clean = atomIds.map(id => text(id, "atom_id"));
        return this.#readOp(ctx, pg => vecStateByAtomIdsPg(pg, clean));
      },
      vecQueueIdsInPaths: (spans, outRange, limit) => {
        const cap = whole(limit, 65, 1, 200, "limit");
        return this.#readOp(ctx, pg => vecQueueIdsInPathsPg(pg, spans, outRange, cap));
      },
      place: id => this.#readOp(ctx, pg => this.#placePg(pg, id)),
      places: ids => this.#readOp(ctx, pg => this.#placesPg(pg, ids)),
      placeByUrn: urn => this.#readOp(ctx, pg => this.#placeByUrnPg(pg, urn)),
      childPlace: (parent_id, name) => this.#readOp(ctx, pg => this.#childPlacePg(pg, parent_id, name)),
      placesOfChildren: (parent_id, limit, after, options) => this.#readOp(ctx, pg => this.#placesOfChildrenPg(pg, parent_id, limit, after, options)),
      scanPlacesAs: (user_id, root_id, options) => this.#readOp(ctx, pg => this.#scanPlacesAsPg(pg, user_id, root_id, options)),
      subtreeSummary: (id, limit) => this.#readOp(ctx, pg => this.#subtreeSummaryPg(pg, id, limit)),
      agentTrailUsage: (ownerId, nowMs, limits) => this.#readOp(ctx, pg => this.#agentTrailUsagePg(pg, ownerId, nowMs, limits)),
      listAgentTrail: (agentId, nowMs, options) => this.#readOp(ctx, pg => this.#listAgentTrailPg(pg, agentId, nowMs, options)),
      listOwnerAgentTrailSince: (ownerId, sinceMs, nowMs, limit) =>
        this.#readOp(ctx, pg => this.#listOwnerAgentTrailSincePg(pg, ownerId, sinceMs, nowMs, limit)),
      getAgentTrailEntry: (agentId, seq, nowMs) => this.#readOp(ctx, pg => this.#getAgentTrailEntryPg(pg, agentId, seq, nowMs)),
      countAgentTrailRevisions: (agentId, atomId, afterRevision, upToRevision) =>
        this.#readOp(ctx, pg => this.#countAgentTrailRevisionsPg(pg, agentId, atomId, afterRevision, upToRevision)),
      agentTrailCountsByAgent: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#agentTrailCountsByAgentPg(pg, ownerId, nowMs)),
      listAgentReads: (agentId, cutoffDay) => this.#readOp(ctx, pg => this.#listAgentReadsPg(pg, agentId, cutoffDay)),
      agentReadTotalsByAgent: (ownerId, cutoffDay) => this.#readOp(ctx, pg => this.#agentReadTotalsByAgentPg(pg, ownerId, cutoffDay)),
      subtreeBinStats: (atomId, maxAtoms, maxBytes) => this.#readOp(ctx, pg => this.#subtreeBinStatsPg(pg, atomId, maxAtoms, maxBytes)),
      getBinEntry: (binId, nowMs) => this.#readOp(ctx, pg => this.#getBinEntryPg(pg, binId, nowMs)),
      listBin: (ownerId, nowMs, page) => this.#readOp(ctx, pg => this.#listBinPg(pg, ownerId, nowMs, page)),
      binAtoms: binId => this.#readOp(ctx, pg => this.#binAtomsPg(pg, binId)),
      binGrants: binId => this.#readOp(ctx, pg => this.#binGrantsPg(pg, binId)),
      binGrantSnapshot: listedAtomIds => this.#readOp(ctx, pg => this.#binGrantSnapshotPg(pg, listedAtomIds)),
      edgesFrom: (fromIds, kind) => this.#readOp(ctx, pg => this.#edgesFromPg(pg, fromIds, kind)),
      atomPlacesMeta: ids => this.#readOp(ctx, pg => this.#atomPlacesMetaPg(pg, ids)),
      edgesFromBounded: (fromId, limit, kinds) => this.#readOp(ctx, pg => this.#edgesFromBoundedPg(pg, fromId, limit, kinds)),
      backlinkFromIdsPage: (toId, kind, afterFromId, limit) => this.#readOp(ctx, pg => this.#backlinkFromIdsPagePg(pg, toId, kind, afterFromId, limit)),
      supersedesIncomingBatch: (targetIds, capPerTarget, capTotal) => this.#readOp(ctx, pg => supersedesIncomingBatchPg(pg, targetIds, capPerTarget, capTotal)),
      supersedesOutgoingPairs: (fromIds, toIds) => this.#readOp(ctx, pg => supersedesOutgoingPairsPg(pg, fromIds, toIds)),
      tagsOfAtom: atomId => this.#readOp(ctx, pg => this.#tagsOfAtomPg(pg, atomId)),
      tagsOfAtoms: atomIds => this.#readOp(ctx, pg => this.#tagsOfAtomsPg(pg, atomIds)),
      tagAtomIdsPage: (tagKey, afterAtomId, limit, afterSource) => this.#readOp(ctx, pg => this.#tagAtomIdsPagePg(pg, tagKey, afterAtomId, limit, afterSource)),
      tagKeyPage: opts => this.#readOp(ctx, pg => this.#tagKeyPagePg(pg, opts)),
      markdownTypeNames: () => this.#readOp(ctx, pg => this.#markdownTypeNamesPg(pg)),
      atomIdsByTypesPage: (types, afterId, limit) => this.#readOp(ctx, pg => this.#atomIdsByTypesPagePg(pg, types, afterId, limit)),
      pendingLinksFrom: fromIds => this.#readOp(ctx, pg => this.#pendingLinksFromPg(pg, fromIds)),
      pendingLinksExist: pairs => this.#readOp(ctx, pg => this.#pendingLinksExistPg(pg, pairs)),
      binLinks: binId => this.#readOp(ctx, pg => this.#binLinksPg(pg, binId)),
      placesByUrn: urns => this.#readOp(ctx, pg => this.#placesByUrnPg(pg, urns)),
      childrenByExactNames: pairs => this.#readOp(ctx, pg => this.#childrenByExactNamesPg(pg, pairs)),
      unindexedIds: () => this.#readOp(ctx, pg => this.#unindexedIdsPg(pg)),
      childrenByFoldedKeys: (parentIds, foldedKeys, perKeyLimit) => this.#readOp(ctx, pg => this.#childrenByFoldedKeysPg(pg, parentIds, foldedKeys, perKeyLimit)),
      atomsByFoldedKeys: (foldedKeys, perKeyLimit, totalLimit) => this.#readOp(ctx, pg => this.#atomsByFoldedKeysPg(pg, foldedKeys, perKeyLimit, totalLimit)),
      childrenPlacesBounded: (parentIds, perParentLimit, totalLimit) => this.#readOp(ctx, pg => this.#childrenPlacesBoundedPg(pg, parentIds, perParentLimit, totalLimit)),
      textAuthorsByIds: ids => this.#readOp(ctx, pg => this.#textAuthorsByIdsPg(pg, ids)),
      hasLinkWake: skipKeys => this.#readOp(ctx, pg => this.#hasLinkWakePg(pg, skipKeys)),
      pendingLinksForKey: (key, afterFromId, limit) => this.#readOp(ctx, pg => this.#pendingLinksForKeyPg(pg, key, afterFromId, limit)),
      linkWakeCursor: (afterKey, skipKeys) => this.#readOp(ctx, pg => this.#linkWakeCursorPg(pg, afterKey, skipKeys)),
      linkSweepState: () => this.#readOp(ctx, pg => this.#linkSweepStatePg(pg)),
      atomsForLinkSweep: (afterId, limit) => this.#readOp(ctx, pg => this.#atomsForLinkSweepPg(pg, afterId, limit)),
      hasPendingLinks: () => this.#readOp(ctx, pg => this.#hasPendingLinksPg(pg)),
      pendingLinksPage: (afterFromId, afterKey, limit) => this.#readOp(ctx, pg => this.#pendingLinksPagePg(pg, afterFromId, afterKey, limit)),
      existingFoldedNameKeys: foldedKeys => this.#readOp(ctx, pg => this.#existingFoldedNameKeysPg(pg, foldedKeys)),
      binIdsTaken: binId => this.#readOp(ctx, pg => this.#binIdsTakenPg(pg, binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#binUsagePg(pg, ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, pg => this.#binAtomIdsPg(pg, ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, pg => this.#getDraftPg(pg, userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, pg => this.#listDraftMetasPg(pg, userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, pg => this.#listOpenedPg(pg, userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, pg => this.#isMemberPublicPg(pg, user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, pg => this.#keyFingerprintPg(pg)),
      seedRevision: () => this.#readOp(ctx, pg => this.#seedRevisionPg(pg)),
      vecMeaningConfig: () => this.#readOp(ctx, pg => vecMeaningConfigPg(pg)),
      searchPathsOf: typeName => this.#readOp(ctx, pg => this.#searchPathsOfPg(pg, text(typeName, "type"))),
      reading: work => this.#runReading(work, ctx),
      create: (atom, by) => this.#writeOp(ctx, (pg, ws) => this.#createPg(pg, ws, atom, by)),
      update: (id, change, by) => this.#writeOp(ctx, (pg, ws) => this.#updatePg(pg, ws, id, change, by)),
      move: (id, parent_id, by) => this.#writeOp(ctx, (pg, ws) => this.#movePg(pg, ws, id, parent_id, by)),
      remove: (id, by) => this.#writeOp(ctx, (pg, ws) => this.#removePg(pg, ws, id, by)),
      setKeyFingerprint: fingerprint => this.#writeOp(ctx, pg => this.#setKeyFingerprintPg(pg, fingerprint)),
      setSeedRevision: revision => this.#writeOp(ctx, pg => this.#setSeedRevisionPg(pg, revision)),
      vecSetModel: (model, options) =>
        this.#writeOp(ctx, async (pg, ws) => {
          const res = await vecSetModelPg(pg, model, options);
          ws.vecDim = model !== null ? model.dim : null;
          ws.vecGen = res.gen;
          if (model !== null) ws.vecQueued = true;
          return res;
        }),
      recordAgentTrail: (entry, limits) => this.#writeOp(ctx, pg => this.#recordAgentTrailPg(pg, entry, limits)),
      deleteAgentTrailAndReads: filter => this.#writeOp(ctx, pg => this.#deleteAgentTrailAndReadsPg(pg, filter)),
      purgeExpiredBinStep: (nowMs, limits) => this.#writeOp(ctx, pg => this.#purgeExpiredBinStepPg(pg, nowMs, limits)),
      moveToBin: input => this.#writeOp(ctx, (pg, ws) => this.#moveToBinPg(pg, ws, input)),
      deleteBinEntry: (binId, ownerId, nowMs) => this.#writeOp(ctx, pg => this.#deleteBinEntryPg(pg, binId, ownerId, nowMs)),
      emptyBinStep: (ownerId, nowMs, limits) => this.#writeOp(ctx, pg => this.#emptyBinStepPg(pg, ownerId, nowMs, limits)),
      transferBinToAdmin: removedUserId => this.#writeOp(ctx, pg => this.#transferBinToAdminPg(pg, removedUserId)),
      clearUserDraftsAndOpened: userId => this.#writeOp(ctx, pg => this.#clearUserDraftsAndOpenedPg(pg, userId)),
      insertBulkSubtree: input => this.#writeOp(ctx, (pg, ws) => this.#insertBulkSubtreePg(pg, ws, input)),
      applyEdgeDiff: diff => this.#writeOp(ctx, (pg, ws) => this.#applyEdgeDiffPg(pg, ws, diff)),
      applyBulkEdgeOps: ops => this.#writeOp(ctx, (pg, ws) => this.#applyBulkEdgeOpsPg(pg, ws, ops)),
      enqueueLinkWakes: keys => this.#writeOp(ctx, (pg, ws) => this.#enqueueLinkWakesPg(pg, ws, keys)),
      finishLinkWake: (key, afterFromId, done) => this.#writeOp(ctx, pg => this.#finishLinkWakePg(pg, key, afterFromId, done)),
      setLinkSweepState: patch => this.#writeOp(ctx, pg => this.#setLinkSweepStatePg(pg, patch)),
      backfillTextAuthors: rows => this.#writeOp(ctx, pg => this.#backfillTextAuthorsPg(pg, rows)),
      markLinkSweepNeeded: () => this.#writeOp(ctx, (pg, ws) => this.#markLinkSweepNeededPg(pg, ws)),
      transaction: (work, by) => this.#runTransaction(work, by, false, ctx),
      tryTransaction: (work, by) => this.#runTransaction(work, by, true, ctx),
    };
  }

  // ---- Core CRUD, hierarchy, permissions, changes, and search operations ----

  async #getRowPg(pg: TransactionSQL, id: Id): Promise<Row | null> {
    const [row] = await pg<Row[]>`SELECT * FROM atom WHERE id = ${id}`;
    return row ? normalizeRow(row) : null;
  }

  async #existingPg(pg: TransactionSQL, id: Id): Promise<Row> {
    const row = await this.#getRowPg(pg, id);
    if (!row) throw new AtomError("atom.not_found", id);
    return row;
  }

  async #placeRowPg(pg: TransactionSQL, id: Id): Promise<Place | null> {
    const [row] = await pg<Place[]>`SELECT id, parent_id, path, name, type, system FROM atom WHERE id = ${id}`;
    return row ? normalizePlace(row) : null;
  }

  async #placeByUrnRowPg(pg: TransactionSQL, urn: string): Promise<Place | null> {
    const [row] = await pg<Place[]>`SELECT id, parent_id, path, name, type, system FROM atom WHERE urn = ${urn}`;
    return row ? normalizePlace(row) : null;
  }

  async #childRowPg(pg: TransactionSQL, parent_id: string, name: string): Promise<Row | null> {
    const [row] = await pg<Row[]>`SELECT * FROM atom WHERE coalesce(parent_id, '') = ${parent_id} AND name = ${name}`;
    return row ? normalizeRow(row) : null;
  }

  async #childPlaceRowPg(pg: TransactionSQL, parent_id: string, name: string): Promise<Place | null> {
    const [row] = await pg<Place[]>`
      SELECT id, parent_id, path, name, type, system
      FROM atom
      WHERE coalesce(parent_id, '') = ${parent_id} AND name = ${name}
    `;
    return row ? normalizePlace(row) : null;
  }

  async #createPg(pg: TransactionSQL, ws: PgWriteState, atom: NewAtom, by?: Asked): Promise<Atom> {
    if (typeof atom !== "object" || atom === null) throw new AtomError("input.invalid", "an atom to create: an object");
    const parent_id = textOrNull(atom.parent_id, "parent_id");
    const said = readDoc(atom.doc);
    const config = readConfig(atom.config);
    const urn = readUrn(atom.urn);
    const maker = makerOf(by) ?? ws.by;

    // Single-RTT precheck: parent place, duplicate sibling, duplicate URN, and `types/<said.type>` definition.
    const preRows = await pg<{
      tag: string;
      id: string | null;
      parent_id: string | null;
      path: string | null;
      name: string | null;
      type: string | null;
      system: number | null;
      urn: string | null;
    }[]>`
      SELECT 'parent' AS tag, id, parent_id, path, name, type, system, urn
      FROM atom WHERE ${parent_id !== null} AND id = ${parent_id ?? ""}
      UNION ALL
      SELECT 'dup' AS tag, id, parent_id, path, name, type, system, urn
      FROM atom WHERE coalesce(parent_id, '') = ${parent_id ?? ROOTS} AND name = ${said.name}
      UNION ALL
      SELECT 'urn' AS tag, id, parent_id, path, name, type, system, urn
      FROM atom WHERE ${urn !== null} AND urn = ${urn ?? ""}
      UNION ALL
      SELECT 'typedef' AS tag, c.id, c.parent_id, c.path, c.name, c.type, c.system, c.urn
      FROM atom p
      JOIN atom c ON coalesce(c.parent_id, '') = p.id
      WHERE p.urn = 'types' AND c.type = 'atom.type' AND c.name = ${said.type}
    `;

    let parent: Place | null = null;
    let hasDup = false;
    let hasUrn = false;
    let typeDefFound = false;
    let typeDefBuiltIn = false;
    for (const r of preRows) {
      if (r.tag === "parent" && r.id !== null) {
        parent = normalizePlace({
          id: r.id,
          parent_id: r.parent_id,
          path: r.path!,
          name: r.name!,
          type: r.type!,
          system: r.system!,
        });
      } else if (r.tag === "dup") {
        hasDup = true;
      } else if (r.tag === "urn") {
        hasUrn = true;
      } else if (r.tag === "typedef") {
        typeDefFound = true;
        if (isNonSearchableBuiltinTypeUrn(r.urn)) typeDefBuiltIn = true;
      }
    }

    if (parent_id !== null) {
      if (!parent) throw new AtomError("atom.parent_not_found", parent_id);
      if (levelOf(parent.path) >= DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);
    }
    if (hasDup) throw new AtomError("atom.name_taken", said.name);
    if (urn !== null && hasUrn) throw new AtomError("atom.urn_taken", urn);
    small(said);
    await this.#placedPg(pg, parent, said.type);
    await this.#roomPg(pg, parent, said.type);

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

    const isIndexed = await this.#indexedPg(pg, row.path, urn, ws);
    if (this.#onCommit.size > 0) ws.committedPaths.push(row.path);
    if (ws.changeLast === null) {
      const [maxRow] = await pg<{ n: string | null }[]>`SELECT max(number) AS n FROM change`;
      ws.changeLast = maxRow?.n !== null && maxRow?.n !== undefined ? Number(maxRow.n) : 0;
    }
    ws.changeLast++;
    ws.changeDirty = true;
    const changeNum = ws.changeLast;

    if (isIndexed) {
      const keys = nameIndexKeysOf(row.name);
      const dels = delKeysOfName(row.name);
      const folded = nameIndexText(fold(row.name));
      const plain = nameIndexText(strip(row.name));
      const nameTrgm = trigramsOf(folded);
      const plainTrgm = trigramsOf(plain);
      const kWords = keys.map(x => x[0]);
      const kKeys = keys.map(x => x[1]);
      // Single-RTT atomic writable CTE: atom + name_key + name_del + name_text + change.
      await this.#writeAtomPg(pg, ws, {
        kind: "insertWithChange",
        row,
        changeNum,
        maker,
        indexData: { kWords, kKeys, dels, folded, plain, nameTrgm, plainTrgm },
      });
      if (!typeDefBuiltIn) {
        ws.freshCreated.set(id, { type: row.type, doc: row.doc, indexed: true });
        if (typeDefFound) {
          ws.bodyOps.push(id);
          if (ws.vecDim !== null) ws.vecOps.push(id);
        }
      }
      if (
        row.doc.includes('"tags"') &&
        (row.type === "atom.file.markdown" || (typeDefFound && !typeDefBuiltIn && (await this.#isMarkdownTypePg(pg, row.type))))
      ) {
        await this.#replaceFrontmatterTagsPg(pg, id, extractFrontmatterTagsFromDocJson(row.doc));
      }
    } else {
      await this.#writeAtomPg(pg, ws, {
        kind: "insertWithChange",
        row,
        changeNum,
        maker,
      });
    }
    if (await this.#touchesTypesPg(pg, parent_id, row.type, urn)) ws.typesTouched = true;
    return toAtom(row);
  }

  async #getPg(pg: TransactionSQL, id: Id): Promise<Atom | null> {
    const row = await this.#getRowPg(pg, text(id, "id"));
    return row ? toAtom(row) : null;
  }

  async #getManyPg(pg: TransactionSQL, ids: readonly Id[]): Promise<Atom[]> {
    if (!Array.isArray(ids)) throw new AtomError("input.invalid", "ids: an array of atom ids");
    if (ids.length > PAGE_LIMIT) throw new AtomError("input.invalid", `ids: at most ${PAGE_LIMIT}`);
    if (ids.length === 0) return [];
    const clean: Id[] = [];
    for (let i = 0; i < ids.length; i++) {
      clean.push(text(ids[i], "id"));
    }
    const unique = [...new Set(clean)];
    const rows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(unique, "TEXT")})`;
    const byId = new Map(rows.map(r => [r.id, toAtom(normalizeRow(r))]));
    const out: Atom[] = [];
    for (const id of clean) {
      const found = byId.get(id);
      if (found !== undefined) out.push(found);
    }
    return out;
  }

  async #childPg(pg: TransactionSQL, parent_id: Id | null, name: string): Promise<Atom | null> {
    const row = await this.#childRowPg(pg, textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name"));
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

  async #childrenPg(pg: TransactionSQL, parent_id: Id | null, page?: PageRequest): Promise<Page> {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const list = listOf("children:2", parent);
    const oldList = listOf("children", parent);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    const rows =
      from === null
        ? await pg<Row[]>`
            SELECT * FROM atom
            WHERE (coalesce(parent_id, '') COLLATE "C") = ${parent}
              AND (sort_key COLLATE "C", name COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C")
            ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
            LIMIT ${limit + 1}
          `
        : await pg<Row[]>`
            SELECT * FROM atom
            WHERE (coalesce(parent_id, '') COLLATE "C") = ${parent}
              AND (sort_key COLLATE "C", name COLLATE "C") > (
                coalesce(
                  (SELECT sort_key FROM atom WHERE (coalesce(parent_id, '') COLLATE "C") = ${parent} AND (name COLLATE "C") = ${from}),
                  ${sortKey(from)}
                ) COLLATE "C",
                ${from}::text COLLATE "C"
              )
            ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
            LIMIT ${limit + 1}
          `;
    return this.#page(rows.map(normalizeRow), limit, row => this.#marks.seal(list, row.name));
  }

  async #subtreePg(pg: TransactionSQL, id: Id, page?: PageRequest): Promise<Page> {
    const top = await this.#getRowPg(pg, text(id, "id"));
    const { after, limit } = asked(page);
    if (!top) {
      if (after !== null) throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
      return { atoms: [], next: null };
    }
    const list = listOf("subtree", top.path);
    const { lower, upper } = below(top.path);
    const from = after === null ? null : this.#marks.open(list, after);
    const rangeStart = from === null || from < lower ? lower : from;
    const rangeRows = await pg<Row[]>`
      SELECT * FROM atom
      WHERE path > ${rangeStart} AND path < ${upper}
      ORDER BY path ASC
      LIMIT ${limit + 1}
    `;
    const rows: Row[] = from === null ? [top, ...rangeRows.map(normalizeRow)] : rangeRows.map(normalizeRow);
    return this.#page(rows, limit, row => this.#marks.seal(list, row.path));
  }

  async #byUrnPg(pg: TransactionSQL, urn: string): Promise<Atom | null> {
    const [row] = await pg<Row[]>`SELECT * FROM atom WHERE urn = ${text(urn, "urn")}`;
    return row ? toAtom(normalizeRow(row)) : null;
  }

  async #updatePg(pg: TransactionSQL, ws: PgWriteState, id: Id, change: AtomChange, by?: Asked): Promise<Atom> {
    if (typeof change !== "object" || change === null) throw new AtomError("input.invalid", "a change: an object");
    const given: { doc?: unknown; config?: unknown; urn?: unknown; expecting?: unknown } = change;
    const { doc, config: newConfig, urn: newUrn } = given;
    const expecting = readExpecting(given.expecting);
    const maker = makerOf(by) ?? ws.by;
    const row = await this.#existingPg(pg, text(id, "id"));
    if (expecting !== null && expecting !== row.revision) throw new AtomError("atom.changed", id);

    const said = doc === undefined ? null : readDoc(doc);
    if (said) small(said);
    if (said && said.name !== row.name && (await this.#childPlaceRowPg(pg, row.parent_id ?? ROOTS, said.name))) {
      throw new AtomError("atom.name_taken", said.name);
    }
    const config = newConfig === undefined ? row.config : readConfig(newConfig);
    const urn = newUrn === undefined ? row.urn : readUrn(newUrn);
    if (urn !== null && urn !== row.urn && (await this.#placeByUrnRowPg(pg, urn))) {
      throw new AtomError("atom.urn_taken", urn);
    }
    if (said && said.type !== row.type && (FIXED.has(row.type) || FIXED.has(said.type))) {
      throw fixed("is made as what it is, and stays it");
    }
    if (said && row.type === GRANT_LIST && said.name !== row.name) throw fixed("a grant list keeps its name");
    if (row.urn !== null && (await this.#keptPg(pg)).some(place => place.id === row.id)) {
      if (urn !== row.urn || (said && (said.name !== row.name || said.type !== row.type || (said.system ? 1 : 0) !== row.system))) {
        throw kept(row.urn, "keeps its urn, its name, its type and its system mark");
      }
    }

    const listed = await this.#listedPg(pg);
    const listedNow = urn !== null && listed.includes(urn);
    const listedBefore = row.urn !== null && listed.includes(row.urn);
    const wasIndexed = await this.#indexedPg(pg, row.path, row.urn);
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
      updated_via: maker === null ? (row.updated_via ?? null) : maker.via,
      // GR1: `text_by`/`text_via` change only when `doc.text` changes; system writer writes `""`/`null`; removing text writes `null`/`null`.
      text_by: textChanged ? (said.text !== null ? (maker?.user ?? "") : null) : (row.text_by ?? null),
      text_via: textChanged ? (said.text !== null ? (maker?.via ?? null) : null) : (row.text_via ?? null),
    };
    const renamed = updated.name !== row.name;
    const typeChanged = updated.type !== row.type;
    if (
      typeChanged &&
      said !== null &&
      said.text !== null &&
      (await this.#isMarkdownTypePg(pg, updated.type)) &&
      !(await this.#isMarkdownTypePg(pg, row.type))
    ) {
      // GR10: retyping into Markdown re-attributes `text_by`/`text_via` to the retyper so
      // frontmatter `supersedes:` can never resolve under a previous non-Markdown author's rights.
      updated.text_by = maker?.user ?? "";
      updated.text_via = maker?.via ?? null;
    }
    if (listedNow !== listedBefore) {
      const { lower: under, upper: over } = below(row.path);
      await this.#unindexBelowPg(pg, ws, row.path, under, over);
      if (listedNow) {
        const goneRows = await pg<{ id: string }[]>`
          SELECT id FROM atom WHERE path = ${row.path} OR (path >= ${under} AND path < ${over})
        `;
        const goneIds = goneRows.map(r => r.id);
        // SM7 (Format 19): drop queued/stored vectors for the kept-out subtree.
        if (ws.vecGen !== null && goneIds.length > 0) await vecDropSubtreeByIdsPg(pg, goneIds, ws.vecGen);
        await this.#cleanGoingLinksPg(pg, ws, goneIds);
      }
      await this.#writeAtomPg(pg, ws, { kind: "update", row: updated });
      const subRows = await pg<{ id: string; path: string; name: string; type: string; urn: string | null }[]>`
        SELECT id, path, name, type, urn FROM atom WHERE path = ${row.path} OR (path >= ${under} AND path < ${over})
      `;
      const unindexed = await this.#vecHost().loadUnindexedPaths(pg);
      const searchableByType = new Map<string, boolean>();
      const mdByType = new Map<string, boolean>();
      const tagCandidateIds: string[] = [];
      for (const atom of subRows) {
        if (isIndexedFromPaths(unindexed, atom.path, atom.urn)) {
          await this.#indexPg(pg, ws, atom.id, atom.name);
          if (listedBefore) {
            if (ws.vecDim !== null) {
              let searchable = searchableByType.get(atom.type);
              if (searchable === undefined) {
                searchable = (await this.#searchPathsOfPg(pg, atom.type)).length > 0;
                searchableByType.set(atom.type, searchable);
              }
              if (searchable) ws.vecOps.push(atom.id);
            }
            let isMd = mdByType.get(atom.type);
            if (isMd === undefined) {
              isMd = await this.#isMarkdownTypePg(pg, atom.type);
              mdByType.set(atom.type, isMd);
            }
            if (isMd) tagCandidateIds.push(atom.id);
          }
        }
      }
      if (tagCandidateIds.length > 0) {
        for (let i = 0; i < tagCandidateIds.length; i += 500) {
          const chunk = tagCandidateIds.slice(i, i + 500);
          const tagDocs = await pg<{ id: string; doc: string }[]>`
            SELECT id, doc FROM atom WHERE id = ANY(${pg.array(chunk, "TEXT")}) AND strpos(doc, '"tags"') > 0
          `;
          for (const r of tagDocs) {
            await this.#replaceFrontmatterTagsPg(pg, r.id, extractFrontmatterTagsFromDocJson(r.doc));
          }
        }
      }
    } else {
      await this.#writeAtomPg(pg, ws, { kind: "update", row: updated });
      const isIndexed = await this.#indexedPg(pg, row.path, urn, ws);
      if (wasIndexed && (!isIndexed || renamed)) await this.#unindexNamePg(pg, ws, id, row.name);
      if (isIndexed && (!wasIndexed || renamed)) await this.#indexNamePg(pg, ws, id, updated.name);
      ws.freshCreated.delete(id);
      if (wasIndexed || isIndexed) ws.bodyOps.push(id);
      if (
        ws.vecDim !== null &&
        isIndexed &&
        (renamed || !docUnchanged || typeChanged || !wasIndexed) &&
        ((await this.#searchPathsOfPg(pg, updated.type)).length > 0 || (await this.#searchPathsOfPg(pg, row.type)).length > 0)
      ) {
        ws.vecOps.push(id);
      }
      if (wasIndexed && !isIndexed) {
        const { lower: under, upper: over } = below(row.path);
        if (ws.vecGen !== null) await vecDropSubtreeByPathPg(pg, row.path, under, over, ws.vecGen);
        const goneRows = await pg<{ id: string }[]>`
          SELECT id FROM atom WHERE path = ${row.path} OR (path >= ${under} AND path < ${over})
        `;
        await this.#deleteAllTagsPg(pg, goneRows.map(r => r.id));
      } else if (isIndexed && (!docUnchanged || typeChanged || !wasIndexed)) {
        await this.#syncTagsOnSavePg(pg, id, row.doc, row.type, updated.doc, updated.type, wasIndexed, isIndexed);
      }
    }

    if ((await this.#touchesTypesPg(pg, row.parent_id, row.type, row.urn)) || (await this.#touchesTypesPg(pg, row.parent_id, updated.type, urn))) {
      ws.typesTouched = true;
    }
    const was = updated.name !== row.name || updated.type !== row.type ? { name: row.name, type: row.type } : undefined;
    await this.#changedPg(pg, ws, "updated", updated, maker, { was });
    return toAtom(updated);
  }

  async #movePg(pg: TransactionSQL, ws: PgWriteState, id: Id, parent_id: Id | null, by?: Asked): Promise<Atom> {
    const to = textOrNull(parent_id, "parent_id");
    const maker = makerOf(by) ?? ws.by;
    const row = await this.#existingPg(pg, text(id, "id"));
    const { lower, upper } = below(row.path);

    let parent: Place | null = null;
    if (to !== null) {
      parent = await this.#placeRowPg(pg, to);
      if (!parent) throw new AtomError("atom.parent_not_found", to);
      if (isAtOrUnder(parent.path, row.path)) throw new AtomError("atom.cycle", `${id} under ${to}`);
    }
    const [deep] = await pg<{ n: number | null }[]>`
      SELECT max(length(path) - length(replace(path, '/', '')))::int AS n
      FROM atom
      WHERE path = ${row.path} OR (path > ${lower} AND path < ${upper})
    `;
    const levels = (deep?.n ?? 0) + 1 - levelOf(row.path);
    const level = (parent === null ? 0 : levelOf(parent.path)) + 1;
    if (level + levels > DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);

    const sibling = await this.#childPlaceRowPg(pg, to ?? ROOTS, row.name);
    if (sibling && sibling.id !== id) throw new AtomError("atom.name_taken", row.name);
    if (FIXED.has(row.type) && to !== row.parent_id) throw fixed("is not moved");
    if (to !== row.parent_id) {
      const held = (await this.#keptPg(pg)).find(place => isAtOrUnder(place.path, row.path));
      if (held) throw kept(held.urn, "is not moved, nor what it lies in");
    }

    const path = pathUnder(parent?.path ?? null, id);
    if ((await this.#indexedPg(pg, row.path, row.urn)) !== (await this.#indexedPg(pg, path, row.urn))) {
      throw new AtomError("input.invalid", "nothing is moved into or out of a folder kept out of the index of names");
    }
    await pg`
      UPDATE atom
      SET path = ${path} || substr(path, ${row.path.length + 1})
      WHERE path = ${row.path} OR (path > ${lower} AND path < ${upper})
    `;
    const revision = row.revision + 1;
    const updated_at = later(row.updated_at);
    const updated_by = maker === null ? row.updated_by : maker.user;
    const updated_via = maker === null ? (row.updated_via ?? null) : maker.via;
    await pg`
      UPDATE atom
      SET parent_id = ${to}, revision = ${revision}, updated_at = ${updated_at}, updated_by = ${updated_by}, updated_via = ${updated_via}
      WHERE id = ${id}
    `;
    ws.freshCreated.clear();
    if (await this.#indexedPg(pg, path, row.urn, ws)) {
      const [hasText] = await pg`SELECT 1 FROM atom_text WHERE id = ${id}`;
      if (hasText || (await this.#searchPathsOfPg(pg, row.type)).length > 0) {
        ws.bodyOps.push(id);
      }
    }
    if ((await this.#touchesTypesPg(pg, row.parent_id, row.type, row.urn)) || (await this.#touchesTypesPg(pg, to, row.type, row.urn))) {
      ws.typesTouched = true;
    }
    const moved: Row = { ...row, parent_id: to, path, revision, updated_at, updated_by, updated_via };
    await this.#changedPg(pg, ws, "moved", moved, maker, { from: { parent_id: row.parent_id, path: row.path } });
    return toAtom(moved);
  }

  async #removePg(pg: TransactionSQL, ws: PgWriteState, id: Id, by?: Asked, keepDraftsAndOpened = false): Promise<number> {
    const maker = makerOf(by) ?? ws.by;
    const row = await this.#existingPg(pg, text(id, "id"));
    const { lower, upper } = below(row.path);
    const held = (await this.#keptPg(pg)).find(place => isAtOrUnder(place.path, row.path));
    if (held) throw kept(held.urn, "is not removed, nor what it lies in");
    const [cnt] = await pg<{ n: string | number }[]>`
      SELECT count(*)::int AS n FROM atom WHERE path = ${row.path} OR (path > ${lower} AND path < ${upper})
    `;
    const removed = Number(cnt?.n ?? 0);

    const lists = await this.#placeByUrnRowPg(pg, "rbac");
    if (lists && !isAtOrUnder(lists.path, row.path)) {
      const govLists = await pg<{ id: string; path: string }[]>`
        SELECT list.id, list.path
        FROM atom list
        JOIN atom target ON target.id = list.name
        WHERE coalesce(list.parent_id, '') = ${lists.id}
          AND list.type = 'atom.rbac'
          AND (target.path = ${row.path} OR (target.path > ${lower} AND target.path < ${upper}))
      `;
      if (govLists.length > 0) {
        // #297: remove all governed grant lists and their descendants in bulk (1 statement per table per batch).
        const allGovRows: { id: string; name: string }[] = [];
        for (let i = 0; i < govLists.length; i += 1000) {
          const slice = govLists.slice(i, i + 1000);
          const paths = slice.map(l => l.path);
          const lowers = slice.map(l => below(l.path).lower);
          const uppers = slice.map(l => below(l.path).upper);
          const found = await pg<{ id: string; name: string }[]>`
            SELECT a.id, a.name
            FROM atom a
            JOIN UNNEST(
              ${pg.array(paths, "TEXT")}::text[],
              ${pg.array(lowers, "TEXT")}::text[],
              ${pg.array(uppers, "TEXT")}::text[]
            ) AS g(p, lo, hi)
              ON a.path = g.p OR (a.path > g.lo AND a.path < g.hi)
          `;
          for (const r of found) allGovRows.push(r);
        }
        await this.#unindexRowsPg(pg, ws, allGovRows);
        for (let i = 0; i < allGovRows.length; i += 1000) {
          const ids = allGovRows.slice(i, i + 1000).map(r => r.id);
          await pg`DELETE FROM atom WHERE id = ANY(${pg.array(ids, "TEXT")})`;
        }
      }
    }

    const typesFolder = await this.#placeByUrnRowPg(pg, "types");
    if ((await this.#touchesTypesPg(pg, row.parent_id, row.type, row.urn)) || (typesFolder !== null && isAtOrUnder(typesFolder.path, row.path))) {
      ws.typesTouched = true;
    }
    await this.#unindexBelowPg(pg, ws, row.path, lower, upper);
    // A50: delete `atom` rows before `draft`/`opened` so lock order matches `recordOpened` (`atom FOR KEY SHARE -> opened`) with zero deadlocks or resurrections.
    const removedRows = await pg<{ id: string }[]>`
      DELETE FROM atom WHERE path = ${row.path} OR (path > ${lower} AND path < ${upper}) RETURNING id
    `;
    if (removedRows.length > 0) {
      // SM7 (Format 19): delete `vec_queue` + `atom_vec` and bump `vec_state` (rows = 0) when meaning was enabled.
      if (ws.vecGen !== null) await vecDropSubtreeByIdsPg(pg, removedRows.map(r => r.id), ws.vecGen);
      // GR1–GR2 (Format 18): clean wake cursors, outgoing edges, pending rows, demote incoming `'link'` rows to pending, and remove remaining incoming edges in one tx.
      await this.#cleanGoingLinksPg(pg, ws, removedRows.map(r => r.id));
    }
    if (!keepDraftsAndOpened && removedRows.length > 0) {
      for (let i = 0; i < removedRows.length; i += 1000) {
        const ids = removedRows.slice(i, i + 1000).map(r => r.id);
        await pg`DELETE FROM draft WHERE atom_id = ANY(${pg.array(ids, "TEXT")})`;
        await pg`DELETE FROM opened WHERE atom_id = ANY(${pg.array(ids, "TEXT")})`;
      }
    }
    await this.#changedPg(pg, ws, "removed", { ...row, updated_at: later(row.updated_at) }, maker, { atoms: removed });
    return removed;
  }

  async #changesPg(pg: TransactionSQL, from: number, most: number): Promise<Changes> {
    const [lastRow] = await pg<{ n: string | null }[]>`SELECT max(number) AS n FROM change`;
    const [firstRow] = await pg<{ n: string | null }[]>`SELECT min(number) AS n FROM change`;
    const last = lastRow?.n !== null && lastRow?.n !== undefined ? Number(lastRow.n) : 0;
    const first = firstRow?.n !== null && firstRow?.n !== undefined ? Number(firstRow.n) : last + 1;
    if (from > last || from < first - 1) return { changes: [], first, last, missed: true };
    const rows = await pg<PgChangeRow[]>`
      SELECT number, kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms, for_user, allowed_by
      FROM change
      WHERE number > ${from}
      ORDER BY number ASC
      LIMIT ${most}
    `;
    return { changes: rows.map(toChange), first, last, missed: false };
  }

  async #governingPublicPg(pg: TransactionSQL, atom_id: Id): Promise<Id | null> {
    const atom = await this.#placeRowPg(pg, text(atom_id, "atom_id"));
    const who = await this.#whoPg(pg);
    if (!atom || !who) return null;
    const list = await this.#governingPg(pg, who, atom.path);
    return list === null ? null : (await this.#placeRowPg(pg, list))!.name;
  }

  async #listedBelowPg(pg: TransactionSQL, atom_id: Id, limit: number): Promise<Id[]> {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LOOK_AT_MOST) {
      throw new AtomError("input.invalid", `limit: a whole number from 1 to ${LOOK_AT_MOST}`);
    }
    const atom = await this.#placeRowPg(pg, text(atom_id, "atom_id"));
    const who = await this.#whoPg(pg);
    if (!atom || !who) return [];
    const { lower, upper } = below(atom.path);
    const rows = await pg<{ name: string }[]>`
      SELECT list.name
      FROM atom list
      JOIN atom target ON target.id = list.name
      WHERE coalesce(list.parent_id, '') = ${who.lists}
        AND list.type = 'atom.rbac'
        AND (target.path = ${atom.path} OR (target.path > ${lower} AND target.path < ${upper}))
      ORDER BY list.name ASC
      LIMIT ${limit}
    `;
    return rows.map(r => r.name);
  }

  async #ofTypeAtLeastPg(pg: TransactionSQL, type: string, n: number): Promise<boolean> {
    const offset = counted(n, COUNTED_AT_MOST) - 1;
    const [row] = await pg`SELECT 1 FROM atom WHERE type = ${text(type, "type")} LIMIT 1 OFFSET ${offset}`;
    return Boolean(row);
  }

  async #childrenOfTypeAtLeastPg(pg: TransactionSQL, parent_id: Id | null, type: string, n: number): Promise<boolean> {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const offset = counted(n, COUNTED_AT_MOST) - 1;
    const [row] = await pg`
      SELECT 1 FROM atom
      WHERE coalesce(parent_id, '') = ${parent} AND type = ${text(type, "type")}
      LIMIT 1 OFFSET ${offset}
    `;
    return Boolean(row);
  }

  async #typesOfChildrenPg(pg: TransactionSQL, parent_id: Id | null, limit: number): Promise<string[]> {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const most = counted(limit);
    const types: string[] = [];
    let after = "";
    while (types.length < most) {
      const [next] = await pg<{ type: string }[]>`
        SELECT type FROM atom
        WHERE coalesce(parent_id, '') = ${parent} AND type > ${after}
        ORDER BY type ASC
        LIMIT 1
      `;
      if (!next) break;
      types.push(next.type);
      after = next.type;
    }
    return types;
  }

  async #namesOfChildrenPg(pg: TransactionSQL, parent_id: Id | null, limit: number, after?: string): Promise<string[]> {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const from = after === undefined ? "" : text(after, "after");
    const rows = await pg<{ name: string }[]>`
      SELECT name FROM atom
      WHERE coalesce(parent_id, '') = ${parent} AND name > ${from}
      ORDER BY name ASC
      LIMIT ${counted(limit)}
    `;
    return rows.map(r => r.name);
  }

  async #keyFingerprintPg(pg: TransactionSQL): Promise<string | null> {
    const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'key_fingerprint'`;
    return row?.value ?? null;
  }

  async #setKeyFingerprintPg(pg: TransactionSQL, fingerprint: string): Promise<void> {
    const val = text(fingerprint, "fingerprint");
    const prev = await this.#keyFingerprintPg(pg);
    await pg`
      INSERT INTO store (name, value) VALUES ('key_fingerprint', ${val})
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
    // CL9, A45: key replacement atomically clears all sealed `ephemeral` rows inside the same transaction.
    if (prev !== val) {
      await pg`DELETE FROM ephemeral`;
    }
  }

  async #seedRevisionPg(pg: TransactionSQL): Promise<number | null> {
    const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'seed_revision'`;
    if (!row) return null;
    if (!/^(0|[1-9]\d*)$/.test(row.value)) throw new AtomError("store.failed", "seed_revision in store is not a whole number");
    const n = Number(row.value);
    if (!Number.isSafeInteger(n)) throw new AtomError("store.failed", "seed_revision in store is out of range");
    return n;
  }

  async #setSeedRevisionPg(pg: TransactionSQL, revision: number): Promise<void> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw new AtomError("input.invalid", "revision: a whole number, 0 or more");
    }
    await pg`
      INSERT INTO store (name, value) VALUES ('seed_revision', ${String(revision)})
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
  }

  async #canPg(pg: TransactionSQL, user_id: Id, permission: string, atom_id: Id): Promise<boolean> {
    const user = text(user_id, "user_id");
    const id = text(atom_id, "atom_id");
    const ask = await this.#askerPg(pg, permission);
    const atom = await this.#placeRowPg(pg, id);
    if (!atom) return false;
    const who = await this.#whoPg(pg);
    if (!who) return false;
    const list = await this.#governingPg(pg, who, atom.path);
    const permission_id = await ask(atom);
    return list !== null && permission_id !== null && (await this.#holdsPg(pg, who, list, user, permission_id)) === true;
  }

  async #canManyPg(
    pg: TransactionSQL,
    user_id: Id,
    permissions: readonly string[],
    atom_ids: readonly Id[],
  ): Promise<Map<Id, ReadonlySet<string>>> {
    const user = text(user_id, "user_id");
    const asks: Array<{ name: string; ask: (place: Place) => Promise<Id | null> }> = [];
    for (const p of permissions) {
      asks.push({ name: p, ask: await this.#askerPg(pg, p) });
    }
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
    const who = await this.#whoPg(pg);
    if (!who) return result;

    // Cross-batch caches (500-ID batches): fetch rows in bulk, decide in TypeScript with the exact same P-rules as `#canPg`.
    const listByTarget = new Map<Id, Id | null>();
    const grantsByList = new Map<Id, { directRoleId: string | null; groupGrants: Array<{ name: Id; roleId: string | null }> }>();
    const groupMemberCache = new Map<Id, boolean>();
    const roleChecked = new Set<Id>();
    const validRoleIdsLoaded = new Set<Id>();
    const roleHoldsCache = new Map<string, boolean>();
    const neededPermIds = new Set<Id>();

    const BATCH = 500;
    for (let i = 0; i < uniqueIds.length; i += BATCH) {
      const batchIds = uniqueIds.slice(i, i + BATCH);
      const rawPlaces = await pg<Place[]>`
        SELECT id, parent_id, path, name, type, system
        FROM atom
        WHERE id = ANY(${pg.array(batchIds, "TEXT")})
      `;
      if (rawPlaces.length === 0) continue;
      const placeRows = rawPlaces.map(normalizePlace);

      // Resolve all permission IDs needed for this batch (handles P18 system.* mapping via `#askerPg`).
      const batchPermIds: Array<Map<string, Id | null>> = [];
      const newPermIds: Id[] = [];
      for (const atom of placeRows) {
        const perAtom = new Map<string, Id | null>();
        for (const { name, ask } of asks) {
          const pid = await ask(atom);
          perAtom.set(name, pid);
          if (pid !== null && !neededPermIds.has(pid)) {
            neededPermIds.add(pid);
            newPermIds.push(pid);
          }
        }
        batchPermIds.push(perAtom);
      }
      // If a new permission_id appeared (e.g. first system atom in a later batch), reload already-verified valid roles for it.
      if (newPermIds.length > 0 && validRoleIdsLoaded.size > 0 && who.roles !== null) {
        const existingRoles = [...validRoleIdsLoaded];
        const extra = await pg<{ parent_id: string; name: string }[]>`
          SELECT parent_id, name FROM atom
          WHERE coalesce(parent_id, '') = ANY(${pg.array(existingRoles, "TEXT")})
            AND name = ANY(${pg.array(newPermIds, "TEXT")})
            AND type = 'atom.role.permission'
        `;
        for (const r of extra) roleHoldsCache.set(`${r.parent_id}\0${r.name}`, true);
      }

      // Bulk-fetch grant lists for every ancestor/self ID on the paths of this batch.
      const missingTargets: Id[] = [];
      const seenMissing = new Set<Id>();
      for (const atom of placeRows) {
        for (const seg of atom.path.split(SEPARATOR)) {
          if (!listByTarget.has(seg) && !seenMissing.has(seg)) {
            seenMissing.add(seg);
            missingTargets.push(seg);
          }
        }
      }
      if (missingTargets.length > 0) {
        const foundLists = await this.#listsForMapPg(pg, who.lists, missingTargets);
        for (const t of missingTargets) listByTarget.set(t, foundLists.get(t) ?? null);
      }

      // Compute nearest governing list per atom using the exact same deepest-path walk as `#governingPg`.
      const governingListIds: Array<Id | null> = [];
      const newListIds: Id[] = [];
      const seenNewList = new Set<Id>();
      for (const atom of placeRows) {
        const segs = atom.path.split(SEPARATOR);
        let nearest: Id | null = null;
        for (let k = segs.length - 1; k >= 0; k--) {
          const lid = listByTarget.get(segs[k]!);
          if (lid !== undefined && lid !== null) {
            nearest = lid;
            break;
          }
        }
        governingListIds.push(nearest);
        if (nearest !== null && !grantsByList.has(nearest) && !seenNewList.has(nearest)) {
          seenNewList.add(nearest);
          newListIds.push(nearest);
        }
      }

      // Bulk-fetch direct user grants + group grants for every new governing list in this batch.
      if (newListIds.length > 0) {
        for (const lid of newListIds) grantsByList.set(lid, { directRoleId: null, groupGrants: [] });
        const grantRows = await pg<{ parent_id: string; type: string; name: string; doc: string }[]>`
          SELECT parent_id, type, name, doc
          FROM atom
          WHERE coalesce(parent_id, '') = ANY(${pg.array(newListIds, "TEXT")})
            AND ((type = ${GRANT_TO_USER} AND name = ${user}) OR type = ${GRANT_TO_GROUP})
          ORDER BY parent_id ASC, name ASC
        `;
        for (const g of grantRows) {
          const bucket = grantsByList.get(g.parent_id)!;
          if (g.type === GRANT_TO_USER) {
            bucket.directRoleId = roleOf(g.doc);
          } else if (g.type === GRANT_TO_GROUP && bucket.groupGrants.length < GROUP_GRANTS_LIMIT) {
            bucket.groupGrants.push({ name: g.name, roleId: roleOf(g.doc) });
          }
        }
      }

      // Bulk-resolve group memberships for any new groups referenced by lists in this batch (same checks as `#isMemberPg`).
      const newGroupIds: Id[] = [];
      const seenNewGroup = new Set<Id>();
      for (const lid of newListIds) {
        const bucket = grantsByList.get(lid)!;
        for (const g of bucket.groupGrants) {
          if (!groupMemberCache.has(g.name) && !seenNewGroup.has(g.name)) {
            seenNewGroup.add(g.name);
            newGroupIds.push(g.name);
          }
        }
      }
      if (newGroupIds.length > 0) {
        for (const gid of newGroupIds) groupMemberCache.set(gid, false);
        if (who.groups !== null) {
          const validGroups = await pg<{ id: string }[]>`
            SELECT id FROM atom
            WHERE id = ANY(${pg.array(newGroupIds, "TEXT")})
              AND type = 'atom.group'
              AND parent_id = ${who.groups}
          `;
          if (validGroups.length > 0) {
            const validIds = validGroups.map(g => g.id);
            const memberFolders = await pg<{ id: string; parent_id: string }[]>`
              SELECT id, parent_id FROM atom
              WHERE coalesce(parent_id, '') = ANY(${pg.array(validIds, "TEXT")})
                AND name = ${MEMBERS}
                AND type = 'atom.group.member.folder'
            `;
            if (memberFolders.length > 0) {
              const folderToGroup = new Map<Id, Id>();
              for (const mf of memberFolders) folderToGroup.set(mf.id, mf.parent_id);
              const folderIds = memberFolders.map(mf => mf.id);
              const memberships = await pg<{ parent_id: string }[]>`
                SELECT parent_id FROM atom
                WHERE coalesce(parent_id, '') = ANY(${pg.array(folderIds, "TEXT")})
                  AND name = ${user}
                  AND type = 'atom.group.member'
              `;
              for (const m of memberships) {
                const gid = folderToGroup.get(m.parent_id);
                if (gid !== undefined) groupMemberCache.set(gid, true);
              }
            }
          }
        }
      }

      // Bulk-resolve valid roles and their permissions for any candidate role IDs not yet checked (same checks as `#roleHoldsPg`).
      const newRoleIds: Id[] = [];
      const seenNewRole = new Set<Id>();
      for (const lid of newListIds) {
        const bucket = grantsByList.get(lid)!;
        if (bucket.directRoleId !== null && !roleChecked.has(bucket.directRoleId) && !seenNewRole.has(bucket.directRoleId)) {
          seenNewRole.add(bucket.directRoleId);
          newRoleIds.push(bucket.directRoleId);
        }
        for (const g of bucket.groupGrants) {
          if (groupMemberCache.get(g.name) === true && g.roleId !== null && !roleChecked.has(g.roleId) && !seenNewRole.has(g.roleId)) {
            seenNewRole.add(g.roleId);
            newRoleIds.push(g.roleId);
          }
        }
      }
      if (newRoleIds.length > 0) {
        for (const rid of newRoleIds) roleChecked.add(rid);
        if (who.roles !== null) {
          const validRoles = await pg<{ id: string }[]>`
            SELECT id FROM atom
            WHERE id = ANY(${pg.array(newRoleIds, "TEXT")})
              AND type = 'atom.role'
              AND parent_id = ${who.roles}
          `;
          if (validRoles.length > 0) {
            const validRoleIds = validRoles.map(r => r.id);
            for (const rid of validRoleIds) validRoleIdsLoaded.add(rid);
            if (neededPermIds.size > 0) {
              const permArr = [...neededPermIds];
              const rolePerms = await pg<{ parent_id: string; name: string }[]>`
                SELECT parent_id, name FROM atom
                WHERE coalesce(parent_id, '') = ANY(${pg.array(validRoleIds, "TEXT")})
                  AND name = ANY(${pg.array(permArr, "TEXT")})
                  AND type = 'atom.role.permission'
              `;
              for (const rp of rolePerms) roleHoldsCache.set(`${rp.parent_id}\0${rp.name}`, true);
            }
          }
        }
      }

      // Decide each (atom, permission) in TypeScript with exact `#holdsPg` semantics.
      for (let idx = 0; idx < placeRows.length; idx++) {
        const atom = placeRows[idx]!;
        const listId = governingListIds[idx]!;
        if (listId === null) continue;
        const bucket = grantsByList.get(listId)!;
        const perAtom = batchPermIds[idx]!;
        const heldSet = result.get(atom.id)!;

        for (const { name } of asks) {
          const pid = perAtom.get(name) ?? null;
          if (pid === null) continue;
          let holds = false;
          if (bucket.directRoleId !== null && roleHoldsCache.get(`${bucket.directRoleId}\0${pid}`) === true) {
            holds = true;
          } else {
            for (const g of bucket.groupGrants) {
              if (groupMemberCache.get(g.name) === true && g.roleId !== null && roleHoldsCache.get(`${g.roleId}\0${pid}`) === true) {
                holds = true;
                break;
              }
            }
          }
          if (holds) heldSet.add(name);
        }
      }
    }

    return result;
  }

  async #canBudgetedPg(
    pg: TransactionSQL,
    user_id: Id,
    permission: string,
    atom_id: Id,
    asking: { left: number },
    cache?: Map<string, boolean>,
  ): Promise<boolean | null> {
    if (typeof asking !== "object" || asking === null || typeof asking.left !== "number" || !Number.isInteger(asking.left) || asking.left < 0) {
      throw new AtomError("input.invalid", "asking.left: a whole number >= 0");
    }
    const user = text(user_id, "user_id");
    const id = text(atom_id, "atom_id");
    const ask = await this.#askerPg(pg, permission);
    const atom = await this.#placeRowPg(pg, id);
    if (!atom) return false;
    const who = await this.#whoPg(pg);
    if (!who) return false;
    const list = await this.#governingPg(pg, who, atom.path);
    const permission_id = await ask(atom);
    if (list === null || permission_id === null) return false;
    const key = JSON.stringify([user, list, permission_id]);
    const cached = cache?.get(key);
    if (cached !== undefined) return cached;
    const held = await this.#holdsPg(pg, who, list, user, permission_id, asking);
    if (held === null) return null;
    cache?.set(key, held);
    return held;
  }

  async #placePg(pg: TransactionSQL, id: Id): Promise<Place | null> {
    return await this.#placeRowPg(pg, text(id, "id"));
  }

  async #placesPg(pg: TransactionSQL, ids: readonly Id[]): Promise<Map<Id, Place>> {
    const out = new Map<Id, Place>();
    const uniqueIds: Id[] = [];
    const seen = new Set<Id>();
    for (const rawId of ids) {
      const id = text(rawId, "id");
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
    const BATCH = 500;
    for (let i = 0; i < uniqueIds.length; i += BATCH) {
      const chunk = uniqueIds.slice(i, i + BATCH);
      const rows = await pg<Place[]>`
        SELECT id, parent_id, path, name, type, system
        FROM atom
        WHERE id = ANY(${pg.array(chunk, "TEXT")})
      `;
      for (const r of rows) out.set(r.id, normalizePlace(r));
    }
    return out;
  }

  async #placeByUrnPg(pg: TransactionSQL, urn: string): Promise<Place | null> {
    return await this.#placeByUrnRowPg(pg, text(urn, "urn"));
  }

  async #childPlacePg(pg: TransactionSQL, parent_id: Id | null, name: string): Promise<Place | null> {
    return await this.#childPlaceRowPg(pg, textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name"));
  }

  async #placesOfChildrenPg(
    pg: TransactionSQL,
    parent_id: Id | null,
    limit: number,
    after?: string,
    options?: { order?: "name" | "sort" },
  ): Promise<Place[]> {
    const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
    const step = counted(limit);
    if (options?.order === "sort") {
      const rows =
        after === undefined
          ? await pg<Place[]>`
              SELECT id, parent_id, path, name, type, system
              FROM atom
              WHERE coalesce(parent_id, '') COLLATE "C" = ${parent}
                AND (sort_key COLLATE "C", name COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C")
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT ${step}
            `
          : await (() => {
              const from = text(after, "after");
              return pg<Place[]>`
                SELECT id, parent_id, path, name, type, system
                FROM atom
                WHERE coalesce(parent_id, '') COLLATE "C" = ${parent}
                  AND (sort_key COLLATE "C", name COLLATE "C") > (
                    coalesce(
                      (SELECT sort_key FROM atom WHERE coalesce(parent_id, '') COLLATE "C" = ${parent} AND name COLLATE "C" = ${from}),
                      ${sortKey(from)}
                    )::text COLLATE "C",
                    ${from}::text COLLATE "C"
                  )
                ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
                LIMIT ${step}
              `;
            })();
      return rows.map(normalizePlace);
    }
    const from = after === undefined ? "" : text(after, "after");
    const rows = await pg<Place[]>`
      SELECT id, parent_id, path, name, type, system
      FROM atom
      WHERE coalesce(parent_id, '') = ${parent} AND name > ${from}
      ORDER BY name ASC
      LIMIT ${step}
    `;
    return rows.map(normalizePlace);
  }

  async #subtreeSummaryPg(pg: TransactionSQL, id: Id, limit = 10_000): Promise<SubtreeSummary | null> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
      throw new AtomError("input.invalid", "limit: a whole number from 1 to 100000");
    }
    const place = await this.#placePg(pg, id);
    if (place === null) return null;
    const { lower, upper } = below(place.path);
    const [descRow] = await pg<{ n: number | string }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM atom
        WHERE path >= ${lower} AND path < ${upper}
        LIMIT ${limit}
      ) sub
    `;
    const desc = Number(descRow?.n ?? 0);
    const more = desc >= limit;
    const count = more ? limit : 1 + desc;
    const [newestRow] = await pg<{ number: number | string }[]>`
      SELECT number
      FROM change
      WHERE path = ${place.path}
        OR (path >= ${lower} AND path < ${upper})
        OR from_path = ${place.path}
        OR (from_path >= ${lower} AND from_path < ${upper})
      ORDER BY number DESC
      LIMIT 1
    `;
    return { count, more, newestChange: newestRow ? Number(newestRow.number) : 0 };
  }

  #mapAgentTrailRowPg(row: {
    seq: number | string;
    owner_id: string;
    agent_id: string;
    atom_id: string;
    kind: string;
    at_ms: number | string;
    at: string;
    allowed_by: string | null;
    revision: number | string;
    name: string;
    type: string;
    parent_id: string | null;
    from_parent: string | null;
    atoms: number | string | null;
    was_doc: string | null;
    was_config: string | null;
    was_urn: string | null;
    bytes: number | string;
  }): AgentTrailEntry {
    return {
      seq: Number(row.seq),
      ownerId: row.owner_id,
      agentId: row.agent_id,
      atomId: row.atom_id,
      kind: row.kind as AgentTrailKind,
      atMs: Number(row.at_ms),
      at: row.at,
      allowedBy: row.allowed_by,
      revision: Number(row.revision),
      name: row.name,
      type: row.type,
      parentId: row.parent_id,
      fromParent: row.from_parent,
      atoms: row.atoms === null ? null : Number(row.atoms),
      wasDoc: row.was_doc,
      wasConfig: row.was_config,
      wasUrn: row.was_urn,
      bytes: Number(row.bytes),
    };
  }

  async #agentTrailUsagePg(pg: TransactionSQL, ownerId: Id, nowMs: number, limits?: AgentTrailLimits): Promise<AgentTrailUsage> {
    const countLimit = limits?.maxCount ?? AGENT_TRAIL_MAX_COUNT;
    const bytesLimit = limits?.maxBytes ?? AGENT_TRAIL_MAX_BYTES;
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const [row] = await pg<{ n: number | string; total: number | string }[]>`
      SELECT count(*)::bigint AS n, coalesce(sum(bytes), 0)::bigint AS total
      FROM agent_trail
      WHERE owner_id = ${text(ownerId, "owner_id")} AND at_ms > ${cutoff}
    `;
    const count = Number(row?.n ?? 0);
    const bytes = Number(row?.total ?? 0);
    return { count, bytes, countLimit, bytesLimit, full: count >= countLimit || bytes >= bytesLimit };
  }

  async #listAgentTrailPg(
    pg: TransactionSQL,
    agentId: Id,
    nowMs: number,
    options?: { afterSeq?: number; limit?: number },
  ): Promise<{ entries: AgentTrailEntry[]; nextSeq: number | null }> {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const id = text(agentId, "agent_id");
    const rows =
      options?.afterSeq !== undefined
        ? await pg<any[]>`
            SELECT seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
            FROM agent_trail
            WHERE agent_id = ${id} AND at_ms > ${cutoff} AND seq < ${options.afterSeq}
            ORDER BY seq DESC
            LIMIT ${limit + 1}
          `
        : await pg<any[]>`
            SELECT seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
            FROM agent_trail
            WHERE agent_id = ${id} AND at_ms > ${cutoff}
            ORDER BY seq DESC
            LIMIT ${limit + 1}
          `;
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const entries = slice.map(r => this.#mapAgentTrailRowPg(r));
    return { entries, nextSeq: hasMore && entries.length > 0 ? entries.at(-1)!.seq : null };
  }

  async #listOwnerAgentTrailSincePg(
    pg: TransactionSQL,
    ownerId: Id,
    sinceMs: number,
    nowMs: number,
    limit = 500,
  ): Promise<{ entries: AgentTrailLightEntry[]; truncated: boolean }> {
    if (!Number.isFinite(sinceMs)) throw new AtomError("input.invalid", "sinceMs: must be a finite number");
    if (!Number.isFinite(nowMs)) throw new AtomError("input.invalid", "nowMs: must be a finite number");
    if (!Number.isFinite(limit)) throw new AtomError("input.invalid", "limit: must be a finite number");
    const cap = Math.max(1, Math.min(1_000, Math.floor(limit)));
    const cutoff = Math.floor(nowMs) - AGENT_TRAIL_RETENTION_MS;
    const floor = Math.max(Math.floor(sinceMs), cutoff + 1);
    const id = text(ownerId, "owner_id");
    const rows = await pg<any[]>`
      SELECT seq, owner_id, agent_id, atom_id, kind, at_ms, at, name, type, parent_id, atoms
      FROM agent_trail
      WHERE owner_id = ${id} AND at_ms >= ${floor}
      ORDER BY at_ms DESC, seq DESC
      LIMIT ${cap + 1}
    `;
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

  async #getAgentTrailEntryPg(pg: TransactionSQL, agentId: Id, seq: number, nowMs: number): Promise<AgentTrailEntry | null> {
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const [row] = await pg<any[]>`
      SELECT seq, owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision, name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
      FROM agent_trail
      WHERE seq = ${seq} AND agent_id = ${text(agentId, "agent_id")} AND at_ms > ${cutoff}
    `;
    return row ? this.#mapAgentTrailRowPg(row) : null;
  }

  async #countAgentTrailRevisionsPg(
    pg: TransactionSQL,
    agentId: Id,
    atomId: Id,
    afterRevision: number,
    upToRevision: number,
  ): Promise<number> {
    if (upToRevision <= afterRevision) return 0;
    const [row] = await pg<{ n: number | string }[]>`
      SELECT count(DISTINCT revision)::int AS n
      FROM agent_trail
      WHERE agent_id = ${text(agentId, "agent_id")}
        AND atom_id = ${text(atomId, "atom_id")}
        AND revision > ${afterRevision}
        AND revision <= ${upToRevision}
    `;
    return Number(row?.n ?? 0);
  }

  async #agentTrailCountsByAgentPg(
    pg: TransactionSQL,
    ownerId: Id | null,
    nowMs: number,
  ): Promise<Map<Id, { count: number; lastAt: string | null }>> {
    const cutoff = nowMs - AGENT_TRAIL_RETENTION_MS;
    const rows =
      ownerId !== null
        ? await pg<{ agent_id: string; n: number | string; last_at: string | null }[]>`
            SELECT agent_id, count(*)::bigint AS n, max(at) AS last_at
            FROM agent_trail
            WHERE owner_id = ${text(ownerId, "owner_id")} AND at_ms > ${cutoff}
            GROUP BY agent_id
          `
        : await pg<{ agent_id: string; n: number | string; last_at: string | null }[]>`
            SELECT agent_id, count(*)::bigint AS n, max(at) AS last_at
            FROM agent_trail
            WHERE at_ms > ${cutoff}
            GROUP BY agent_id
          `;
    const out = new Map<Id, { count: number; lastAt: string | null }>();
    for (const r of rows) out.set(r.agent_id, { count: Number(r.n), lastAt: r.last_at });
    return out;
  }

  async #listAgentReadsPg(pg: TransactionSQL, agentId: Id, cutoffDay: string): Promise<AgentReadDay[]> {
    const rows = await pg<{ day: string; count: number | string }[]>`
      SELECT day, count
      FROM agent_reads
      WHERE agent_id = ${text(agentId, "agent_id")} AND day >= ${text(cutoffDay, "cutoff_day")}
      ORDER BY day DESC
    `;
    return rows.map(r => ({ day: r.day, count: Number(r.count) }));
  }

  async #agentReadTotalsByAgentPg(pg: TransactionSQL, ownerId: Id | null, cutoffDay: string): Promise<Map<Id, number>> {
    const day = text(cutoffDay, "cutoff_day");
    const rows =
      ownerId !== null
        ? await pg<{ agent_id: string; total: number | string }[]>`
            SELECT agent_id, coalesce(sum(count), 0)::bigint AS total
            FROM agent_reads
            WHERE owner_id = ${text(ownerId, "owner_id")} AND day >= ${day}
            GROUP BY agent_id
          `
        : await pg<{ agent_id: string; total: number | string }[]>`
            SELECT agent_id, coalesce(sum(count), 0)::bigint AS total
            FROM agent_reads
            WHERE day >= ${day}
            GROUP BY agent_id
          `;
    const out = new Map<Id, number>();
    for (const r of rows) out.set(r.agent_id, Number(r.total));
    return out;
  }

  async #recordAgentTrailPg(pg: TransactionSQL, entry: AgentTrailInput, limits?: AgentTrailLimits): Promise<number> {
    const maxCount = limits?.maxCount ?? AGENT_TRAIL_MAX_COUNT;
    const maxBytes = limits?.maxBytes ?? AGENT_TRAIL_MAX_BYTES;
    const ownerId = text(entry.ownerId, "owner_id");
    const agentId = text(entry.agentId, "agent_id");
    const atomId = text(entry.atomId, "atom_id");
    const cutoff = entry.atMs - AGENT_TRAIL_RETENTION_MS;
    await pg`DELETE FROM agent_trail WHERE owner_id = ${ownerId} AND at_ms <= ${cutoff}`;
    const entryBytes = agentTrailEntryBytes(entry);
    const [cur] = await pg<{ n: number | string; total: number | string }[]>`
      SELECT count(*)::bigint AS n, coalesce(sum(bytes), 0)::bigint AS total
      FROM agent_trail
      WHERE owner_id = ${ownerId}
    `;
    const count = Number(cur?.n ?? 0);
    const bytes = Number(cur?.total ?? 0);
    if (count + 1 > maxCount || bytes + entryBytes > maxBytes) {
      throw new AtomError("agent.trail_full");
    }
    const [inserted] = await pg<{ seq: number | string }[]>`
      INSERT INTO agent_trail (
        owner_id, agent_id, atom_id, kind, at_ms, at, allowed_by, revision,
        name, type, parent_id, from_parent, atoms, was_doc, was_config, was_urn, bytes
      ) VALUES (
        ${ownerId}, ${agentId}, ${atomId}, ${entry.kind}, ${entry.atMs}, ${entry.at}, ${entry.allowedBy}, ${entry.revision},
        ${entry.name}, ${entry.type}, ${entry.parentId}, ${entry.fromParent}, ${entry.atoms}, ${entry.wasDoc}, ${entry.wasConfig}, ${entry.wasUrn}, ${entryBytes}
      )
      RETURNING seq
    `;
    return Number(inserted!.seq);
  }

  async #deleteAgentTrailAndReadsPg(pg: TransactionSQL, filter: { agentId: Id } | { ownerId: Id }): Promise<void> {
    if ("agentId" in filter) {
      const id = text(filter.agentId, "agent_id");
      await pg`DELETE FROM agent_trail WHERE agent_id = ${id}`;
      await pg`DELETE FROM agent_reads WHERE agent_id = ${id}`;
    } else {
      const id = text(filter.ownerId, "owner_id");
      await pg`DELETE FROM agent_trail WHERE owner_id = ${id}`;
      await pg`DELETE FROM agent_reads WHERE owner_id = ${id}`;
    }
  }

  #mapBinRowPg(row: {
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
    at: number | string;
    atoms: number | string;
    bytes: number | string;
    share_count: number | string;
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
      at: Number(row.at),
      atoms: Number(row.atoms),
      bytes: Number(row.bytes),
      shareCount: Number(row.share_count),
    };
  }

  async #subtreeBinStatsPg(pg: TransactionSQL, atomId: Id, maxAtoms: number, maxBytes: number): Promise<SubtreeBinStats | null> {
    const place = await this.#placeRowPg(pg, text(atomId, "id"));
    if (!place) return null;
    const { lower, upper } = below(place.path);
    const rows = await pg<{ system: number | string; type: string; urn: string | null; bytes: number | string }[]>`
      SELECT system, type, urn, (octet_length(doc) + coalesce(octet_length(config), 0))::bigint AS bytes
      FROM atom
      WHERE path = ${place.path} OR (path >= ${lower} AND path < ${upper})
      LIMIT ${maxAtoms + 1}
    `;
    let bytes = 0;
    let hasSystem = false;
    let hasUserDir = false;
    const typeSet = new Set<string>();
    const urns: string[] = [];
    for (const r of rows) {
      bytes += Number(r.bytes);
      if (Number(r.system) === 1) hasSystem = true;
      if (r.type === "atom.user.directory") hasUserDir = true;
      typeSet.add(r.type);
      if (r.urn !== null) urns.push(r.urn);
    }
    const exceeded = rows.length > maxAtoms || bytes > maxBytes;
    return { atoms: rows.length, bytes, exceeded, hasSystem, hasUserDir, types: [...typeSet], urns };
  }

  async #getBinEntryPg(pg: TransactionSQL, binId: Id, nowMs: number): Promise<BinEntry | null> {
    const cutoff = nowMs - BIN_RETENTION_MS;
    const [row] = await pg<any[]>`
      SELECT id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
      FROM bin
      WHERE id = ${text(binId, "id")} AND at > ${cutoff}
    `;
    return row ? this.#mapBinRowPg(row) : null;
  }

  async #listBinPg(pg: TransactionSQL, ownerId: Id | null, nowMs: number, page?: PageRequest): Promise<{ entries: BinEntry[]; next: string | null }> {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const list = listOf("bin", ownerKey);
    const { after, limit } = asked(page);
    const cutoff = nowMs - BIN_RETENTION_MS;
    let rows: any[];
    if (after === null) {
      rows = await pg<any[]>`
        SELECT id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
        FROM bin
        WHERE coalesce(owner_id, '') = ${ownerKey} AND at > ${cutoff}
        ORDER BY at DESC, id DESC
        LIMIT ${limit + 1}
      `;
    } else {
      const opened = this.#marks.open(list, after);
      const sep = opened.indexOf("|");
      const cursorAt = Number(opened.slice(0, sep));
      const cursorId = opened.slice(sep + 1);
      rows = await pg<any[]>`
        SELECT id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count
        FROM bin
        WHERE coalesce(owner_id, '') = ${ownerKey} AND at > ${cutoff}
          AND (at < ${cursorAt} OR (at = ${cursorAt} AND id < ${cursorId}))
        ORDER BY at DESC, id DESC
        LIMIT ${limit + 1}
      `;
    }
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const entries = slice.map(r => this.#mapBinRowPg(r));
    const last = entries.at(-1);
    const next = hasMore && last !== undefined ? this.#marks.seal(list, `${last.at}|${last.id}`) : null;
    return { entries, next };
  }

  async #binAtomsPg(pg: TransactionSQL, binId: Id): Promise<BinAtomRow[]> {
    const rows = await pg<any[]>`
      SELECT id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
      FROM bin_atom
      WHERE bin_id = ${text(binId, "bin_id")}
      ORDER BY path ASC
      LIMIT ${BIN_MAX_ATOMS}
    `;
    return rows.map(r => ({
      ...r,
      system: Number(r.system) === 1,
      revision: Number(r.revision),
    }));
  }

  async #binGrantsPg(pg: TransactionSQL, binId: Id): Promise<BinGrantRow[]> {
    const rows = await pg<{ atom_id: string; kind: string; principal_id: string; role_id: string }[]>`
      SELECT atom_id, kind, principal_id, role_id
      FROM bin_grant
      WHERE bin_id = ${text(binId, "bin_id")}
      ORDER BY atom_id ASC
    `;
    return rows.map(r => ({
      atomId: r.atom_id,
      kind: r.kind as BinGrantRow["kind"],
      principalId: r.principal_id,
      roleId: r.role_id,
    }));
  }

  async #binGrantSnapshotPg(pg: TransactionSQL, listedAtomIds: readonly Id[]): Promise<BinGrantRow[]> {
    if (listedAtomIds.length === 0) return [];
    const rbac = await this.#placeByUrnRowPg(pg, "rbac");
    if (!rbac) return [];
    const uniqueSorted = [...new Set(listedAtomIds.map(id => text(id, "atom_id")))].sort();
    const out: BinGrantRow[] = [];
    const BATCH = 500;
    for (let i = 0; i < uniqueSorted.length; i += BATCH) {
      const chunk = uniqueSorted.slice(i, i + BATCH);
      const lists = await pg<{ id: string; name: string }[]>`
        SELECT id, name FROM atom
        WHERE coalesce(parent_id, '') = ${rbac.id}
          AND type = ${GRANT_LIST}
          AND name = ANY(${pg.array(chunk, "TEXT")})
        ORDER BY name ASC
      `;
      if (lists.length === 0) continue;
      const listIds = lists.map(l => l.id);
      const grants = await pg<{ parent_id: string; type: string; name: string; doc: string }[]>`
        SELECT parent_id, type, name, doc FROM atom
        WHERE coalesce(parent_id, '') = ANY(${pg.array(listIds, "TEXT")})
          AND type IN (${GRANT_TO_USER}, ${GRANT_TO_GROUP})
        ORDER BY parent_id ASC, name ASC
      `;
      const byList = new Map<Id, Array<{ type: string; name: string; doc: string }>>();
      for (const g of grants) {
        let arr = byList.get(g.parent_id);
        if (arr === undefined) {
          arr = [];
          byList.set(g.parent_id, arr);
        }
        arr.push(g);
      }
      for (const l of lists) {
        out.push({ atomId: l.name, kind: "list", principalId: "", roleId: "" });
        for (const g of byList.get(l.id) ?? []) {
          const roleId = roleOf(g.doc) ?? "";
          if (g.type === GRANT_TO_USER) {
            out.push({ atomId: l.name, kind: "user", principalId: g.name, roleId });
          } else if (g.type === GRANT_TO_GROUP) {
            out.push({ atomId: l.name, kind: "group", principalId: g.name, roleId });
          }
        }
      }
    }
    return out;
  }

  async #binIdsTakenPg(pg: TransactionSQL, binId: Id): Promise<boolean> {
    const [found] = await pg<{ one: number }[]>`
      SELECT 1 AS one
      FROM bin_atom ba
      WHERE ba.bin_id = ${text(binId, "bin_id")}
        AND EXISTS (SELECT 1 FROM atom a WHERE a.id = ba.id)
      LIMIT 1
    `;
    return found !== undefined;
  }

  async #binUsagePg(pg: TransactionSQL, ownerId: Id | null, nowMs: number): Promise<{ entries: number; bytes: number }> {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const cutoff = nowMs - BIN_RETENTION_MS;
    const [row] = await pg<{ n: number | string; total: number | string }[]>`
      SELECT count(*)::bigint AS n, coalesce(sum(bytes), 0)::bigint AS total
      FROM bin
      WHERE coalesce(owner_id, '') = ${ownerKey} AND at > ${cutoff}
    `;
    return { entries: Number(row?.n ?? 0), bytes: Number(row?.total ?? 0) };
  }

  async #deleteBinIdsPg(pg: TransactionSQL, ids: readonly Id[]): Promise<void> {
    if (ids.length === 0) return;
    const idArr = pg.array([...ids], "TEXT");
    await pg`DELETE FROM draft WHERE atom_id IN (SELECT id FROM bin_atom WHERE bin_id = ANY(${idArr}))`;
    await pg`DELETE FROM opened WHERE atom_id IN (SELECT id FROM bin_atom WHERE bin_id = ANY(${idArr}))`;
    await pg`DELETE FROM bin WHERE id = ANY(${idArr})`;
    await pg`DELETE FROM bin_grant WHERE bin_id = ANY(${idArr})`;
    await pg`DELETE FROM bin_link WHERE bin_id = ANY(${idArr})`;
    await pg`DELETE FROM bin_atom WHERE bin_id = ANY(${idArr})`;
  }

  async #purgeExpiredBinStepPg(pg: TransactionSQL, nowMs: number, limits?: BinPurgeLimits): Promise<BinPurgeResult> {
    const cutoff = nowMs - BIN_RETENTION_MS;
    const maxAtoms = limits?.maxAtoms ?? BIN_PURGE_MAX_ATOMS;
    const maxBytes = limits?.maxBytes ?? BIN_PURGE_MAX_BYTES;
    const candidates = await pg<{ id: string; atoms: number | string; bytes: number | string }[]>`
      SELECT id, atoms, bytes FROM bin WHERE at <= ${cutoff} ORDER BY at ASC, id ASC LIMIT 200
    `;
    if (candidates.length === 0) {
      return { purgedEntries: 0, purgedAtoms: 0, purgedBytes: 0, more: false };
    }
    const chosen: Id[] = [];
    let purgedAtoms = 0;
    let purgedBytes = 0;
    for (const c of candidates) {
      const ca = Number(c.atoms);
      const cb = Number(c.bytes);
      if (chosen.length > 0 && (purgedAtoms + ca > maxAtoms || purgedBytes + cb > maxBytes)) {
        break;
      }
      chosen.push(c.id);
      purgedAtoms += ca;
      purgedBytes += cb;
    }
    await this.#deleteBinIdsPg(pg, chosen);
    const [remaining] = await pg<{ one: number }[]>`SELECT 1 AS one FROM bin WHERE at <= ${cutoff} LIMIT 1`;
    return { purgedEntries: chosen.length, purgedAtoms, purgedBytes, more: remaining !== undefined };
  }

  async #moveToBinPg(pg: TransactionSQL, ws: PgWriteState, input: MoveToBinInput): Promise<{ removed: number; binId: Id }> {
    await this.#purgeExpiredBinStepPg(pg, input.at);
    const maxEntries = input.limits?.maxEntries ?? BIN_OWNER_MAX_ENTRIES;
    const maxBytes = input.limits?.maxBytes ?? BIN_OWNER_MAX_BYTES;
    const usage = await this.#binUsagePg(pg, input.ownerId, input.at);
    if (usage.entries + 1 > maxEntries || usage.bytes + input.bytes > maxBytes) {
      throw new AtomError("bin.full");
    }
    const row = await this.#existingPg(pg, text(input.atomId, "id"));
    const { lower, upper } = below(row.path);

    await pg`
      INSERT INTO bin (id, owner_id, was_owner, by, by_via, by_allowed_by, from_parent, name, root_id, root_type, at, atoms, bytes, share_count)
      VALUES (${input.binId}, ${input.ownerId}, ${null}, ${input.by}, ${input.byVia}, ${input.byAllowedBy}, ${input.fromParent}, ${input.name}, ${input.rootId}, ${input.rootType}, ${input.at}, ${input.atoms}, ${input.bytes}, ${input.shareCount})
    `;

    if (input.grants.length > 0) {
      const bIds = input.grants.map(() => input.binId);
      const aIds = input.grants.map(g => g.atomId);
      const kinds = input.grants.map(g => g.kind);
      const pIds = input.grants.map(g => g.principalId);
      const rIds = input.grants.map(g => g.roleId);
      await pg`
        INSERT INTO bin_grant (bin_id, atom_id, kind, principal_id, role_id)
        SELECT * FROM UNNEST(
          ${pg.array(bIds, "TEXT")}::text[],
          ${pg.array(aIds, "TEXT")}::text[],
          ${pg.array(kinds, "TEXT")}::text[],
          ${pg.array(pIds, "TEXT")}::text[],
          ${pg.array(rIds, "TEXT")}::text[]
        )
      `;
    }

    // #297: copy subtree directly via INSERT ... SELECT — zero whole-subtree JSON built in memory.
    await pg`
      INSERT INTO bin_atom (bin_id, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
      SELECT ${input.binId}, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
      FROM atom
      WHERE path = ${row.path} OR (path >= ${lower} AND path < ${upper})
    `;

    // GR1–GR2 (Format 18): snapshot outgoing & incoming `'link'` anchors AND waiting links (`to_id = ''`) BEFORE `#removePg` deletes/demotes them.
    const goneRows = await pg<{ id: string }[]>`
      SELECT id FROM atom WHERE path = ${row.path} OR (path >= ${lower} AND path < ${upper})
    `;
    const goneIds = goneRows.map(r => r.id);
    for (let i = 0; i < goneIds.length; i += 1000) {
      const arr = pg.array(goneIds.slice(i, i + 1000), "TEXT");
      await pg`
        INSERT INTO bin_link (bin_id, from_id, key, to_id)
        SELECT ${input.binId}, from_id, anchor_key, to_id FROM atom_edge WHERE kind = 'link' AND from_id = ANY(${arr})
        UNION
        SELECT ${input.binId}, from_id, anchor_key, to_id FROM atom_edge WHERE kind = 'link' AND to_id = ANY(${arr})
        ON CONFLICT DO NOTHING
      `;
      await pg`
        INSERT INTO bin_link (bin_id, from_id, key, to_id)
        SELECT ${input.binId}, from_id, key, '' FROM atom_link_pending WHERE from_id = ANY(${arr})
        ON CONFLICT DO NOTHING
      `;
    }

    const removed = await this.#removePg(pg, ws, input.atomId, input.asked, true);
    return { removed, binId: input.binId };
  }

  // ---- GR1–GR3 (Format 18): edge, pending, bin_link, and set-based lookup helpers ----

  async #cleanGoingLinksPg(pg: TransactionSQL, ws: PgWriteState, goneIds: readonly string[]): Promise<void> {
    if (goneIds.length === 0) return;
    // Pass 1 across all batches: delete wake cursors, ALL outgoing edges (so internal subtree links are not demoted), and outgoing pending rows.
    for (let i = 0; i < goneIds.length; i += 1000) {
      const arr = pg.array(goneIds.slice(i, i + 1000), "TEXT");
      await pg`DELETE FROM link_wake WHERE atom_id = ANY(${arr})`;
      await pg`DELETE FROM atom_edge WHERE from_id = ANY(${arr})`;
      await pg`DELETE FROM atom_link_pending WHERE from_id = ANY(${arr})`;
    }
    // Pass 2 across all batches: demote remaining incoming `'link'` and `'supersedes'` rows to pending, then remove all remaining incoming edges.
    for (let i = 0; i < goneIds.length; i += 1000) {
      const arr = pg.array(goneIds.slice(i, i + 1000), "TEXT");
      const demoted = await pg<{ from_id: string }[]>`
        INSERT INTO atom_link_pending (from_id, key)
        SELECT from_id, anchor_key FROM atom_edge
        WHERE to_id = ANY(${arr}) AND kind IN ('link', 'supersedes')
        ON CONFLICT DO NOTHING
        RETURNING from_id
      `;
      if (demoted.length > 0) ws.linkPendingAdded = true;
      await pg`DELETE FROM atom_edge WHERE to_id = ANY(${arr})`;
      await pg`DELETE FROM atom_tag WHERE atom_id = ANY(${arr})`;
    }
  }

  async #edgesFromPg(pg: TransactionSQL, fromIds: readonly Id[], kind?: EdgeKind): Promise<EdgeRow[]> {
    if (fromIds.length === 0) return [];
    const arr = pg.array([...fromIds], "TEXT");
    if (kind !== undefined) {
      const rows = await pg<EdgeRow[]>`
        SELECT from_id, kind, anchor_key, to_id, weight FROM atom_edge
        WHERE from_id = ANY(${arr}) AND kind = ${kind}
        ORDER BY from_id ASC, anchor_key ASC, to_id ASC
      `;
      return rows.map(r => ({ ...r, weight: Number(r.weight) }));
    }
    const rows = await pg<EdgeRow[]>`
      SELECT from_id, kind, anchor_key, to_id, weight FROM atom_edge
      WHERE from_id = ANY(${arr})
      ORDER BY from_id ASC, kind ASC, anchor_key ASC, to_id ASC
    `;
    return rows.map(r => ({ ...r, weight: Number(r.weight) }));
  }

  async #atomPlacesMetaPg(pg: TransactionSQL, ids: readonly Id[]): Promise<Map<Id, PlaceMeta>> {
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
    const BATCH = 500;
    for (let i = 0; i < unique.length; i += BATCH) {
      const chunk = unique.slice(i, i + BATCH);
      const rows = await pg<(Place & { updated_at: string | Date })[]>`
        SELECT id, parent_id, path, name, type, system, updated_at
        FROM atom
        WHERE id = ANY(${pg.array(chunk, "TEXT")})
      `;
      for (const r of rows) {
        const p = normalizePlace(r);
        const updatedAt = typeof r.updated_at === "string" ? r.updated_at : new Date(r.updated_at).toISOString();
        out.set(p.id, { ...p, updated_at: updatedAt });
      }
    }
    return out;
  }

  async #edgesFromBoundedPg(pg: TransactionSQL, fromId: Id, limit: number, kinds?: readonly EdgeKind[]): Promise<EdgeRow[]> {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    const id = text(fromId, "from_id");
    if (kinds !== undefined && kinds.length === 0) return [];
    if (kinds !== undefined) {
      const rows = await pg<EdgeRow[]>`
        SELECT from_id, kind, anchor_key, to_id, weight FROM atom_edge
        WHERE from_id = ${id} AND kind = ANY(${pg.array([...kinds], "TEXT")})
        ORDER BY kind COLLATE "C" ASC, anchor_key COLLATE "C" ASC, to_id COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      return rows.map(r => ({ ...r, weight: Number(r.weight) }));
    }
    const rows = await pg<EdgeRow[]>`
      SELECT from_id, kind, anchor_key, to_id, weight FROM atom_edge
      WHERE from_id = ${id}
      ORDER BY kind COLLATE "C" ASC, anchor_key COLLATE "C" ASC, to_id COLLATE "C" ASC
      LIMIT ${safeLimit}
    `;
    return rows.map(r => ({ ...r, weight: Number(r.weight) }));
  }

  async #backlinkFromIdsPagePg(pg: TransactionSQL, toId: Id, kind: EdgeKind, afterFromId: string, limit: number): Promise<Id[]> {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    const rows = await pg<{ from_id: Id }[]>`
      SELECT from_id FROM atom_edge
      WHERE to_id = ${text(toId, "to_id")} AND kind = ${kind} AND from_id COLLATE "C" > ${afterFromId}
      GROUP BY from_id
      ORDER BY from_id COLLATE "C" ASC
      LIMIT ${safeLimit}
    `;
    return rows.map(r => r.from_id);
  }

  // ---- GR8 (Format 20): tag sync and index-backed read helpers ----

  async #isMarkdownTypePg(pg: TransactionSQL, typeName: string): Promise<boolean> {
    if (typeName === "atom.file.markdown") return true;
    return (await this.#searchPathsOfPg(pg, typeName)).some(p => p.kind === "fields");
  }

  async #replaceFrontmatterTagsPg(pg: TransactionSQL, atomId: Id, tags: readonly ParsedTag[]): Promise<void> {
    await pg`DELETE FROM atom_tag WHERE atom_id = ${atomId} AND source = 'frontmatter'`;
    if (tags.length === 0) return;
    await pg`
      INSERT INTO atom_tag (atom_id, tag_key, display, source)
      SELECT ${atomId}, v.tag_key, v.display, 'frontmatter'
      FROM UNNEST(
        ${pg.array(tags.map(t => t.tag_key), "TEXT")}::text[],
        ${pg.array(tags.map(t => t.display), "TEXT")}::text[]
      ) AS v(tag_key, display)
      ON CONFLICT (atom_id, tag_key, source) DO UPDATE SET display = EXCLUDED.display
    `;
  }

  async #syncTagsOnSavePg(
    pg: TransactionSQL,
    atomId: Id,
    prevDoc: string,
    prevType: string,
    nextDoc: string,
    nextType: string,
    wasIndexed: boolean,
    isIndexed: boolean,
  ): Promise<void> {
    const prevMaybe = wasIndexed && prevDoc.includes('"tags"') && (await this.#isMarkdownTypePg(pg, prevType));
    const nextMaybe = isIndexed && nextDoc.includes('"tags"') && (await this.#isMarkdownTypePg(pg, nextType));
    if (!prevMaybe && !nextMaybe) return;
    const prevTags = prevMaybe ? extractFrontmatterTagsFromDocJson(prevDoc) : [];
    const nextTags = nextMaybe ? extractFrontmatterTagsFromDocJson(nextDoc) : [];
    if (sameParsedTags(prevTags, nextTags)) return;
    await this.#replaceFrontmatterTagsPg(pg, atomId, nextTags);
  }

  async #deleteAllTagsPg(pg: TransactionSQL, atomIds: readonly string[]): Promise<void> {
    if (atomIds.length === 0) return;
    for (let i = 0; i < atomIds.length; i += 1000) {
      await pg`DELETE FROM atom_tag WHERE atom_id = ANY(${pg.array(atomIds.slice(i, i + 1000), "TEXT")})`;
    }
  }

  async #tagsOfAtomPg(pg: TransactionSQL, atomId: Id): Promise<Array<{ tag_key: string; display: string; source: TagSource }>> {
    const rows = await pg<{ tag_key: string; display: string; source: TagSource }[]>`
      SELECT tag_key, display, source FROM atom_tag
      WHERE atom_id = ${text(atomId, "atom_id")}
      ORDER BY tag_key COLLATE "C" ASC, source COLLATE "C" ASC
    `;
    return [...rows];
  }

  async #tagsOfAtomsPg(pg: TransactionSQL, atomIds: readonly Id[]): Promise<AtomTagRow[]> {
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
    const out: AtomTagRow[] = [];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = await pg<AtomTagRow[]>`
        SELECT atom_id, tag_key, display, source FROM atom_tag
        WHERE atom_id = ANY(${pg.array(chunk, "TEXT")})
        ORDER BY atom_id COLLATE "C" ASC, tag_key COLLATE "C" ASC, source COLLATE "C" ASC
      `;
      for (const r of rows) out.push(r);
    }
    return out;
  }

  async #tagAtomIdsPagePg(
    pg: TransactionSQL,
    tagKey: string,
    afterAtomId: string,
    limit: number,
    afterSource?: string,
  ): Promise<Array<{ atom_id: Id; display: string; source: TagSource }>> {
    if (limit <= 0) return [];
    const safeLimit = Math.floor(limit);
    const key = text(tagKey, "tag_key");
    if (afterSource !== undefined && afterSource.length > 0) {
      const rows = await pg<{ atom_id: Id; display: string; source: TagSource }[]>`
        SELECT atom_id, display, source FROM atom_tag
        WHERE tag_key = ${key}
          AND (atom_id COLLATE "C", source COLLATE "C") > (${afterAtomId}::text COLLATE "C", ${afterSource}::text COLLATE "C")
        ORDER BY atom_id COLLATE "C" ASC, source COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      return [...rows];
    }
    const rows = await pg<{ atom_id: Id; display: string; source: TagSource }[]>`
      SELECT atom_id, display, source FROM atom_tag
      WHERE tag_key = ${key} AND atom_id COLLATE "C" > ${afterAtomId}
      ORDER BY atom_id COLLATE "C" ASC, source COLLATE "C" ASC
      LIMIT ${safeLimit}
    `;
    return [...rows];
  }

  async #tagKeyPagePg(
    pg: TransactionSQL,
    opts: { prefix?: string; afterKey: string; afterAtomId: string; afterSource?: string; limit: number },
  ): Promise<AtomTagRow[]> {
    if (opts.limit <= 0) return [];
    const safeLimit = Math.floor(opts.limit);
    const hasCursor = opts.afterKey.length > 0 || opts.afterAtomId.length > 0;
    const hasSource = opts.afterSource !== undefined && opts.afterSource.length > 0;
    if (opts.prefix !== undefined && opts.prefix.length > 0) {
      const upper = `${opts.prefix}\u{10FFFF}`;
      if (!hasCursor) {
        const rows = await pg<AtomTagRow[]>`
          SELECT tag_key, atom_id, display, source FROM atom_tag
          WHERE tag_key COLLATE "C" >= ${opts.prefix} AND tag_key COLLATE "C" < ${upper}
          ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
          LIMIT ${safeLimit}
        `;
        return [...rows];
      }
      if (hasSource) {
        const rows = await pg<AtomTagRow[]>`
          SELECT tag_key, atom_id, display, source FROM atom_tag
          WHERE tag_key COLLATE "C" >= ${opts.prefix} AND tag_key COLLATE "C" < ${upper}
            AND (tag_key COLLATE "C", atom_id COLLATE "C", source COLLATE "C") > (${opts.afterKey}::text COLLATE "C", ${opts.afterAtomId}::text COLLATE "C", ${opts.afterSource!}::text COLLATE "C")
          ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
          LIMIT ${safeLimit}
        `;
        return [...rows];
      }
      const rows = await pg<AtomTagRow[]>`
        SELECT tag_key, atom_id, display, source FROM atom_tag
        WHERE tag_key COLLATE "C" >= ${opts.prefix} AND tag_key COLLATE "C" < ${upper}
          AND (tag_key COLLATE "C", atom_id COLLATE "C") > (${opts.afterKey}::text COLLATE "C", ${opts.afterAtomId}::text COLLATE "C")
        ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      return [...rows];
    }
    if (!hasCursor) {
      const rows = await pg<AtomTagRow[]>`
        SELECT tag_key, atom_id, display, source FROM atom_tag
        ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      return [...rows];
    }
    if (hasSource) {
      const rows = await pg<AtomTagRow[]>`
        SELECT tag_key, atom_id, display, source FROM atom_tag
        WHERE (tag_key COLLATE "C", atom_id COLLATE "C", source COLLATE "C") > (${opts.afterKey}::text COLLATE "C", ${opts.afterAtomId}::text COLLATE "C", ${opts.afterSource!}::text COLLATE "C")
        ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      return [...rows];
    }
    const rows = await pg<AtomTagRow[]>`
      SELECT tag_key, atom_id, display, source FROM atom_tag
      WHERE (tag_key COLLATE "C", atom_id COLLATE "C") > (${opts.afterKey}::text COLLATE "C", ${opts.afterAtomId}::text COLLATE "C")
      ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC
      LIMIT ${safeLimit}
    `;
    return [...rows];
  }

  async #markdownTypeNamesPg(pg: TransactionSQL): Promise<string[]> {
    const out = new Set<string>(["atom.file.markdown"]);
    const all = await allTypeSearchPathsPg(this.#wordsHost(), pg);
    for (const [typeName, paths] of all) {
      if (paths.some(p => p.kind === "fields")) out.add(typeName);
    }
    return [...out].sort();
  }

  async #atomIdsByTypesPagePg(pg: TransactionSQL, types: readonly string[], afterId: string, limit: number): Promise<Id[]> {
    if (limit <= 0 || types.length === 0) return [];
    const safeLimit = Math.floor(limit);
    const ids = new Set<Id>();
    for (const t of types) {
      const rows = await pg<{ id: Id }[]>`
        SELECT id FROM atom
        WHERE type = ${t} AND id COLLATE "C" > ${afterId}
        ORDER BY id COLLATE "C" ASC
        LIMIT ${safeLimit}
      `;
      for (const r of rows) ids.add(r.id);
    }
    return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, safeLimit);
  }

  async #pendingLinksFromPg(pg: TransactionSQL, fromIds: readonly Id[]): Promise<PendingLinkRow[]> {
    if (fromIds.length === 0) return [];
    const rows = await pg<PendingLinkRow[]>`
      SELECT from_id, key FROM atom_link_pending
      WHERE from_id = ANY(${pg.array([...fromIds], "TEXT")})
      ORDER BY from_id ASC, key ASC
    `;
    return [...rows];
  }

  async #pendingLinksExistPg(pg: TransactionSQL, pairs: readonly { from_id: Id; key: string }[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (pairs.length === 0) return out;
    for (let i = 0; i < pairs.length; i += 1000) {
      const slice = pairs.slice(i, i + 1000);
      const froms = slice.map(p => p.from_id);
      const keys = slice.map(p => p.key);
      const rows = await pg<{ from_id: string; key: string }[]>`
        SELECT p.from_id, p.key
        FROM atom_link_pending p
        JOIN UNNEST(${pg.array(froms, "TEXT")}::text[], ${pg.array(keys, "TEXT")}::text[]) AS q(from_id, key)
          ON p.from_id = q.from_id COLLATE "C" AND p.key = q.key COLLATE "C"
      `;
      for (const r of rows) out.add(`${r.from_id}\0${r.key}`);
    }
    return out;
  }

  async #binLinksPg(pg: TransactionSQL, binId: Id): Promise<BinLinkRow[]> {
    const rows = await pg<BinLinkRow[]>`
      SELECT bin_id, from_id, key, to_id FROM bin_link
      WHERE bin_id = ${text(binId, "bin_id")}
      ORDER BY from_id ASC, key ASC, to_id ASC
    `;
    return [...rows];
  }

  async #placesByUrnPg(pg: TransactionSQL, urns: readonly string[]): Promise<Map<string, Place>> {
    const out = new Map<string, Place>();
    if (urns.length === 0) return out;
    const unique = [...new Set(urns)];
    const rows = await pg<(Place & { urn: string })[]>`
      SELECT id, parent_id, path, name, type, system, urn FROM atom WHERE urn = ANY(${pg.array(unique, "TEXT")})
    `;
    for (const r of rows) out.set(r.urn, { id: r.id, parent_id: r.parent_id, path: r.path, name: r.name, type: r.type, system: Number(r.system) });
    return out;
  }

  async #childrenByExactNamesPg(pg: TransactionSQL, pairs: readonly { parent_id: Id | null; name: string }[]): Promise<Place[]> {
    if (pairs.length === 0) return [];
    const seen = new Set<string>();
    const parents: string[] = [];
    const names: string[] = [];
    for (const p of pairs) {
      const parentKey = p.parent_id ?? ROOTS;
      const dedup = `${parentKey}\0${p.name}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      parents.push(parentKey);
      names.push(p.name);
    }
    const rows = await pg<Place[]>`
      SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system
      FROM atom a
      JOIN UNNEST(${pg.array(parents, "TEXT")}::text[], ${pg.array(names, "TEXT")}::text[]) AS q(parent_id, name)
        ON coalesce(a.parent_id, '') = q.parent_id COLLATE "C" AND a.name = q.name COLLATE "C"
    `;
    return rows.map(r => ({ ...r, system: Number(r.system) }));
  }

  async #unindexedIdsPg(pg: TransactionSQL): Promise<ReadonlySet<Id>> {
    const out = new Set<Id>();
    const listed = await this.#listedPg(pg);
    if (listed.length === 0) return out;
    for (const p of (await this.#placesByUrnPg(pg, listed)).values()) out.add(p.id);
    return out;
  }

  async #childrenByFoldedKeysPg(pg: TransactionSQL, parentIds: readonly (Id | null)[], foldedKeys: readonly string[], perKeyLimit: number): Promise<FoldedLookupResult> {
    const rawCountByNormKey = new Map<string, number>();
    if (parentIds.length === 0 || foldedKeys.length === 0 || perKeyLimit <= 0) return { rows: [], rawCountByNormKey, rawTotal: 0 };
    const parentSet = new Set(parentIds.map(p => p ?? ROOTS));
    const wanted = new Set(foldedKeys);
    const normKeys = [...new Set(foldedKeys.map(normalizeNameSep))];
    const rows = await pg<(LinkCandidate & { norm_key: string })[]>`
      SELECT q.key AS norm_key, nk.key, a.id, a.parent_id, a.path, a.name, a.type, a.system
      FROM UNNEST(${pg.array(normKeys, "TEXT")}::text[]) WITH ORDINALITY AS q(key, ord)
      CROSS JOIN LATERAL (
        SELECT k.key, k.id FROM name_key k
        WHERE k.word = 0 AND k.key = q.key COLLATE "C"
        ORDER BY k.id COLLATE "C" ASC
        LIMIT ${perKeyLimit}
      ) nk
      JOIN atom a ON a.id = nk.id
      ORDER BY q.ord ASC, nk.id COLLATE "C" ASC
    `;
    const out: LinkCandidate[] = [];
    for (const r of rows) {
      rawCountByNormKey.set(r.norm_key, (rawCountByNormKey.get(r.norm_key) ?? 0) + 1);
      if (!parentSet.has(r.parent_id ?? ROOTS)) continue;
      const fk = fold(r.name);
      if (wanted.has(fk)) {
        out.push({ key: fk, id: r.id, parent_id: r.parent_id, path: r.path, name: r.name, type: r.type, system: Number(r.system) });
      }
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { rows: out, rawCountByNormKey, rawTotal: rows.length };
  }

  async #atomsByFoldedKeysPg(pg: TransactionSQL, foldedKeys: readonly string[], perKeyLimit: number, totalLimit: number): Promise<FoldedLookupResult> {
    const rawCountByNormKey = new Map<string, number>();
    if (foldedKeys.length === 0 || perKeyLimit <= 0 || totalLimit <= 0) return { rows: [], rawCountByNormKey, rawTotal: 0 };
    const wanted = new Set(foldedKeys);
    const normKeys = [...new Set(foldedKeys.map(normalizeNameSep))];
    const rows = await pg<(LinkCandidate & { norm_key: string })[]>`
      SELECT q.key AS norm_key, nk.key, a.id, a.parent_id, a.path, a.name, a.type, a.system
      FROM UNNEST(${pg.array(normKeys, "TEXT")}::text[]) WITH ORDINALITY AS q(key, ord)
      CROSS JOIN LATERAL (
        SELECT k.key, k.id FROM name_key k
        WHERE k.word = 0 AND k.key = q.key COLLATE "C"
        ORDER BY k.id COLLATE "C" ASC
        LIMIT ${perKeyLimit}
      ) nk
      JOIN atom a ON a.id = nk.id
      ORDER BY q.ord ASC, nk.id COLLATE "C" ASC
      LIMIT ${totalLimit}
    `;
    const out: LinkCandidate[] = [];
    for (const r of rows) {
      rawCountByNormKey.set(r.norm_key, (rawCountByNormKey.get(r.norm_key) ?? 0) + 1);
      const fk = fold(r.name);
      if (wanted.has(fk)) {
        out.push({ key: fk, id: r.id, parent_id: r.parent_id, path: r.path, name: r.name, type: r.type, system: Number(r.system) });
      }
    }
    return { rows: out, rawCountByNormKey, rawTotal: rows.length };
  }

  async #childrenPlacesBoundedPg(pg: TransactionSQL, parentIds: readonly (Id | null)[], perParentLimit: number, totalLimit: number): Promise<FolderScanResult> {
    const overflowedParents = new Set<Id | null>();
    if (parentIds.length === 0 || perParentLimit <= 0 || totalLimit <= 0) {
      return { rows: [], overflowedParents, hitTotalLimit: false };
    }
    const uniqueParents: string[] = [];
    const seen = new Set<string>();
    for (const p of parentIds) {
      const k = p ?? ROOTS;
      if (seen.has(k)) continue;
      seen.add(k);
      uniqueParents.push(k);
    }
    const rows = await pg<(Place & { ord: number })[]>`
      SELECT q.ord, c.id, c.parent_id, c.path, c.name, c.type, c.system
      FROM UNNEST(${pg.array(uniqueParents, "TEXT")}::text[]) WITH ORDINALITY AS q(parent_id, ord)
      CROSS JOIN LATERAL (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system
        FROM atom a
        WHERE coalesce(a.parent_id, '') = q.parent_id COLLATE "C"
        ORDER BY a.name COLLATE "C" ASC
        LIMIT ${perParentLimit + 1}
      ) c
      ORDER BY q.ord ASC, c.name COLLATE "C" ASC
      LIMIT ${totalLimit + 1}
    `;
    const hitTotalLimit = rows.length > totalLimit;
    const countByParent = new Map<string, number>();
    const kept: Place[] = [];
    const byParentRows = new Map<string, Place[]>();
    for (const r of rows.slice(0, totalLimit)) {
      const pk = r.parent_id ?? ROOTS;
      countByParent.set(pk, (countByParent.get(pk) ?? 0) + 1);
      let list = byParentRows.get(pk);
      if (list === undefined) {
        list = [];
        byParentRows.set(pk, list);
      }
      list.push({ id: r.id, parent_id: r.parent_id, path: r.path, name: r.name, type: r.type, system: Number(r.system) });
    }
    // If totalLimit cut off inside or before a later parent, mark that parent (and any remaining parents) overflowed.
    const cutOrd = hitTotalLimit ? Number(rows[totalLimit]!.ord) : Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < uniqueParents.length; idx++) {
      const pk = uniqueParents[idx]!;
      const origParent: Id | null = pk === ROOTS ? null : pk;
      const cnt = countByParent.get(pk) ?? 0;
      const ord = idx + 1;
      if (cnt > perParentLimit || ord >= cutOrd) {
        overflowedParents.add(origParent);
        continue;
      }
      for (const item of byParentRows.get(pk) ?? []) kept.push(item);
    }
    return { rows: kept, overflowedParents, hitTotalLimit };
  }

  /** GR1 (ST8): validates and inserts a batch of imported `'link'` rows (first valid row wins per `(from, key)`). */
  async #applyImportedLinksPg(
    pg: TransactionSQL,
    batch: readonly ExportLinkRow[],
    seenKeysByFrom: Map<Id, Set<string>>,
    unindexedFolderIds: ReadonlySet<Id>,
  ): Promise<number> {
    const candidates: ExportLinkRow[] = [];
    const fromIds = new Set<Id>();
    const toIds = new Set<Id>();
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
      toIds.add(row.to);
    }
    if (candidates.length === 0) return 0;

    const isUnindexedPath = (p: string): boolean => {
      if (unindexedFolderIds.size === 0) return false;
      return p.split(SEPARATOR).some(seg => unindexedFolderIds.has(seg));
    };

    const docRows = await pg<{ id: string; path: string; doc: string }[]>`
      SELECT id, path, doc FROM atom WHERE id = ANY(${pg.array([...fromIds], "TEXT")})
    `;
    const docKeysByFrom = new Map<Id, Set<string>>();
    for (const r of docRows) {
      if (isUnindexedPath(r.path)) continue;
      docKeysByFrom.set(r.id, extractLinkKeysFromDocJson(r.doc));
    }

    const toRows = await pg<{ id: string; path: string }[]>`
      SELECT id, path FROM atom WHERE id = ANY(${pg.array([...toIds], "TEXT")})
    `;
    const existingTo = new Set<Id>();
    for (const r of toRows) {
      if (!isUnindexedPath(r.path)) existingTo.add(r.id);
    }

    const insFrom: string[] = [];
    const insKey: string[] = [];
    const insTo: string[] = [];
    for (const row of candidates) {
      const noteKeys = docKeysByFrom.get(row.from);
      if (!noteKeys || !noteKeys.has(row.key)) continue;
      if (!existingTo.has(row.to)) continue;
      let seen = seenKeysByFrom.get(row.from);
      if (seen !== undefined && (seen.has(row.key) || seen.size >= EDGE_CAP_PER_KIND)) continue;
      if (seen === undefined) {
        seen = new Set<string>();
        seenKeysByFrom.set(row.from, seen);
      }
      seen.add(row.key);
      insFrom.push(row.from);
      insKey.push(row.key);
      insTo.push(row.to);
    }
    if (insFrom.length === 0) return 0;
    await pg`
      INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight)
      SELECT from_id COLLATE "C", 'link', anchor_key COLLATE "C", to_id COLLATE "C", 1.0
      FROM UNNEST(
        ${pg.array(insFrom, "TEXT")}::text[],
        ${pg.array(insKey, "TEXT")}::text[],
        ${pg.array(insTo, "TEXT")}::text[]
      ) AS t(from_id, anchor_key, to_id)
      ON CONFLICT DO NOTHING
    `;
    return insFrom.length;
  }

  async #applyEdgeDiffPg(pg: TransactionSQL, ws: PgWriteState, diff: EdgeDiff): Promise<void> {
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
      await pg`
        DELETE FROM atom_edge e
        USING UNNEST(
          ${pg.array(delE.map(x => x.kind), "TEXT")}::text[],
          ${pg.array(delE.map(x => x.anchor_key), "TEXT")}::text[],
          ${pg.array(delE.map(x => x.to_id), "TEXT")}::text[]
        ) AS d(kind, anchor_key, to_id)
        WHERE e.from_id = ${diff.fromId} AND e.kind = d.kind AND e.anchor_key = d.anchor_key AND e.to_id = d.to_id
      `;
    }
    if (delP && delP.length > 0) {
      await pg`
        DELETE FROM atom_link_pending
        WHERE from_id = ${diff.fromId} AND key = ANY(${pg.array([...delP], "TEXT")})
      `;
    }
    if (insE && insE.length > 0) {
      const prepared = prepareEdgeInsertsForAtomPg(diff.fromId, insE);
      await dropUniqueAnchorEdgesForAtomPg(pg, diff.fromId, prepared);
      await pg`
        INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight)
        SELECT ${diff.fromId}, kind, anchor_key, to_id, weight
        FROM UNNEST(
          ${pg.array(prepared.map(x => x.kind), "TEXT")}::text[],
          ${pg.array(prepared.map(x => x.anchor_key), "TEXT")}::text[],
          ${pg.array(prepared.map(x => x.to_id), "TEXT")}::text[],
          ${pg.array(prepared.map(x => x.weight ?? 1.0), "FLOAT8")}::double precision[]
        ) AS t(kind, anchor_key, to_id, weight)
        ON CONFLICT DO NOTHING
      `;
    }
    if (insP && insP.length > 0) {
      const inserted = await pg<{ key: string }[]>`
        INSERT INTO atom_link_pending (from_id, key)
        SELECT ${diff.fromId}, k COLLATE "C" FROM UNNEST(${pg.array([...insP], "TEXT")}::text[]) AS t(k)
        ON CONFLICT DO NOTHING
        RETURNING key
      `;
      if (inserted.length > 0) ws.linkPendingAdded = true;
    }
  }

  async #textAuthorsByIdsPg(pg: TransactionSQL, ids: readonly Id[]): Promise<Map<Id, AtomTextAuthorRow>> {
    const out = new Map<Id, AtomTextAuthorRow>();
    if (ids.length === 0) return out;
    const unique = [...new Set(ids)];
    const rows = await pg<{ id: string; text_by: string | null; text_via: string | null; updated_by: string | null; updated_via: string | null }[]>`
      SELECT id, text_by, text_via, updated_by, updated_via FROM atom WHERE id = ANY(${pg.array(unique, "TEXT")})
    `;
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

  async #hasLinkWakePg(pg: TransactionSQL, skipKeys?: ReadonlySet<string>): Promise<boolean> {
    if (skipKeys === undefined || skipKeys.size === 0) {
      const [row] = await pg<{ one: number }[]>`SELECT 1 AS one FROM link_wake WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C" LIMIT 1`;
      return row !== undefined;
    }
    const skip = [...skipKeys];
    const [row] = await pg<{ one: number }[]>`
      SELECT 1 AS one
      FROM link_wake
      WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
        AND NOT EXISTS (
          SELECT 1 FROM UNNEST(${pg.array(skip, "TEXT")}::text[]) AS s(key) WHERE s.key COLLATE "C" = link_wake.key
        )
      LIMIT 1
    `;
    return row !== undefined;
  }

  async #pendingLinksForKeyPg(
    pg: TransactionSQL,
    key: string,
    afterFromId: string,
    limit: number,
  ): Promise<{ from_id: Id; doc_bytes: number }[]> {
    if (limit <= 0) return [];
    return await pg<{ from_id: string; doc_bytes: number }[]>`
      SELECT p.from_id, COALESCE(octet_length(a.doc), 0)::int AS doc_bytes
      FROM atom_link_pending p
      LEFT JOIN atom a ON a.id = p.from_id
      WHERE p.key = ${key}::text COLLATE "C"
        AND p.from_id > ${afterFromId}::text COLLATE "C"
      ORDER BY p.from_id ASC
      LIMIT ${limit}
    `;
  }

  async #linkWakeCursorPg(
    pg: TransactionSQL,
    afterKey: string,
    skipKeys?: ReadonlySet<string>,
  ): Promise<{ key: string; after_from_id: string } | null> {
    if (skipKeys === undefined || skipKeys.size === 0) {
      const [next] = await pg<{ key: string; after_from_id: string }[]>`
        SELECT key, after_from_id
        FROM link_wake
        WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
          AND key > ${afterKey}::text COLLATE "C"
        ORDER BY key ASC
        LIMIT 1
      `;
      if (next !== undefined) return next;
      const [first] = await pg<{ key: string; after_from_id: string }[]>`
        SELECT key, after_from_id
        FROM link_wake
        WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
        ORDER BY key ASC
        LIMIT 1
      `;
      return first ?? null;
    }
    const skip = [...skipKeys];
    const [next] = await pg<{ key: string; after_from_id: string }[]>`
      SELECT key, after_from_id
      FROM link_wake
      WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
        AND key > ${afterKey}::text COLLATE "C"
        AND NOT EXISTS (
          SELECT 1 FROM UNNEST(${pg.array(skip, "TEXT")}::text[]) AS s(key) WHERE s.key COLLATE "C" = link_wake.key
        )
      ORDER BY key ASC
      LIMIT 1
    `;
    if (next !== undefined) return next;
    const [first] = await pg<{ key: string; after_from_id: string }[]>`
      SELECT key, after_from_id
      FROM link_wake
      WHERE atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
        AND NOT EXISTS (
          SELECT 1 FROM UNNEST(${pg.array(skip, "TEXT")}::text[]) AS s(key) WHERE s.key COLLATE "C" = link_wake.key
        )
      ORDER BY key ASC
      LIMIT 1
    `;
    return first ?? null;
  }

  async #enqueueLinkWakesPg(pg: TransactionSQL, ws: PgWriteState, keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const unique = [...new Set(keys)];
    const rows = await pg<{ key: string }[]>`
      INSERT INTO link_wake (key, atom_id, after_from_id)
      SELECT w.key COLLATE "C",
             CASE WHEN EXISTS (
               SELECT 1 FROM link_wake r WHERE r.key = w.key COLLATE "C" AND r.atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
             ) THEN ${WAKE_AGAIN_ID}::text COLLATE "C" ELSE ${WAKE_RUNNING_ID}::text COLLATE "C" END,
             ''
      FROM (SELECT DISTINCT key FROM UNNEST(${pg.array(unique, "TEXT")}::text[]) AS t(key)) w
      WHERE EXISTS (
        SELECT 1 FROM atom_link_pending p WHERE p.key = w.key COLLATE "C"
      )
      ON CONFLICT (key, atom_id) DO NOTHING
      RETURNING key
    `;
    for (const r of rows) ws.linkWakeKeys.push(r.key);
    return rows.length;
  }

  async #finishLinkWakePg(pg: TransactionSQL, key: string, afterFromId: string, done: boolean): Promise<void> {
    if (!done) {
      await pg`
        UPDATE link_wake
        SET after_from_id = ${afterFromId}::text COLLATE "C"
        WHERE key = ${key}::text COLLATE "C" AND atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
      `;
      return;
    }
    await pg`
      DELETE FROM link_wake
      WHERE key = ${key}::text COLLATE "C" AND atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C"
    `;
    await pg`
      UPDATE link_wake
      SET atom_id = ${WAKE_RUNNING_ID}::text COLLATE "C", after_from_id = ''
      WHERE key = ${key}::text COLLATE "C" AND atom_id = ${WAKE_AGAIN_ID}::text COLLATE "C"
    `;
  }

  async #applyBulkEdgeOpsPg(pg: TransactionSQL, ws: PgWriteState, ops: BulkEdgeOps): Promise<void> {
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
      for (let i = 0; i < delE.length; i += 1000) {
        const s = delE.slice(i, i + 1000);
        await pg`
          DELETE FROM atom_edge e
          USING UNNEST(
            ${pg.array(s.map(x => x.from_id), "TEXT")}::text[],
            ${pg.array(s.map(x => x.kind), "TEXT")}::text[],
            ${pg.array(s.map(x => x.anchor_key), "TEXT")}::text[],
            ${pg.array(s.map(x => x.to_id), "TEXT")}::text[]
          ) AS d(from_id, kind, anchor_key, to_id)
          WHERE e.from_id = d.from_id AND e.kind = d.kind AND e.anchor_key = d.anchor_key AND e.to_id = d.to_id
        `;
      }
    }
    if (delP && delP.length > 0) {
      for (let i = 0; i < delP.length; i += 1000) {
        const s = delP.slice(i, i + 1000);
        await pg`
          DELETE FROM atom_link_pending p
          USING UNNEST(
            ${pg.array(s.map(x => x.from_id), "TEXT")}::text[],
            ${pg.array(s.map(x => x.key), "TEXT")}::text[]
          ) AS d(from_id, key)
          WHERE p.from_id = d.from_id AND p.key = d.key
        `;
      }
    }
    if (insE && insE.length > 0) {
      const preparedAll = prepareEdgeInsertsBulkPg(insE);
      for (let i = 0; i < preparedAll.length; i += 1000) {
        const s = preparedAll.slice(i, i + 1000);
        await dropUniqueAnchorEdgesBulkPg(pg, s);
        await pg`
          INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight)
          SELECT from_id, kind, anchor_key, to_id, weight
          FROM UNNEST(
            ${pg.array(s.map(x => x.from_id), "TEXT")}::text[],
            ${pg.array(s.map(x => x.kind), "TEXT")}::text[],
            ${pg.array(s.map(x => x.anchor_key), "TEXT")}::text[],
            ${pg.array(s.map(x => x.to_id), "TEXT")}::text[],
            ${pg.array(s.map(x => x.weight ?? 1.0), "FLOAT8")}::double precision[]
          ) AS t(from_id, kind, anchor_key, to_id, weight)
          ON CONFLICT DO NOTHING
        `;
      }
    }
    if (insP && insP.length > 0) {
      for (let i = 0; i < insP.length; i += 1000) {
        const s = insP.slice(i, i + 1000);
        const inserted = await pg<{ from_id: string }[]>`
          INSERT INTO atom_link_pending (from_id, key)
          SELECT from_id COLLATE "C", key COLLATE "C" FROM UNNEST(
            ${pg.array(s.map(x => x.from_id), "TEXT")}::text[],
            ${pg.array(s.map(x => x.key), "TEXT")}::text[]
          ) AS t(from_id, key)
          ON CONFLICT DO NOTHING
          RETURNING from_id
        `;
        if (inserted.length > 0) ws.linkPendingAdded = true;
      }
    }
  }

  async #linkSweepStatePg(pg: TransactionSQL): Promise<LinkSweepState> {
    const rows = await pg<{ name: string; value: string }[]>`
      SELECT name, value FROM store WHERE name IN ('link_parser', 'link_sweep_cursor', 'link_daily_at', 'link_daily_cursor')
    `;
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

  async #setLinkSweepStatePg(
    pg: TransactionSQL,
    patch: { parser?: string; cursor?: string; dailyAt?: number; dailyCursor?: string },
  ): Promise<void> {
    const pairs: [string, string][] = [];
    if (patch.parser !== undefined) pairs.push(["link_parser", patch.parser]);
    if (patch.cursor !== undefined) pairs.push(["link_sweep_cursor", patch.cursor]);
    if (patch.dailyAt !== undefined) pairs.push(["link_daily_at", String(Math.floor(patch.dailyAt))]);
    if (patch.dailyCursor !== undefined) pairs.push(["link_daily_cursor", patch.dailyCursor]);
    if (pairs.length === 0) return;
    await pg`
      INSERT INTO store (name, value)
      SELECT name COLLATE "C", value FROM UNNEST(
        ${pg.array(pairs.map(p => p[0]), "TEXT")}::text[],
        ${pg.array(pairs.map(p => p[1]), "TEXT")}::text[]
      ) AS t(name, value)
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
  }

  async #atomsForLinkSweepPg(pg: TransactionSQL, afterId: string, limit: number): Promise<{ id: Id; doc_bytes: number }[]> {
    if (limit <= 0) return [];
    return await pg<{ id: string; doc_bytes: number }[]>`
      SELECT id, COALESCE(octet_length(doc), 0)::int AS doc_bytes
      FROM atom
      WHERE id > ${afterId}::text COLLATE "C"
      ORDER BY id ASC
      LIMIT ${limit}
    `;
  }

  async #backfillTextAuthorsPg(
    pg: TransactionSQL,
    rows: readonly { id: Id; text_by: string; text_via: string | null }[],
  ): Promise<void> {
    if (rows.length === 0) return;
    // Strict `text_by IS NULL`: never overwrite system `""` or existing writers, and leave revision/updated_at/change untouched.
    await pg`
      UPDATE atom a
      SET text_by = t.text_by COLLATE "C",
          text_via = t.text_via COLLATE "C"
      FROM UNNEST(
        ${pg.array(rows.map(r => r.id), "TEXT")}::text[],
        ${pg.array(rows.map(r => r.text_by), "TEXT")}::text[],
        ${pg.array(rows.map(r => r.text_via), "TEXT")}::text[]
      ) AS t(id, text_by, text_via)
      WHERE a.id = t.id COLLATE "C"
        AND a.text_by IS NULL
    `;
  }

  async #markLinkSweepNeededPg(pg: TransactionSQL, ws: PgWriteState): Promise<void> {
    await this.#setLinkSweepStatePg(pg, { parser: "", cursor: "" });
    ws.linkSweepNeeded = true;
  }

  async #hasPendingLinksPg(pg: TransactionSQL): Promise<boolean> {
    const [row] = await pg<{ one: number }[]>`SELECT 1 AS one FROM atom_link_pending LIMIT 1`;
    return row !== undefined;
  }

  async #pendingLinksPagePg(
    pg: TransactionSQL,
    afterFromId: string,
    afterKey: string,
    limit: number,
  ): Promise<{ from_id: Id; key: string; doc_bytes: number }[]> {
    if (limit <= 0) return [];
    return await pg<{ from_id: string; key: string; doc_bytes: number }[]>`
      SELECT p.from_id, p.key, COALESCE(octet_length(a.doc), 0)::int AS doc_bytes
      FROM atom_link_pending p
      LEFT JOIN atom a ON a.id = p.from_id
      WHERE (p.from_id, p.key) > (${afterFromId}::text COLLATE "C", ${afterKey}::text COLLATE "C")
        AND NOT EXISTS (
          SELECT 1 FROM bin_link b
          WHERE b.from_id = p.from_id AND b.key = p.key AND b.to_id <> ''
        )
      ORDER BY p.from_id ASC, p.key ASC
      LIMIT ${limit}
    `;
  }

  async #existingFoldedNameKeysPg(pg: TransactionSQL, foldedKeys: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (foldedKeys.length === 0) return out;
    const { allNorms, originalsByNorm } = expandPendingLookupNorms(foldedKeys);
    if (allNorms.length === 0) return out;
    const rows = await pg<{ norm_key: string }[]>`
      SELECT q.norm_key
      FROM UNNEST(${pg.array(allNorms, "TEXT")}::text[]) AS q(norm_key)
      WHERE EXISTS (
        SELECT 1 FROM name_key nk
        WHERE nk.word = 0 AND nk.key = q.norm_key COLLATE "C"
        LIMIT 1
      )
    `;
    for (const r of rows) {
      const origs = originalsByNorm.get(r.norm_key);
      if (origs !== undefined) {
        for (const o of origs) out.add(o);
      }
    }
    return out;
  }

  async #deleteBinEntryPg(pg: TransactionSQL, binId: Id, ownerId: Id | null, nowMs: number): Promise<boolean> {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const cutoff = nowMs - BIN_RETENTION_MS;
    const [found] = await pg<{ id: string }[]>`
      SELECT id FROM bin WHERE id = ${text(binId, "id")} AND coalesce(owner_id, '') = ${ownerKey} AND at > ${cutoff}
    `;
    if (!found) return false;
    await this.#deleteBinIdsPg(pg, [found.id]);
    return true;
  }

  async #emptyBinStepPg(pg: TransactionSQL, ownerId: Id | null, _nowMs: number, limits?: BinPurgeLimits): Promise<{ removedEntries: number; more: boolean }> {
    const ownerKey = ownerId === null ? "" : text(ownerId, "owner_id");
    const maxAtoms = limits?.maxAtoms ?? BIN_PURGE_MAX_ATOMS;
    const maxBytes = limits?.maxBytes ?? BIN_PURGE_MAX_BYTES;
    const candidates = await pg<{ id: string; atoms: number | string; bytes: number | string }[]>`
      SELECT id, atoms, bytes FROM bin WHERE coalesce(owner_id, '') = ${ownerKey} ORDER BY at ASC, id ASC LIMIT 200
    `;
    if (candidates.length === 0) return { removedEntries: 0, more: false };
    const chosen: Id[] = [];
    let totalAtoms = 0;
    let totalBytes = 0;
    for (const c of candidates) {
      const ca = Number(c.atoms);
      const cb = Number(c.bytes);
      if (chosen.length > 0 && (totalAtoms + ca > maxAtoms || totalBytes + cb > maxBytes)) {
        break;
      }
      chosen.push(c.id);
      totalAtoms += ca;
      totalBytes += cb;
    }
    await this.#deleteBinIdsPg(pg, chosen);
    const [remaining] = await pg<{ one: number }[]>`
      SELECT 1 AS one FROM bin WHERE coalesce(owner_id, '') = ${ownerKey} LIMIT 1
    `;
    return { removedEntries: chosen.length, more: remaining !== undefined };
  }

  async #transferBinToAdminPg(pg: TransactionSQL, removedUserId: Id): Promise<number> {
    const uid = text(removedUserId, "owner_id");
    const rows = await pg<{ id: string }[]>`
      UPDATE bin SET owner_id = NULL, was_owner = ${uid} WHERE coalesce(owner_id, '') = ${uid} RETURNING id
    `;
    return rows.length;
  }

  async #clearUserDraftsAndOpenedPg(pg: TransactionSQL, userId: Id): Promise<void> {
    const uid = text(userId, "user_id");
    // A50: serialize against concurrent `recordOpened` for this user until user deletion commits.
    await pg`SELECT pg_advisory_xact_lock(hashtext('opened:' || ${uid}))`;
    await pg`DELETE FROM draft WHERE user_id = ${uid}`;
    await pg`DELETE FROM opened WHERE user_id = ${uid}`;
  }

  async #insertBulkSubtreePg(pg: TransactionSQL, ws: PgWriteState, input: BulkSubtreeInsertInput): Promise<Atom> {
    if (input.atoms.length === 0) throw new AtomError("input.invalid", "atoms: empty bulk insert");
    const maker = makerOf(input.by) ?? ws.by;
    if (input.deleteBinId !== undefined) {
      const [binRow] = await pg<{ id: string }[]>`SELECT id FROM bin WHERE id = ${text(input.deleteBinId, "bin_id")}`;
      if (!binRow) throw new AtomError("atom.not_found", input.deleteBinId);
      for (let i = 0; i < input.atoms.length; i += 1000) {
        const chunk = input.atoms.slice(i, i + 1000).map(a => a.id);
        const [clash] = await pg<{ id: string }[]>`SELECT id FROM atom WHERE id = ANY(${pg.array(chunk, "TEXT")}) LIMIT 1`;
        if (clash) throw new AtomError("bin.id_taken", clash.id);
      }
    }

    const rowsToInsert: Row[] = [];
    let rootRow: Row | null = null;
    for (const a of input.atoms) {
      if (levelOf(a.path) > DEPTH_LIMIT) throw new AtomError("atom.too_deep", a.name);
      if (a.id === input.rootId && (await this.#childPlaceRowPg(pg, a.parent_id ?? ROOTS, a.name))) {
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
      rowsToInsert.push(row);
      if (a.id === input.rootId) rootRow = row;
    }
    if (rootRow === null) throw new AtomError("input.invalid", "rootId not in atoms");

    // Prepare grant list + grant rows beside atoms (zero per-list change rows).
    if (input.grants.length > 0) {
      const rbac = await this.#placeByUrnRowPg(pg, "rbac");
      if (!rbac) throw new AtomError("store.failed", "rbac folder missing");
      const nowIso = new Date().toISOString();
      for (const gl of input.grants) {
        const listId = newId();
        const listPath = pathUnder(rbac.path, listId);
        rowsToInsert.push({
          id: listId,
          parent_id: rbac.id,
          path: listPath,
          name: gl.atomId,
          type: GRANT_LIST,
          system: 0,
          doc: JSON.stringify({ name: gl.atomId, type: GRANT_LIST }),
          config: null,
          urn: null,
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: maker?.user ?? null,
          updated_by: maker?.user ?? null,
          created_via: maker?.via ?? null,
          updated_via: maker?.via ?? null,
        });
        for (const g of gl.grants) {
          const gType = g.kind === "user" ? "atom.rbac.user" : "atom.rbac.group";
          const gId = newId();
          rowsToInsert.push({
            id: gId,
            parent_id: listId,
            path: pathUnder(listPath, gId),
            name: g.principalId,
            type: gType,
            system: 0,
            doc: JSON.stringify({ name: g.principalId, type: gType, role_id: g.roleId }),
            config: null,
            urn: null,
            revision: 1,
            created_at: nowIso,
            updated_at: nowIso,
            created_by: maker?.user ?? null,
            updated_by: maker?.user ?? null,
            created_via: maker?.via ?? null,
            updated_via: maker?.via ?? null,
          });
        }
      }
    }

    // Batch-insert `atom` rows in chunks of 250 using UNNEST so 5,000 atoms stay O(20) RTTs.
    const ATOM_BATCH = 250;
    for (let i = 0; i < rowsToInsert.length; i += ATOM_BATCH) {
      const slice = rowsToInsert.slice(i, i + ATOM_BATCH);
      await this.#writeAtomPg(pg, ws, { kind: "insertMany", rows: slice });
    }

    // Batch-index every indexed row into `name_key`, `name_del`, and queue `name_text` + `atom_text` flush.
    const BATCH_TUPLES = 2500;
    let kWords: number[] = [];
    let kKeys: string[] = [];
    let kIds: string[] = [];
    let dDels: string[] = [];
    let dIds: string[] = [];
    const flushKeys = async () => {
      if (kIds.length === 0) return;
      await pg`
        INSERT INTO name_key (word, key, id)
        SELECT * FROM UNNEST(
          ${pg.array(kWords, "INT2")}::smallint[],
          ${pg.array(kKeys, "TEXT")}::text[],
          ${pg.array(kIds, "TEXT")}::text[]
        )
        ON CONFLICT DO NOTHING
      `;
      kWords = [];
      kKeys = [];
      kIds = [];
    };
    const flushDels = async () => {
      if (dIds.length === 0) return;
      await pg`
        INSERT INTO name_del (del, id)
        SELECT * FROM UNNEST(
          ${pg.array(dDels, "TEXT")}::text[],
          ${pg.array(dIds, "TEXT")}::text[]
        )
        ON CONFLICT DO NOTHING
      `;
      dDels = [];
      dIds = [];
    };

    // Resolve unindexed folder paths and `types` folder ONCE before looping (zero per-row RTTs inside STORE_WRITE_LOCK).
    const unindexedUrns = [...(await this.#listedPg(pg, ws))];
    const unindexedUrnSet = new Set(unindexedUrns);
    const unindexedPaths: string[] = [];
    if (unindexedUrns.length > 0) {
      const foundUnindexed = await pg<{ path: string }[]>`
        SELECT path FROM atom WHERE urn = ANY(${pg.array(unindexedUrns, "TEXT")})
      `;
      for (const f of foundUnindexed) unindexedPaths.push(f.path);
    }
    const isIndexedBulk = (path: string, urn: string | null): boolean => {
      if (urn !== null && unindexedUrnSet.has(urn)) return false;
      for (const p of unindexedPaths) {
        if (path === p || path.startsWith(`${p}/`)) return false;
      }
      return true;
    };
    const [typesFolder] = await pg<{ id: string }[]>`SELECT id FROM atom WHERE urn = 'types'`;
    const typesFolderId = typesFolder?.id ?? null;

    const pathsByType = new Map<string, SearchPath[]>();
    const pathsForType = async (typeName: string): Promise<SearchPath[]> => {
      let cached = pathsByType.get(typeName);
      if (cached === undefined) {
        cached = await this.#searchPathsOfPg(pg, typeName);
        pathsByType.set(typeName, cached);
      }
      return cached;
    };

    const BATCH_TEXT = 250;
    let nameTextBatch: Array<{ id: string; name: string; plain: string; name_trgm: string[]; plain_trgm: string[] }> = [];
    let bodyTextBatch: Array<{ id: string; seq: number; tokens: string[] }> = [];
    let tagAtomIds: string[] = [];
    let tagKeys: string[] = [];
    let tagDisplays: string[] = [];

    const flushTags = async () => {
      if (tagAtomIds.length === 0) return;
      await pg`
        INSERT INTO atom_tag (atom_id, tag_key, display, source)
        SELECT v.atom_id, v.tag_key, v.display, 'frontmatter'
        FROM UNNEST(
          ${pg.array(tagAtomIds, "TEXT")}::text[],
          ${pg.array(tagKeys, "TEXT")}::text[],
          ${pg.array(tagDisplays, "TEXT")}::text[]
        ) AS v(atom_id, tag_key, display)
        ON CONFLICT (atom_id, tag_key, source) DO UPDATE SET display = EXCLUDED.display
      `;
      tagAtomIds = [];
      tagKeys = [];
      tagDisplays = [];
    };

    const flushNameTexts = async () => {
      if (nameTextBatch.length === 0) return;
      await pg`
        INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
        SELECT x.id, x.name, x.plain, x.name_trgm, x.plain_trgm
        FROM jsonb_to_recordset(CAST(${JSON.stringify(nameTextBatch)} AS text)::jsonb)
          AS x(id text, name text, plain text, name_trgm text[], plain_trgm text[])
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          plain = EXCLUDED.plain,
          name_trgm = EXCLUDED.name_trgm,
          plain_trgm = EXCLUDED.plain_trgm
      `;
      nameTextBatch = [];
    };
    const flushBodyTexts = async () => {
      if (bodyTextBatch.length === 0) return;
      await pg`
        INSERT INTO atom_text (id, seq, tsv)
        SELECT x.id, x.seq, array_to_tsvector(x.tokens)
        FROM jsonb_to_recordset(CAST(${JSON.stringify(bodyTextBatch)} AS text)::jsonb)
          AS x(id text, seq bigint, tokens text[])
        ON CONFLICT (id) DO UPDATE SET seq = EXCLUDED.seq, tsv = EXCLUDED.tsv
      `;
      bodyTextBatch = [];
    };

    for (const row of rowsToInsert) {
      if (row.urn === "types" || (typesFolderId !== null && row.parent_id === typesFolderId && row.type === "atom.type")) {
        ws.typesTouched = true;
      }
      if (isIndexedBulk(row.path, row.urn)) {
        for (const [w, k] of nameIndexKeysOf(row.name)) {
          kWords.push(w);
          kKeys.push(k);
          kIds.push(row.id);
          if (kIds.length >= BATCH_TUPLES) await flushKeys();
        }
        for (const d of delKeysOfName(row.name)) {
          dDels.push(d);
          dIds.push(row.id);
          if (dIds.length >= BATCH_TUPLES) await flushDels();
        }
        const folded = nameIndexText(fold(row.name));
        const plain = nameIndexText(strip(row.name));
        nameTextBatch.push({
          id: row.id,
          name: folded,
          plain,
          name_trgm: trigramsOf(folded),
          plain_trgm: trigramsOf(plain),
        });
        if (nameTextBatch.length >= BATCH_TEXT) await flushNameTexts();

        const searchPaths = await pathsForType(row.type);
        if (searchPaths.length > 0) {
          if (ws.vecDim !== null) ws.vecOps.push(row.id);
          const parsedDoc = JSON.parse(row.doc) as JsonObject;
          const body = strip(extractText(parsedDoc, searchPaths));
          if (body !== "") {
            const tokens = pgTokensOf(body);
            if (tokens.length > 0) {
              const seq = await this.#nextTextSeqPg(pg, ws);
              bodyTextBatch.push({ id: row.id, seq, tokens });
              if (bodyTextBatch.length >= BATCH_TEXT) await flushBodyTexts();
            }
          }
        }
        if (row.doc.includes('"tags"') && (row.type === "atom.file.markdown" || searchPaths.some(p => p.kind === "fields"))) {
          for (const tag of extractFrontmatterTagsFromDocJson(row.doc)) {
            tagAtomIds.push(row.id);
            tagKeys.push(tag.tag_key);
            tagDisplays.push(tag.display);
            if (tagAtomIds.length >= BATCH_TUPLES) await flushTags();
          }
        }
      }
    }
    await flushKeys();
    await flushDels();
    await flushNameTexts();
    await flushBodyTexts();
    await flushTags();

    // C1, C2, C4: exactly ONE `created` change for the whole restore/undo/copy, with `atoms: n`.
    await this.#changedPg(pg, ws, "created", rootRow, maker, { atoms: input.atoms.length });

    if (input.deleteBinId !== undefined) {
      const bid = text(input.deleteBinId, "bin_id");
      await pg`DELETE FROM bin_grant WHERE bin_id = ${bid}`;
      await pg`DELETE FROM bin_link WHERE bin_id = ${bid}`;
      await pg`DELETE FROM bin_atom WHERE bin_id = ${bid}`;
      await pg`DELETE FROM bin WHERE id = ${bid}`;
    }
    return toAtom(rootRow);
  }

  async #binAtomIdsPg(pg: TransactionSQL, ownerIds: readonly (Id | null)[], atomIds: readonly Id[], nowMs: number): Promise<ReadonlySet<Id>> {
    if (ownerIds.length === 0 || atomIds.length === 0) return new Set();
    const ownerKeys = [...new Set(ownerIds.map(o => (o === null ? "" : text(o, "owner_id"))))];
    const aids = [...new Set(atomIds.map(a => text(a, "atom_id")))];
    const cutoff = nowMs - BIN_RETENTION_MS;
    const rows = await pg<{ id: string }[]>`
      SELECT DISTINCT ba.id
      FROM bin b
      JOIN bin_atom ba ON ba.bin_id = b.id
      WHERE coalesce(b.owner_id, '') = ANY(${pg.array(ownerKeys, "TEXT")})
        AND b.at > ${cutoff}
        AND ba.id = ANY(${pg.array(aids, "TEXT")})
    `;
    return new Set(rows.map(r => r.id));
  }

  async #getDraftPg(pg: TransactionSQL, userId: Id, atomId: Id, app?: string): Promise<DraftEntry | null> {
    const uid = text(userId, "user_id");
    const aid = text(atomId, "atom_id");
    const [row] =
      app !== undefined
        ? await pg<{ user_id: string; atom_id: string; app: string; revision: number | string; base: string | null; text: string; at: number | string }[]>`
            SELECT user_id, atom_id, app, revision, base, text, at
            FROM draft
            WHERE user_id = ${uid} AND atom_id = ${aid} AND app = ${text(app, "app")}
          `
        : await pg<{ user_id: string; atom_id: string; app: string; revision: number | string; base: string | null; text: string; at: number | string }[]>`
            SELECT user_id, atom_id, app, revision, base, text, at
            FROM draft
            WHERE user_id = ${uid} AND atom_id = ${aid}
            ORDER BY at DESC
            LIMIT 1
          `;
    if (!row) return null;
    return { userId: row.user_id, atomId: row.atom_id, app: row.app, revision: Number(row.revision), base: row.base ?? null, text: row.text, at: Number(row.at) };
  }

  async #listDraftMetasPg(pg: TransactionSQL, userId: Id, limit = DRAFT_MAX_PER_USER): Promise<DraftMeta[]> {
    const uid = text(userId, "user_id");
    const cap = Math.max(1, Math.min(DRAFT_MAX_PER_USER, Math.floor(limit)));
    const rows = await pg<{ user_id: string; atom_id: string; app: string; revision: number | string; base: string | null; size: number | string; at: number | string }[]>`
      SELECT user_id, atom_id, app, revision, base, octet_length(text) AS size, at
      FROM draft
      WHERE user_id = ${uid}
      ORDER BY at DESC
      LIMIT ${cap}
    `;
    return rows.map(r => ({ userId: r.user_id, atomId: r.atom_id, app: r.app, revision: Number(r.revision), base: r.base ?? null, size: Number(r.size), at: Number(r.at) }));
  }

  async #listOpenedPg(pg: TransactionSQL, userId: Id, limit = OPENED_MAX_PER_USER): Promise<OpenedEntry[]> {
    const uid = text(userId, "user_id");
    const cap = Math.max(1, Math.min(OPENED_MAX_PER_USER, Math.floor(limit)));
    const rows = await pg<{ user_id: string; atom_id: string; at: number | string }[]>`
      SELECT user_id, atom_id, at
      FROM opened
      WHERE user_id = ${uid}
      ORDER BY at DESC, atom_id ASC
      LIMIT ${cap}
    `;
    return rows.map(r => ({ userId: r.user_id, atomId: r.atom_id, at: Number(r.at) }));
  }

  async #isMemberPublicPg(pg: TransactionSQL, user_id: Id, group_id: Id): Promise<boolean> {
    const who = await this.#whoPg(pg);
    return who !== null && (await this.#isMemberPg(pg, who, text(group_id, "group_id"), text(user_id, "user_id")));
  }

  // ---- Search (CL4: tier-for-tier match with SQLite) ----

  #searchHost(ws: PgWriteState | null): PgSearchHost<Row, Who> {
    return {
      listLookAtMost: LIST_LOOK_AT_MOST,
      whole,
      askerPg: (pg, permission) => this.#askerPg(pg, permission),
      whoPg: pg => this.#whoPg(pg),
      listsOfWho: who => who.lists,
      listsForMapPg: (pg, listsId, ids) => this.#listsForMapPg(pg, listsId, ids),
      governingPg: (pg, who, path) => this.#governingPg(pg, who, path),
      holdsPg: (pg, who, list, user, permission_id) => this.#holdsPg(pg, who, list, user, permission_id),
      listedPg: pg => this.#listedPg(pg, ws ?? undefined),
      placeByUrnRowPg: (pg, urn) => this.#placeByUrnRowPg(pg, urn),
      placeRowPg: (pg, id) => this.#placeRowPg(pg, id),
      placesPg: (pg, ids) => this.#placesPg(pg, ids),
      placesOfChildrenPg: (pg, parent, limit, after, options) => this.#placesOfChildrenPg(pg, parent, limit, after, options),
      searchPathsOfPg: (pg, typeName) => this.#searchPathsOfPg(pg, typeName),
      flushPendingTexts: async pg => {
        if (ws !== null) {
          if (ws.textOps.length > 0) await this.#writeTextsPg(pg, ws, false);
          if (ws.bodyOps.length > 0) await this.#writeBodyTextsPg(pg, ws, false);
        }
      },
      scanPlacesAsPg: (pg, user_id, root_id, options) => this.#scanPlacesAsPg(pg, user_id, root_id, options),
      normalizePlace,
      normalizeRow,
      toAtom,
    };
  }

  #findAsPg(
    pg: TransactionSQL,
    ws: PgWriteState | null,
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
    return findAsPg(this.#searchHost(ws), pg, user_id, permission, sought, limit, also, from, within, place, filters);
  }

  // ---- Permission-filtered listings (P5, P10, P11, P14, P19, P20, P23) ----

  async #childrenAsPg(
    pg: TransactionSQL,
    user_id: Id,
    permission: string,
    parent_id: Id | null,
    page?: PageRequest,
    also?: string,
  ): Promise<PageAs> {
    const user = text(user_id, "user_id");
    const parent = textOrNull(parent_id, "parent_id");
    const parentKey = parent ?? ROOTS;
    const asking = await this.#askingAsPg(pg, user, permission, also);
    const list = listOf("childrenAs:2", parentKey, user, ...asking.names);
    const oldList = listOf("childrenAs", parentKey, user, ...asking.names);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    let cursorName = from ?? "";
    let cursorKey: string | null = from === null ? "" : null;

    const who = await this.#whoPg(pg);
    if (!who) return asking.empty();

    let inherited: Id | null = null;
    if (parent !== null) {
      const above = await this.#placeRowPg(pg, parent);
      if (!above) return asking.empty();
      inherited = await this.#governingPg(pg, who, above.path);
    }

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const lookedRaw =
        cursorKey === null
          ? await pg<(Place & { sort_key: string })[]>`
              SELECT id, parent_id, path, name, type, system, sort_key
              FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey}
                AND (sort_key COLLATE "C", name COLLATE "C") > (
                  coalesce(
                    (SELECT sort_key FROM atom WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey} AND (name COLLATE "C") = ${cursorName}),
                    ${sortKey(cursorName)}
                  ) COLLATE "C",
                  ${cursorName}::text COLLATE "C"
                )
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT ${step}
            `
          : await pg<(Place & { sort_key: string })[]>`
              SELECT id, parent_id, path, name, type, system, sort_key
              FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey}
                AND (sort_key COLLATE "C", name COLLATE "C") > (${cursorKey}::text COLLATE "C", ${cursorName}::text COLLATE "C")
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT ${step}
            `;
      left -= lookedRaw.length;

      const own = await this.#listsForMapPg(pg, who.lists, lookedRaw.map(p => p.id));
      for (const rawPlace of lookedRaw) {
        const { sort_key: rowKey, ...rest } = rawPlace;
        const place = normalizePlace(rest);
        const verdict = await asking.verdict(who, own.get(place.id) ?? inherited, place);
        if (verdict === null) return await this.#shownPg(pg, seen, list, cursorName, asking.also);
        if (verdict.holds) {
          if (seen.length === limit) return await this.#shownPg(pg, seen, list, seen[limit - 1]!.place.name, asking.also);
          seen.push({ place, held: verdict.held, mark: place.name });
        }
        cursorName = place.name;
        cursorKey = rowKey;
      }

      if (lookedRaw.length < step) return await this.#shownPg(pg, seen, list, null, asking.also);
      if (left <= 0) return await this.#shownPg(pg, seen, list, cursorName, asking.also);
    }
  }

  async #childrenAsLightPg(
    pg: TransactionSQL,
    user_id: Id,
    permission: string,
    parent_id: Id | null,
    page?: PageRequest,
    also?: string,
  ): Promise<LightPageAs> {
    const user = text(user_id, "user_id");
    const parent = textOrNull(parent_id, "parent_id");
    const parentKey = parent ?? ROOTS;
    const asking = await this.#askingAsPg(pg, user, permission, also);
    const list = listOf("childrenAsLight:2", parentKey, user, ...asking.names);
    const oldList = listOf("childrenAsLight", parentKey, user, ...asking.names);
    const { after, limit } = asked(page);
    const from = this.#openOrderedMark(list, oldList, after);
    let cursorName = from ?? "";
    let cursorKey: string | null = from === null ? "" : null;

    const who = await this.#whoPg(pg);
    if (!who) return asking.also ? { atoms: [], next: null, held: [] } : { atoms: [], next: null };

    let inherited: Id | null = null;
    if (parent !== null) {
      const above = await this.#placeRowPg(pg, parent);
      if (!above) return asking.also ? { atoms: [], next: null, held: [] } : { atoms: [], next: null };
      inherited = await this.#governingPg(pg, who, above.path);
    }

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const lookedRaw =
        cursorKey === null
          ? await pg<(Place & { sort_key: string })[]>`
              SELECT id, parent_id, path, name, type, system, sort_key
              FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey}
                AND (sort_key COLLATE "C", name COLLATE "C") > (
                  coalesce(
                    (SELECT sort_key FROM atom WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey} AND (name COLLATE "C") = ${cursorName}),
                    ${sortKey(cursorName)}
                  ) COLLATE "C",
                  ${cursorName}::text COLLATE "C"
                )
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT ${step}
            `
          : await pg<(Place & { sort_key: string })[]>`
              SELECT id, parent_id, path, name, type, system, sort_key
              FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${parentKey}
                AND (sort_key COLLATE "C", name COLLATE "C") > (${cursorKey}::text COLLATE "C", ${cursorName}::text COLLATE "C")
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT ${step}
            `;
      left -= lookedRaw.length;

      const own = await this.#listsForMapPg(pg, who.lists, lookedRaw.map(p => p.id));
      for (const rawPlace of lookedRaw) {
        const { sort_key: rowKey, ...rest } = rawPlace;
        const place = normalizePlace(rest);
        const verdict = await asking.verdict(who, own.get(place.id) ?? inherited, place);
        if (verdict === null) return await this.#shownLightPg(pg, seen, list, cursorName, asking.also);
        if (verdict.holds) {
          if (seen.length === limit) return await this.#shownLightPg(pg, seen, list, seen[limit - 1]!.place.name, asking.also);
          seen.push({ place, held: verdict.held, mark: place.name });
        }
        cursorName = place.name;
        cursorKey = rowKey;
      }

      if (lookedRaw.length < step) return await this.#shownLightPg(pg, seen, list, null, asking.also);
      if (left <= 0) return await this.#shownLightPg(pg, seen, list, cursorName, asking.also);
    }
  }

  async #subtreeAsPg(
    pg: TransactionSQL,
    user_id: Id,
    permission: string,
    id: Id,
    page?: PageRequest,
    also?: string,
    closing?: Id[],
  ): Promise<PageAs> {
    const user = text(user_id, "user_id");
    const top = await this.#placeRowPg(pg, text(id, "id"));
    const asking = await this.#askingAsPg(pg, user, permission, also);
    const closed = closedOf(closing);
    const { after, limit } = asked(page);
    if (!top) {
      if (after !== null) throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
      return asking.empty();
    }
    const list = listOf("subtreeAs", top.path, user, ...asking.names, ...[...closed].sort());
    const { lower } = below(top.path);
    const upper = closed.has(top.id) ? lower : below(top.path).upper;
    let cursor: string | null = after === null ? null : this.#marks.open(list, after);

    const shut: string[] = [];
    for (const closedId of closed) {
      const p = (await this.#placeRowPg(pg, closedId))?.path;
      if (p !== undefined && p > lower && p < upper) shut.push(p);
    }
    shut.sort();

    const who = await this.#whoPg(pg);
    if (!who) return asking.empty();

    const governs = new Map<string, Id | null>();
    const inherited = async (path: string): Promise<Id | null> => {
      const at = path.lastIndexOf(SEPARATOR);
      if (at === -1) return null;
      const above = path.slice(0, at);
      if (!governs.has(above)) governs.set(above, await this.#governingPg(pg, who, above));
      return governs.get(above)!;
    };

    const seen: Seen[] = [];
    let left = LIST_LOOK_AT_MOST;
    let hidden: string | null = null;
    for (;;) {
      const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
      const from = cursor === null || cursor < lower ? lower : cursor;
      const next = shut.find(path => path > from);
      const until = next === undefined ? upper : next + SEPARATOR;
      const take = cursor === null ? step - 1 : step;
      const belowRaw =
        take > 0
          ? await pg<Place[]>`
              SELECT id, parent_id, path, name, type, system
              FROM atom
              WHERE path > ${cursor === null ? lower : from} AND path < ${until}
              ORDER BY path ASC
              LIMIT ${take}
            `
          : [];
      const looked: Place[] = cursor === null ? [top, ...belowRaw.map(normalizePlace)] : belowRaw.map(normalizePlace);
      left -= looked.length;

      const own = await this.#listsForMapPg(pg, who.lists, looked.map(p => p.id));
      for (const place of looked) {
        if (hidden !== null && place.path.startsWith(hidden)) continue;
        const grants = own.get(place.id) ?? (await inherited(place.path));
        const verdict = await asking.verdict(who, grants, place);
        if (verdict === null) return await this.#shownPg(pg, seen, list, cursor, asking.also);
        if (verdict.holds) {
          if (seen.length === limit) return await this.#shownPg(pg, seen, list, seen[limit - 1]!.mark, asking.also);
          const isShut = closed.has(place.id);
          seen.push({ place, held: verdict.held, mark: isShut ? below(place.path).upper : place.path });
          governs.set(place.path, grants);
          cursor = isShut ? below(place.path).upper : place.path;
        } else {
          hidden = place.path + SEPARATOR;
          cursor = below(place.path).upper;
        }
      }

      if (looked.length < step && until === upper) return await this.#shownPg(pg, seen, list, null, asking.also);
      if (looked.length < step && (cursor === null || cursor < below(next!).upper)) cursor = below(next!).upper;
      if (left <= 0) return await this.#shownPg(pg, seen, list, cursor, asking.also);
    }
  }

  /** FL12, ST9: bounded batched index-only permission-checked subtree scan (`tree`, `grep`), zero N+1 RTTs. */
  async #scanPlacesAsPg(
    pg: TransactionSQL,
    user_id: Id,
    root_id: Id | readonly Id[],
    options: ScanPlacesOptions,
  ): Promise<ScanPlacesResult> {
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
    const asking = await this.#askingAsPg(pg, user, options.permission, options.alsoPermission);
    const requireBoth = options.alsoPermission !== undefined;

    const who = await this.#whoPg(pg);
    if (!who || rootIds.length === 0) {
      return { places: [], hasChildren: new Set(), visited: 0, truncated: false };
    }

    const tops: Place[] = [];
    if (isMulti) {
      const topRows = await pg<Place[]>`
        SELECT id, parent_id, path, name, type, system
        FROM atom
        WHERE id = ANY(${pg.array(rootIds, "TEXT")})
      `;
      const byId = new Map(topRows.map(r => {
        const p = normalizePlace(r);
        return [p.id, p];
      }));
      for (const id of rootIds) {
        const row = byId.get(id);
        if (row && !row.path.split(SEPARATOR).some(seg => excluded.has(seg))) tops.push(row);
      }
    } else {
      const row = await this.#placeRowPg(pg, rootIds[0]!);
      if (row && !row.path.split(SEPARATOR).some(seg => excluded.has(seg))) tops.push(row);
    }
    if (tops.length === 0) {
      return { places: [], hasChildren: new Set(), visited: 0, truncated: false };
    }

    const passes = async (grants: Id | null, place: Place): Promise<boolean | null> => {
      const verdict = await asking.verdict(who, grants, place);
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
        const allTopAncIds = [...new Set(tops.flatMap(t => t.path.split(SEPARATOR)))];
        const topListMap = await this.#listsForMapPg(pg, who.lists, allTopAncIds);
        const topGoverning = (path: string): Id | null => {
          const segs = path.split(SEPARATOR);
          for (let k = segs.length - 1; k >= 0; k--) {
            const lid = topListMap.get(segs[k]!);
            if (lid !== undefined) return lid;
          }
          return null;
        };
        for (const top of tops) {
          if (seenIds.has(top.id)) continue;
          seenIds.add(top.id);
          const grants = topGoverning(top.path);
          const ok = await passes(grants, top);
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
        governs.set(top.id, await this.#governingPg(pg, who, top.path));
        seenIds.add(top.id);
        frontier = [top];
      }

      const BREADTH_BATCH = 200;
      for (let depth = 1; !stopped && frontier.length > 0 && (maxDepth === undefined || depth <= maxDepth); depth++) {
        const remShow = Math.min(maxVisited - visibleVisited, limit - places.length);
        const remHid = maxHidden - hiddenVisited;
        const levelFetch = Math.min(BREADTH_BATCH * 4, Math.max(1, remShow) + Math.max(1, remHid) + 1);
        const frontierIds = frontier.map(p => p.id);
        const fetchedRaw = await pg<(Place & { sort_key: string })[]>`
          SELECT c.id, c.parent_id, c.path, c.name, c.type, c.system, c.sort_key
          FROM (
            SELECT pid COLLATE "C" AS pid, ord
            FROM unnest(${pg.array(frontierIds, "TEXT")}::text[]) WITH ORDINALITY AS u(pid, ord)
            ORDER BY ord ASC
            OFFSET 0
          ) p
          JOIN LATERAL (
            SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.sort_key
            FROM atom a
            WHERE (coalesce(a.parent_id, '') COLLATE "C") = p.pid
              AND (a.sort_key COLLATE "C", a.name COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C")
            ORDER BY a.sort_key COLLATE "C" ASC, a.name COLLATE "C" ASC
            LIMIT ${levelFetch + 1}
          ) c ON true
          ORDER BY p.ord ASC, c.sort_key COLLATE "C" ASC, c.name COLLATE "C" ASC
          LIMIT ${levelFetch + 1}
        `;
        const hitRowCap = fetchedRaw.length > levelFetch;
        const overflowParentId = hitRowCap ? fetchedRaw[levelFetch]!.parent_id : null;
        if (hitRowCap) fetchedRaw.length = levelFetch;
        const fetched = fetchedRaw.map(r => ({ ...normalizePlace(r), sort_key: r.sort_key }));

        const own = await this.#listsForMapPg(pg, who.lists, fetched.map(p => p.id));
        const byParent = new Map<Id, Array<Place & { sort_key: string }>>();
        for (const place of fetched) {
          const pid = place.parent_id!;
          let group = byParent.get(pid);
          if (group === undefined) {
            group = [];
            byParent.set(pid, group);
          }
          group.push(place);
        }

        const nextFrontier: Place[] = [];
        for (const parent of frontier) {
          const group = byParent.get(parent.id) ?? [];
          const startPlaces = places.length;
          const startNext = nextFrontier.length;
          const addedSeen: Id[] = [];
          const rollbackParent = (): void => {
            places.length = startPlaces;
            nextFrontier.length = startNext;
            for (const id of addedSeen) seenIds.delete(id);
          };

          const processRow = async (
            place: Place,
            ownMap: Map<string, string>,
          ): Promise<boolean> => {
            if (excluded.has(place.id)) return true;
            if (isMulti && seenIds.has(place.id)) {
              if (probeChildren && emittedTopIds.has(place.id)) hasChildren.add(place.parent_id!);
              return true;
            }
            if (isMulti) {
              seenIds.add(place.id);
              addedSeen.push(place.id);
            }
            const grants = ownMap.get(place.id) ?? governs.get(place.parent_id!) ?? null;
            const ok = await passes(grants, place);
            if (ok === null) {
              if (places.length < limit && visibleVisited < maxVisited) rollbackParent();
              truncated = true;
              stopped = true;
              budgetHit = true;
              return false;
            }
            if (!ok) {
              hiddenVisited++;
              if (hiddenVisited >= maxHidden) {
                if (places.length < limit && visibleVisited < maxVisited) rollbackParent();
                truncated = true;
                stopped = true;
                return false;
              }
              return true;
            }
            if (probeChildren && (isMulti || place.parent_id !== singleTopId)) hasChildren.add(place.parent_id!);
            if (places.length >= limit) {
              truncated = true;
              stopped = true;
              return false;
            }
            if (visibleVisited >= maxVisited) {
              truncated = true;
              stopped = true;
              return false;
            }
            visibleVisited++;
            places.push(place);
            governs.set(place.id, grants);
            nextFrontier.push(place);
            return true;
          };

          let cursorKey = "";
          let cursorName = "";
          for (const rawPlace of group) {
            cursorKey = rawPlace.sort_key;
            cursorName = rawPlace.name;
            const { sort_key: _, ...place } = rawPlace;
            if (!(await processRow(place, own))) break;
          }

          // If the level fetch ended mid-parent before hitting a bound, continue that parent in batches.
          if (!stopped && hitRowCap && parent.id === overflowParentId) {
            for (;;) {
              const moreRaw = await pg<(Place & { sort_key: string })[]>`
                SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.sort_key
                FROM atom a
                WHERE (coalesce(a.parent_id, '') COLLATE "C") = (${parent.id} COLLATE "C")
                  AND (a.sort_key COLLATE "C", a.name COLLATE "C") > (${cursorKey}::text COLLATE "C", ${cursorName}::text COLLATE "C")
                ORDER BY a.sort_key COLLATE "C" ASC, a.name COLLATE "C" ASC
                LIMIT ${BREADTH_BATCH}
              `;
              if (moreRaw.length === 0) break;
              const moreOwn = await this.#listsForMapPg(pg, who.lists, moreRaw.map(r => r.id));
              for (const rawPlace of moreRaw) {
                cursorKey = rawPlace.sort_key;
                cursorName = rawPlace.name;
                const { sort_key: _, ...place } = rawPlace;
                if (!(await processRow(normalizePlace(place), moreOwn))) break;
              }
              if (stopped || moreRaw.length < BREADTH_BATCH) break;
            }
          }

          if (stopped) break;
          fullyExpanded.add(parent.id);
          // If this parent exhausted the level fetch, remaining frontier parents must fetch directly.
          if (hitRowCap && parent.id === overflowParentId) {
            const pIdx = frontier.indexOf(parent);
            for (let j = pIdx + 1; j < frontier.length && !stopped; j++) {
              const restParent = frontier[j]!;
              const rStartPlaces = places.length;
              const rStartNext = nextFrontier.length;
              const rAddedSeen: Id[] = [];
              const rollbackRest = (): void => {
                places.length = rStartPlaces;
                nextFrontier.length = rStartNext;
                for (const id of rAddedSeen) seenIds.delete(id);
              };
              let rKey = "";
              let rName = "";
              for (;;) {
                const rBatch = await pg<(Place & { sort_key: string })[]>`
                  SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.sort_key
                  FROM atom a
                  WHERE (coalesce(a.parent_id, '') COLLATE "C") = (${restParent.id} COLLATE "C")
                    AND (a.sort_key COLLATE "C", a.name COLLATE "C") > (${rKey}::text COLLATE "C", ${rName}::text COLLATE "C")
                  ORDER BY a.sort_key COLLATE "C" ASC, a.name COLLATE "C" ASC
                  LIMIT ${BREADTH_BATCH}
                `;
                if (rBatch.length === 0) break;
                const rOwn = await this.#listsForMapPg(pg, who.lists, rBatch.map(r => r.id));
                for (const rawPlace of rBatch) {
                  rKey = rawPlace.sort_key;
                  rName = rawPlace.name;
                  const { sort_key: _, ...rawRest } = rawPlace;
                  const place = normalizePlace(rawRest);
                  if (excluded.has(place.id)) continue;
                  if (isMulti && seenIds.has(place.id)) {
                    if (probeChildren && emittedTopIds.has(place.id)) hasChildren.add(place.parent_id!);
                    continue;
                  }
                  if (isMulti) {
                    seenIds.add(place.id);
                    rAddedSeen.push(place.id);
                  }
                  const grants = rOwn.get(place.id) ?? governs.get(place.parent_id!) ?? null;
                  const ok = await passes(grants, place);
                  if (ok === null) {
                    if (places.length < limit && visibleVisited < maxVisited) rollbackRest();
                    truncated = true;
                    stopped = true;
                    budgetHit = true;
                    break;
                  }
                  if (!ok) {
                    hiddenVisited++;
                    if (hiddenVisited >= maxHidden) {
                      if (places.length < limit && visibleVisited < maxVisited) rollbackRest();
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
                if (stopped || rBatch.length < BREADTH_BATCH) break;
              }
              if (!stopped) fullyExpanded.add(restParent.id);
            }
            break;
          }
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
            const unprobedIds = unprobed.map(p => p.id);
            const firstRaw = await pg<Place[]>`
              SELECT c.id, c.parent_id, c.path, c.name, c.type, c.system
              FROM (
                SELECT pid COLLATE "C" AS pid, ord
                FROM unnest(${pg.array(unprobedIds, "TEXT")}::text[]) WITH ORDINALITY AS u(pid, ord)
                ORDER BY ord ASC
                OFFSET 0
              ) p
              JOIN LATERAL (
                SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system
                FROM atom a
                WHERE coalesce(a.parent_id, '') = p.pid
                ORDER BY a.name ASC
                LIMIT 1
              ) c ON true
              ORDER BY p.ord ASC
              LIMIT ${maxFetch}
            `;
            const firstChildren = firstRaw.map(normalizePlace);
            const ownFirst = await this.#listsForMapPg(pg, who.lists, firstChildren.map(p => p.id));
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
              const ok = await passes(grants, child);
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
                const batchRaw = await pg<Place[]>`
                  SELECT id, parent_id, path, name, type, system
                  FROM atom
                  WHERE coalesce(parent_id, '') = ${item.parent.id} AND name > ${after}
                  ORDER BY name ASC
                  LIMIT ${step}
                `;
                const batch = batchRaw.map(normalizePlace);
                if (batch.length === 0) break;
                const ownBatch = await this.#listsForMapPg(pg, who.lists, batch.map(p => p.id));
                for (const child of batch) {
                  after = child.name;
                  if (excluded.has(child.id)) continue;
                  const grants = ownBatch.get(child.id) ?? governs.get(item.parent.id) ?? null;
                  const ok = await passes(grants, child);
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
    const excludedPaths: string[] = [];
    if (excluded.size > 0) {
      const exRows = await pg<{ path: string }[]>`
        SELECT path FROM atom WHERE id = ANY(${pg.array([...excluded], "TEXT")})
      `;
      for (const r of exRows) excludedPaths.push(r.path);
    }
    const scannedTopPaths: string[] = [];
    let visibleVisited = 0;
    let hiddenVisited = 0;
    let truncated = false;

    const topListMap = isMulti
      ? await this.#listsForMapPg(pg, who.lists, [...new Set(tops.flatMap(t => t.path.split(SEPARATOR)))])
      : null;
    const topGoverning = (path: string): Id | null => {
      const segs = path.split(SEPARATOR);
      for (let k = segs.length - 1; k >= 0; k--) {
        const lid = topListMap!.get(segs[k]!);
        if (lid !== undefined) return lid;
      }
      return null;
    };

    for (const top of tops) {
      let topGrants: Id | null;
      if (isMulti) {
        if (seenIds.has(top.id)) continue;
        seenIds.add(top.id);
        topGrants = topGoverning(top.path);
        const topOk = await passes(topGrants, top);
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
        topGrants = await this.#governingPg(pg, who, top.path);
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
        const lookedRaw = fromInclusive
          ? await pg<Place[]>`
              SELECT id, parent_id, path, name, type, system
              FROM atom
              WHERE path >= ${from} AND path < ${until}
              ORDER BY path ASC
              LIMIT ${asked}
            `
          : await pg<Place[]>`
              SELECT id, parent_id, path, name, type, system
              FROM atom
              WHERE path > ${from} AND path < ${until}
              ORDER BY path ASC
              LIMIT ${asked}
            `;
        const looked = lookedRaw.map(normalizePlace);

        if (looked.length === 0) {
          if (nextShut !== undefined) {
            from = below(nextShut).upper;
            fromInclusive = true;
            continue;
          }
          break;
        }

        const own = await this.#listsForMapPg(pg, who.lists, looked.map(p => p.id));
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
          const ok = await passes(grants, place);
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

  // ---- Change recording, counters, paging, indexing, and permission helpers ----

  async #changedPg(
    pg: TransactionSQL,
    ws: PgWriteState,
    kind: Change["kind"],
    row: Row,
    by: Maker | null,
    more: { from?: { parent_id: string | null; path: string }; was?: { name: string; type: string }; atoms?: number } = {},
  ): Promise<void> {
    if (this.#onCommit.size > 0) {
      ws.committedPaths.push(row.path);
      if (more.from !== undefined) ws.committedPaths.push(more.from.path);
    }
    if (ws.changeLast === null) {
      const [lastRow] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'change_last'`;
      const stored = lastRow ? Number(lastRow.value) : 0;
      const [maxRow] = await pg<{ n: string | null }[]>`SELECT max(number) AS n FROM change`;
      const liveMax = maxRow?.n !== null && maxRow?.n !== undefined ? Number(maxRow.n) : 0;
      ws.changeLast = Math.max(stored, liveMax);
    }
    ws.changeLast++;
    ws.changeDirty = true;
    const num = ws.changeLast;
    await pg`
      INSERT INTO change (
        number, kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms, for_user, allowed_by
      ) VALUES (
        ${num}, ${kind}, ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${row.type}, ${row.revision},
        ${row.updated_at}, ${by?.by ?? null}, ${more.from?.parent_id ?? null}, ${more.from?.path ?? null},
        ${more.was?.name ?? null}, ${more.was?.type ?? null}, ${more.atoms ?? null}, ${by?.for ?? null}, ${by?.allowed_by ?? null}
      )
    `;
  }

  async #flushCountersPg(pg: TransactionSQL, ws: PgWriteState): Promise<void> {
    if (ws.changeDirty && ws.changeLast !== null) {
      await pg`
        INSERT INTO store (name, value) VALUES ('change_last', ${String(ws.changeLast)})
        ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
      `;
      if (ws.changeLast > this.#remembers) {
        await pg`DELETE FROM change WHERE number <= ${ws.changeLast - this.#remembers}`;
      }
      ws.changeDirty = false;
    }
    if (ws.textSeqDirty && ws.textSeq !== null) {
      await pg`
        INSERT INTO store (name, value) VALUES ('text_seq', ${String(ws.textSeq)})
        ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
      `;
      ws.textSeqDirty = false;
    }
  }

  async #nextTextSeqPg(pg: TransactionSQL, ws: PgWriteState): Promise<number> {
    if (ws.textSeq === null) {
      const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'text_seq'`;
      const stored = row ? Number(row.value) : 0;
      const [maxRow] = await pg<{ n: string | null }[]>`SELECT max(seq) AS n FROM atom_text`;
      const liveMax = maxRow?.n !== null && maxRow?.n !== undefined ? Number(maxRow.n) : 0;
      ws.textSeq = Math.max(stored, liveMax);
    }
    ws.textSeq++;
    ws.textSeqDirty = true;
    return ws.textSeq;
  }

  #page(rows: Row[], limit: number, mark: (row: Row) => string): Page {
    const keptRows: Row[] = [];
    let bytes = 0;
    let more = false;
    for (const row of rows) {
      const size = sizeOf(row);
      if (keptRows.length === limit || (keptRows.length > 0 && bytes + size > PAGE_BYTES)) {
        more = true;
        break;
      }
      keptRows.push(row);
      bytes += size;
    }
    return { atoms: keptRows.map(toAtom), next: more ? mark(keptRows[keptRows.length - 1]!) : null };
  }

  async #shownPg(pg: TransactionSQL, seen: Seen[], list: string, after: string | null, also: boolean): Promise<PageAs> {
    const atoms: Atom[] = [];
    let bytes = 0;
    const page = (next: string | null): PageAs =>
      also ? { atoms, next, held: seen.slice(0, atoms.length).map(one => one.held === true) } : { atoms, next };
    for (let at = 0; at < seen.length; at += WHOLE_AT_A_TIME) {
      const some = seen.slice(at, at + WHOLE_AT_A_TIME);
      const rows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(some.map(one => one.place.id), "TEXT")})`;
      const wholeMap = new Map(rows.map(row => [row.id, normalizeRow(row)]));
      for (const one of some) {
        const row = wholeMap.get(one.place.id)!;
        const size = sizeOf(row);
        if (atoms.length > 0 && bytes + size > PAGE_BYTES) return page(this.#marks.seal(list, seen[atoms.length - 1]!.mark));
        atoms.push(toAtom(row));
        bytes += size;
      }
    }
    return page(after === null ? null : this.#marks.seal(list, after));
  }

  /** #297: hydrates light atom rows via `LIGHT_ATOM_SQL_PG` (zero `doc` or `config` read). */
  async #shownLightPg(pg: TransactionSQL, seen: Seen[], list: string, after: string | null, also: boolean): Promise<LightPageAs> {
    const atoms: LightAtom[] = [];
    for (let at = 0; at < seen.length; at += WHOLE_AT_A_TIME) {
      const some = seen.slice(at, at + WHOLE_AT_A_TIME);
      const ids = some.map(one => one.place.id);
      const rows = (await pg.unsafe(LIGHT_ATOM_SQL_PG, [ids])) as Array<{
        id: string;
        parent_id: string | null;
        path: string;
        name: string;
        type: string;
        system: number | string;
        urn: string | null;
        updated_at: string;
        updated_by: string | null;
        updated_via: string | null;
      }>;
      const wholeMap = new Map(rows.map(row => [row.id, row]));
      for (const one of some) {
        const row = wholeMap.get(one.place.id)!;
        const light: LightAtom = {
          id: row.id,
          parent_id: row.parent_id,
          path: row.path.split(SEPARATOR),
          name: row.name,
          type: row.type,
          system: Number(row.system) === 1,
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

  #wordsHost(): PgWordsHost {
    return {
      getUnindexed: () => this.#unindexed,
      setUnindexed: folders => (this.#unindexed = folders),
      getListRead: () => this.#listRead,
      setListRead: next => (this.#listRead = next),
      placeByUrnRow: (pg, urn) => this.#placeByUrnRowPg(pg, urn),
      nextTextSeq: (pg, ws) => this.#nextTextSeqPg(pg, ws as PgWriteState),
    };
  }

  #listedPg(pg: TransactionSQL, ws?: PgWriteState): Promise<readonly string[]> {
    return listedPg(this.#wordsHost(), pg, ws);
  }

  #indexedPg(pg: TransactionSQL, path: string, urn: string | null, ws?: PgWriteState): Promise<boolean> {
    return indexedPg(this.#wordsHost(), pg, path, urn, ws);
  }

  #indexNamePg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    return indexNamePg(pg, ws, id, name);
  }

  #indexPg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    return indexPg(pg, ws, id, name);
  }

  #unindexNamePg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    return unindexNamePg(pg, ws, id, name);
  }

  #unindexBelowPg(pg: TransactionSQL, ws: PgWriteState, path: string, lower: string, upper: string): Promise<void> {
    return unindexBelowPg(pg, ws, path, lower, upper);
  }

  #unindexRowsPg(pg: TransactionSQL, ws: PgWriteState, atoms: readonly { id: string; name: string }[]): Promise<void> {
    return unindexRowsPg(pg, ws, atoms);
  }

  #writeTextsPg(pg: TransactionSQL, ws: PgWriteState, clear = true): Promise<void> {
    return writeTextsPg(this.#wordsHost(), pg, ws, clear);
  }

  #putAtomTextPg(pg: TransactionSQL, ws: PgWriteState, id: Id, strippedBody: string): Promise<void> {
    return putAtomTextPg(this.#wordsHost(), pg, ws, id, strippedBody);
  }

  #writeBodyTextsPg(pg: TransactionSQL, ws: PgWriteState, clear = true): Promise<void> {
    return writeBodyTextsPg(this.#wordsHost(), pg, ws, clear);
  }

  #touchesTypesPg(pg: TransactionSQL, parent_id: Id | null, type: string, urn: string | null): Promise<boolean> {
    return touchesTypesPg(this.#wordsHost(), pg, parent_id, type, urn);
  }

  #searchPathsOfPg(pg: TransactionSQL, typeName: string): Promise<SearchPath[]> {
    return searchPathsOfPg(pg, typeName);
  }

  #allTypeSearchPathsPg(pg: TransactionSQL): Promise<Map<string, SearchPath[]>> {
    return allTypeSearchPathsPg(this.#wordsHost(), pg);
  }

  #pendingSweepTypesPg(pg: TransactionSQL): Promise<{ type: string; paths: SearchPath[]; fingerprint: string }[]> {
    return pendingSweepTypesPg(this.#wordsHost(), pg);
  }

  /**
   * ST19, H14 (#309): single writer for `atom.name` and `atom.sort_key` across create, update,
   * Bin restore/undo, copy, snapshot import, and seed loading on PostgreSQL. Checks
   * `store['sorting']` once per write transaction and deletes it in the same transaction when
   * written by a different `SORTING`.
   */
  async #writeAtomPg(
    pg: TransactionSQL,
    ws: PgWriteState,
    op:
      | { kind: "insertMany"; rows: readonly (Row | ExportRow)[] }
      | {
          kind: "insertWithChange";
          row: Row;
          changeNum: number;
          maker: Maker | null;
          indexData?: {
            kWords: number[];
            kKeys: string[];
            dels: string[];
            folded: string;
            plain: string;
            nameTrgm: string[];
            plainTrgm: string[];
          };
        }
      | { kind: "update"; row: Row },
  ): Promise<void> {
    if (op.kind === "insertMany") {
      if (!ws.sortingChecked) {
        await pg`DELETE FROM store WHERE name = 'sorting' AND value <> ${SORTING}`;
      }
      const rows = op.rows;
      await pg`
        INSERT INTO atom (
          id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision,
          created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via
        )
        SELECT * FROM UNNEST(
          ${pg.array(rows.map(r => r.id), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.parent_id), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.path), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.name), "TEXT")}::text[],
          ${pg.array(rows.map(r => sortKey(r.name)), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.type), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.system), "INT2")}::smallint[],
          ${pg.array(rows.map(r => r.doc), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.config), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.urn), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.revision), "INT4")}::integer[],
          ${pg.array(rows.map(r => r.created_at), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.updated_at), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.created_by), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.updated_by), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.created_via ?? null), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.updated_via ?? null), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.text_by ?? null), "TEXT")}::text[],
          ${pg.array(rows.map(r => r.text_via ?? null), "TEXT")}::text[]
        )
      `;
      ws.sortingChecked = true;
      return;
    }
    if (op.kind === "update") {
      if (!ws.sortingChecked) {
        await pg`DELETE FROM store WHERE name = 'sorting' AND value <> ${SORTING}`;
      }
      const r = op.row;
      await pg`
        UPDATE atom
        SET name = ${r.name}, sort_key = ${sortKey(r.name)}, type = ${r.type}, system = ${r.system},
            doc = ${r.doc}, config = ${r.config}, urn = ${r.urn},
            revision = ${r.revision}, updated_at = ${r.updated_at}, updated_by = ${r.updated_by}, updated_via = ${r.updated_via ?? null}, text_by = ${r.text_by ?? null}, text_via = ${r.text_via ?? null}
        WHERE id = ${r.id}
      `;
      ws.sortingChecked = true;
      return;
    }
    const { row, changeNum, maker, indexData } = op;
    const key = sortKey(row.name);
    const checkSorting = !ws.sortingChecked;
    if (indexData !== undefined) {
      await pg`
        WITH
          del_sorting AS (
            DELETE FROM store WHERE name = 'sorting' AND value <> ${SORTING} AND ${checkSorting}
          ),
          ins_atom AS (
            INSERT INTO atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
            VALUES (
              ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${key}, ${row.type}, ${row.system},
              ${row.doc}, ${row.config}, ${row.urn}, ${row.revision},
              ${row.created_at}, ${row.updated_at}, ${row.created_by}, ${row.updated_by}, ${row.created_via ?? null}, ${row.updated_via ?? null}, ${row.text_by ?? null}, ${row.text_via ?? null}
            )
          ),
          ins_key AS (
            INSERT INTO name_key (word, key, id)
            SELECT w, k, ${row.id}
            FROM UNNEST(${pg.array(indexData.kWords, "INT2")}::smallint[], ${pg.array(indexData.kKeys, "TEXT")}::text[]) AS t(w, k)
            ON CONFLICT DO NOTHING
          ),
          ins_del AS (
            INSERT INTO name_del (del, id)
            SELECT d, ${row.id}
            FROM UNNEST(${pg.array(indexData.dels, "TEXT")}::text[]) AS t(d)
            ON CONFLICT DO NOTHING
          ),
          ins_ntext AS (
            INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
            VALUES (${row.id}, ${indexData.folded}, ${indexData.plain}, ${pg.array(indexData.nameTrgm, "TEXT")}, ${pg.array(indexData.plainTrgm, "TEXT")})
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              plain = EXCLUDED.plain,
              name_trgm = EXCLUDED.name_trgm,
              plain_trgm = EXCLUDED.plain_trgm
          )
        INSERT INTO change (
          number, kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms, for_user, allowed_by
        ) VALUES (
          ${changeNum}, 'created', ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${row.type}, ${row.revision},
          ${row.updated_at}, ${maker?.by ?? null}, ${null}, ${null}, ${null}, ${null}, ${null}, ${maker?.for ?? null}, ${maker?.allowed_by ?? null}
        )
      `;
    } else {
      await pg`
        WITH
          del_sorting AS (
            DELETE FROM store WHERE name = 'sorting' AND value <> ${SORTING} AND ${checkSorting}
          ),
          ins_atom AS (
            INSERT INTO atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
            VALUES (
              ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${key}, ${row.type}, ${row.system},
              ${row.doc}, ${row.config}, ${row.urn}, ${row.revision},
              ${row.created_at}, ${row.updated_at}, ${row.created_by}, ${row.updated_by}, ${row.created_via ?? null}, ${row.updated_via ?? null}, ${row.text_by ?? null}, ${row.text_via ?? null}
            )
          )
        INSERT INTO change (
          number, kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms, for_user, allowed_by
        ) VALUES (
          ${changeNum}, 'created', ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${row.type}, ${row.revision},
          ${row.updated_at}, ${maker?.by ?? null}, ${null}, ${null}, ${null}, ${null}, ${null}, ${maker?.for ?? null}, ${maker?.allowed_by ?? null}
        )
      `;
    }
    ws.sortingChecked = true;
  }

  /**
   * ST19 (#309): ensures every `atom.sort_key` matches the current Bun/Unicode `SORTING`
   * fingerprint before anything is answered, serialized under `UPGRADE_LOCK_KEY` -> `STORE_WRITE_LOCK`.
   */
  async #settleSortingPg(): Promise<void> {
    const readMark = async (conn: SQL | TransactionSQL): Promise<string | null> => {
      const [row] = await conn<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
      return row?.value ?? null;
    };
    let before: string | null;
    try {
      before = await readMark(this.#sql);
    } catch (error) {
      throw nameOf(error, "postgres");
    }
    if (before === SORTING) return;
    await this.transaction(async () => {
      const ctx = this.#als.getStore()!;
      if ((await readMark(ctx.pg)) === SORTING) return;
      await backfillSortKeysPg(ctx.pg);
      const [niRow] = await ctx.pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
      if (niRow) {
        const parsed = JSON.parse(niRow.value) as NameIndex | string[];
        const folders = Array.isArray(parsed) ? parsed : (parsed.folders ?? []);
        await ctx.pg`
          INSERT INTO store (name, value) VALUES ('name_index', ${JSON.stringify({ folders, fold: "" })})
          ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
        `;
      }
    });
  }

  #settleNames(said: readonly string[] | undefined): Promise<void> {
    return settleNamesPg(
      this.#wordsHost(),
      this.#sql,
      async work => {
        await this.transaction(async () => {
          const ctx = this.#als.getStore()!;
          await work(ctx.pg, ctx.writeState!);
        });
      },
      said,
    );
  }

  #rebuildSearchIndexesPg(pg: TransactionSQL, ws: PgWriteState, folders: readonly string[]): Promise<void> {
    return rebuildSearchIndexesPg(this.#wordsHost(), pg, ws, folders);
  }

  async #askerPg(pg: TransactionSQL, name: string): Promise<(place: Place) => Promise<Id | null>> {
    const wanted = text(name, "permission");
    const askedId = await this.#permissionPg(pg, wanted);
    const counterpart = wanted.startsWith("atom.") ? `system.${wanted.slice("atom.".length)}` : null;
    let systemId: Id | null | undefined;
    return async place => {
      if (place.system !== 1 || counterpart === null) return askedId;
      if (systemId === undefined) {
        const folder = await this.#placeByUrnRowPg(pg, "permissions");
        const found = folder ? await this.#childPlaceRowPg(pg, folder.id, counterpart) : null;
        systemId = found && found.type === "atom.permission" ? found.id : null;
      }
      return systemId;
    };
  }

  async #askingAsPg(pg: TransactionSQL, user: Id, permission: string, also: string | undefined) {
    const ask = await this.#askerPg(pg, permission);
    const askAlso = also === undefined ? null : await this.#askerPg(pg, text(also, "also"));
    const verdicts = new Map<string, boolean>();
    const budget: Asking = { left: ASK_AT_MOST };
    const permitted = async (who: Who, grants: Id, permission_id: Id | null): Promise<boolean | null> => {
      if (permission_id === null) return false;
      const key = `${grants} ${permission_id}`;
      const known = verdicts.get(key);
      if (known !== undefined) return known;
      const verdict = await this.#holdsPg(pg, who, grants, user, permission_id, budget);
      if (verdict !== null) verdicts.set(key, verdict);
      return verdict;
    };
    return {
      names: also === undefined ? [permission] : [permission, also],
      also: askAlso !== null,
      empty: (): PageAs => (askAlso !== null ? { atoms: [], next: null, held: [] } : { atoms: [], next: null }),
      verdict: async (who: Who, grants: Id | null, place: Place): Promise<{ holds: boolean; held?: boolean } | null> => {
        if (grants === null) return { holds: false };
        const holds = await permitted(who, grants, await ask(place));
        if (holds === null) return null;
        if (!holds || askAlso === null) return { holds };
        const held = await permitted(who, grants, await askAlso(place));
        return held === null ? null : { holds, held };
      },
    };
  }

  async #keptPg(pg: TransactionSQL): Promise<(Place & { urn: string })[]> {
    const system = await this.#placeByUrnRowPg(pg, SYSTEM);
    if (!system || system.parent_id !== null) return [];
    const folders: (Place & { urn: string })[] = [];
    for (const urn of KEPT) {
      const folder = await this.#placeByUrnRowPg(pg, urn);
      if (folder && folder.parent_id === system.id) folders.push({ ...folder, urn });
    }
    return folders.length === 0 ? [] : [{ ...system, urn: SYSTEM }, ...folders];
  }

  async #placedPg(pg: TransactionSQL, parent: Place | null, type: string): Promise<void> {
    if (type === GRANT_LIST) {
      const lists = await this.#placeByUrnRowPg(pg, "rbac");
      if (lists === null || parent === null || parent.id !== lists.id) throw fixed("a grant list is made under the folder of the lists");
    } else if (FIXED.has(type) && (parent === null || parent.type !== GRANT_LIST)) {
      throw fixed("a grant is made in a grant list");
    }
  }

  async #roomPg(pg: TransactionSQL, parent: Place | null, type: string): Promise<void> {
    if (type !== GRANT_TO_GROUP || parent === null || parent.type !== GRANT_LIST) return;
    const [row] = await pg`
      SELECT 1 FROM atom
      WHERE coalesce(parent_id, '') = ${parent.id} AND type = ${GRANT_TO_GROUP}
      LIMIT 1 OFFSET ${GROUP_GRANTS_LIMIT - 1}
    `;
    if (row) throw tooMany();
  }

  async #permissionPg(pg: TransactionSQL, name: string): Promise<Id> {
    const wanted = text(name, "permission");
    const folder = await this.#placeByUrnRowPg(pg, "permissions");
    const permission = folder ? await this.#childPlaceRowPg(pg, folder.id, wanted) : null;
    if (!permission || permission.type !== "atom.permission") throw new AtomError("permission.unknown", name);
    return permission.id;
  }

  async #whoPg(pg: TransactionSQL): Promise<Who | null> {
    const lists = await this.#placeByUrnRowPg(pg, "rbac");
    if (!lists) return null;
    return {
      lists: lists.id,
      roles: (await this.#placeByUrnRowPg(pg, "roles"))?.id ?? null,
      groups: (await this.#placeByUrnRowPg(pg, "groups"))?.id ?? null,
    };
  }

  async #listsForMapPg(pg: TransactionSQL, listsParent: Id, names: readonly string[]): Promise<Map<string, Id>> {
    const out = new Map<string, Id>();
    if (names.length === 0) return out;
    const rows = await pg<{ id: string; name: string }[]>`
      SELECT a.id, a.name
      FROM unnest(${pg.array([...names], "TEXT")}::text[]) AS n(name)
      JOIN LATERAL (
        SELECT id, name FROM atom
        WHERE coalesce(parent_id, '') = ${listsParent}
          AND type = 'atom.rbac' AND name = n.name COLLATE "C"
        LIMIT 1
      ) a ON true
    `;
    for (const r of rows) out.set(r.name, r.id);
    return out;
  }

  async #governingPg(pg: TransactionSQL, who: Who, path: string): Promise<Id | null> {
    const ids = path.split(SEPARATOR);
    const rows = await pg<{ id: string; name: string }[]>`
      SELECT id, name FROM atom
      WHERE coalesce(parent_id, '') = ${who.lists} AND type = 'atom.rbac' AND name = ANY(${pg.array(ids, "TEXT")})
    `;
    let nearest: Id | null = null;
    let depth = -1;
    for (const list of rows) {
      const at = ids.lastIndexOf(list.name);
      if (at > depth) {
        depth = at;
        nearest = list.id;
      }
    }
    return nearest;
  }

  async #holdsPg(pg: TransactionSQL, who: Who, list: Id, user_id: Id, permission_id: Id, asking?: Asking): Promise<boolean | null> {
    const [direct] = await pg<{ doc: string }[]>`
      SELECT doc FROM atom WHERE coalesce(parent_id, '') = ${list} AND type = ${GRANT_TO_USER} AND name = ${user_id}
    `;
    if (direct && (await this.#roleHoldsPg(pg, who, roleOf(direct.doc), permission_id))) return true;

    const groups = await pg<{ name: string }[]>`
      SELECT name FROM atom
      WHERE coalesce(parent_id, '') = ${list} AND type = ${GRANT_TO_GROUP}
      ORDER BY name ASC
      LIMIT ${GROUP_GRANTS_LIMIT}
    `;
    if (asking && groups.length > asking.left) return null;
    for (const { name } of groups) {
      if (asking) asking.left--;
      if (!(await this.#isMemberPg(pg, who, name, user_id))) continue;
      const [grant] = await pg<{ doc: string }[]>`
        SELECT doc FROM atom WHERE coalesce(parent_id, '') = ${list} AND type = ${GRANT_TO_GROUP} AND name = ${name}
      `;
      if (grant && (await this.#roleHoldsPg(pg, who, roleOf(grant.doc), permission_id))) return true;
    }
    return false;
  }

  async #roleHoldsPg(pg: TransactionSQL, who: Who, role_id: string | null, permission_id: Id): Promise<boolean> {
    if (role_id === null || who.roles === null) return false;
    const role = await this.#placeRowPg(pg, role_id);
    if (!role || role.type !== "atom.role" || role.parent_id !== who.roles) return false;
    const [row] = await pg`
      SELECT 1 FROM atom WHERE coalesce(parent_id, '') = ${role_id} AND name = ${permission_id} AND type = 'atom.role.permission'
    `;
    return Boolean(row);
  }

  async #isMemberPg(pg: TransactionSQL, who: Who, group_id: Id, user_id: Id): Promise<boolean> {
    if (who.groups === null) return false;
    const group = await this.#placeRowPg(pg, group_id);
    if (!group || group.type !== "atom.group" || group.parent_id !== who.groups) return false;
    const [members] = await pg<{ id: string; type: string }[]>`
      SELECT id, type FROM atom WHERE coalesce(parent_id, '') = ${group_id} AND name = ${MEMBERS}
    `;
    if (!members || members.type !== "atom.group.member.folder") return false;
    const [row] = await pg`
      SELECT 1 FROM atom WHERE coalesce(parent_id, '') = ${members.id} AND name = ${user_id} AND type = 'atom.group.member'
    `;
    return Boolean(row);
  }

  // ---- CL9 (`ephemeral`) and CL10 (`process_state`) operational backends ----

  #makeEphemeralBackend(): EphemeralBackend {
    return {
      put: async (kind, keyDigest, payload, expiresAt, cap, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          await this.#sql.begin(async pg => {
            await pg`
              INSERT INTO ephemeral (kind, key_digest, payload, expires_at)
              VALUES (${kind}, ${keyDigest}, ${Buffer.from(payload)}, ${expiresAt})
              ON CONFLICT (kind, key_digest) DO UPDATE
                SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at
            `;
            // Bounded cap: prune expired rows of this kind first, then oldest if `cap > 0` and still above `cap`.
            await pg`DELETE FROM ephemeral WHERE kind = ${kind} AND expires_at <= ${nowMs}`;
            if (cap > 0) {
              await pg`
                DELETE FROM ephemeral
                WHERE kind = ${kind}
                  AND key_digest IN (
                    SELECT key_digest FROM ephemeral
                    WHERE kind = ${kind}
                    ORDER BY expires_at DESC, key_digest DESC
                    OFFSET ${cap}
                  )
              `;
            }
          });
        } catch (error) {
          throw nameOf(error);
        }
      },

      putIfAbsent: async (kind, keyDigest, payload, expiresAt, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          return await this.#sql.begin(async pg => {
            await pg`DELETE FROM ephemeral WHERE kind = ${kind} AND key_digest = ${keyDigest} AND expires_at <= ${nowMs}`;
            for (let attempt = 0; attempt < 4; attempt++) {
              const inserted = await pg<{ payload: Uint8Array; expires_at: string | number }[]>`
                INSERT INTO ephemeral (kind, key_digest, payload, expires_at)
                VALUES (${kind}, ${keyDigest}, ${Buffer.from(payload)}, ${expiresAt})
                ON CONFLICT (kind, key_digest) DO NOTHING
                RETURNING payload, expires_at
              `;
              if (inserted.length > 0) {
                const r = inserted[0]!;
                return { inserted: true, row: { payload: Buffer.from(r.payload), expiresAt: Number(r.expires_at) } };
              }
              const [existing] = await pg<{ payload: Uint8Array; expires_at: string | number }[]>`
                SELECT payload, expires_at FROM ephemeral WHERE kind = ${kind} AND key_digest = ${keyDigest}
              `;
              if (existing) {
                return { inserted: false, row: { payload: Buffer.from(existing.payload), expiresAt: Number(existing.expires_at) } };
              }
            }
            throw new AtomError("store.busy", "ephemeral putIfAbsent contended");
          });
        } catch (error) {
          throw nameOf(error);
        }
      },

      consume: async (kind, keyDigest, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          const active = this.#als.getStore();
          const conn = active !== undefined && active.owner === this && active.inWrite && this.#isCtxActive(active) ? active.pg : this.#sql;
          const rows = await conn<{ payload: Uint8Array; expires_at: string | number }[]>`
            DELETE FROM ephemeral
            WHERE kind = ${kind} AND key_digest = ${keyDigest} AND expires_at > ${nowMs}
            RETURNING payload, expires_at
          `;
          if (rows.length === 0) return null;
          const r = rows[0]!;
          return { payload: Buffer.from(r.payload), expiresAt: Number(r.expires_at) };
        } catch (error) {
          throw nameOf(error);
        }
      },

      get: async (kind, keyDigest, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          const [row] = await this.#sql<{ payload: Uint8Array; expires_at: string | number }[]>`
            SELECT payload, expires_at FROM ephemeral
            WHERE kind = ${kind} AND key_digest = ${keyDigest} AND expires_at > ${nowMs}
          `;
          if (!row) return null;
          return { payload: Buffer.from(row.payload), expiresAt: Number(row.expires_at) };
        } catch (error) {
          throw nameOf(error);
        }
      },

      update: async (kind, keyDigest, payload, expiresAt, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          const rows = await this.#sql<{ key_digest: string }[]>`
            UPDATE ephemeral
            SET payload = ${Buffer.from(payload)}, expires_at = ${expiresAt}
            WHERE kind = ${kind} AND key_digest = ${keyDigest} AND expires_at > ${nowMs}
            RETURNING key_digest
          `;
          return rows.length > 0;
        } catch (error) {
          throw nameOf(error);
        }
      },

      mutate: async (kind, keyDigest, nowMs, work) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          return await this.#sql.begin(async pg => {
            const [row] = await pg<{ payload: Uint8Array; expires_at: string | number }[]>`
              SELECT payload, expires_at FROM ephemeral
              WHERE kind = ${kind} AND key_digest = ${keyDigest}
              FOR UPDATE
            `;
            let current: EphemeralRow | null = null;
            if (row) {
              const exp = Number(row.expires_at);
              if (exp > nowMs) {
                current = { payload: Buffer.from(row.payload), expiresAt: exp };
              } else {
                await pg`DELETE FROM ephemeral WHERE kind = ${kind} AND key_digest = ${keyDigest}`;
              }
            }
            const decision = work(current);
            if (decision.action === "delete") {
              await pg`DELETE FROM ephemeral WHERE kind = ${kind} AND key_digest = ${keyDigest}`;
            } else if (decision.action === "set") {
              await pg`
                INSERT INTO ephemeral (kind, key_digest, payload, expires_at)
                VALUES (${kind}, ${keyDigest}, ${Buffer.from(decision.payload)}, ${decision.expiresAt})
                ON CONFLICT (kind, key_digest) DO UPDATE
                  SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at
              `;
            }
            return decision.result;
          });
        } catch (error) {
          throw nameOf(error);
        }
      },

      delete: async (kind, keyDigest) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          await this.#sql`DELETE FROM ephemeral WHERE kind = ${kind} AND key_digest = ${keyDigest}`;
        } catch (error) {
          throw nameOf(error);
        }
      },

      deleteAll: async () => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          // If called inside an active write transaction (e.g. A45 key replacement), run on that transaction so it commits atomically!
          const ctx = this.#als.getStore();
          if (ctx !== undefined && ctx.owner === this && this.#isCtxActive(ctx) && ctx.inWrite) {
            await ctx.pg`DELETE FROM ephemeral`;
          } else {
            await this.#sql`DELETE FROM ephemeral`;
          }
        } catch (error) {
          throw nameOf(error);
        }
      },

      countActive: async (kind, nowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          const [row] = await this.#sql<{ n: string | number }[]>`
            SELECT count(*)::int AS n FROM ephemeral WHERE kind = ${kind} AND expires_at > ${nowMs}
          `;
          return Number(row?.n ?? 0);
        } catch (error) {
          throw nameOf(error);
        }
      },

      sweepExpired: async nowMs => {
        if (this.#isClosed) return 0;
        try {
          const rows = await this.#sql<{ key_digest: string }[]>`
            DELETE FROM ephemeral WHERE expires_at <= ${nowMs} RETURNING key_digest
          `;
          return rows.length;
        } catch (error) {
          throw nameOf(error);
        }
      },
    };
  }

  #makeProcessStateBackend(): ProcessStateBackend {
    return {
      upsert: async (replicaId, updatedAt, expiresAt, payload) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          await this.#sql`
            INSERT INTO process_state (replica_id, updated_at, expires_at, payload)
            VALUES (${replicaId}, ${updatedAt}, ${expiresAt}, ${payload})
            ON CONFLICT (replica_id) DO UPDATE
              SET updated_at = EXCLUDED.updated_at,
                  expires_at = EXCLUDED.expires_at,
                  payload = EXCLUDED.payload
          `;
        } catch (error) {
          throw nameOf(error);
        }
      },

      remove: async replicaId => {
        if (this.#isClosed) return;
        try {
          await this.#sql`DELETE FROM process_state WHERE replica_id = ${replicaId}`;
        } catch (error) {
          throw nameOf(error);
        }
      },

      listActive: async nowMs => {
        if (this.#isClosed) throw new AtomError("store.closed");
        try {
          const rows = await this.#sql<{ replica_id: string; updated_at: string | number; expires_at: string | number; payload: string }[]>`
            SELECT replica_id, updated_at, expires_at, payload
            FROM process_state
            WHERE expires_at > ${nowMs}
            ORDER BY replica_id ASC
          `;
          return rows.map<ProcessStateRow>(r => ({
            replicaId: r.replica_id,
            updatedAt: Number(r.updated_at),
            expiresAt: Number(r.expires_at),
            payload: r.payload,
          }));
        } catch (error) {
          throw nameOf(error);
        }
      },

      maxUpdatedAt: async nowMs => {
        if (this.#isClosed) return null;
        try {
          const [row] = await this.#sql<{ m: string | number | null }[]>`
            SELECT max(updated_at) AS m FROM process_state WHERE expires_at > ${nowMs}
          `;
          return row?.m !== null && row?.m !== undefined ? Number(row.m) : null;
        } catch (error) {
          throw nameOf(error);
        }
      },
    };
  }

  /**
   * AG17: atomic cross-replica approximate sliding-window rate limiting for agents in the unsealed
   * `agent_rate` table. Each bucket tracks its current aligned window (`count`, ending at `expires_at`)
   * and immediately preceding window (`prev_count`), checking the weighted trailing-window count
   * `prev_count * (remMs / windowMs) + count <= limit` in exact integer arithmetic inside one atomic
   * CTE statement (`a_try -> o_try`, strict `a:*` before `o:*` lock order, zero `STORE_WRITE_LOCK`).
   * Rejections roll back the short transaction so neither bucket is spent under concurrency; expired
   * windows (`expires_at <= curStart - windowMs`) and excess rows are swept opportunistically with
   * `FOR UPDATE SKIP LOCKED` in an isolated best-effort pass.
   */
  #makeAgentRateBackend(): AgentRateBackend {
    const MAX_ROWS = 50_000;
    const SWEEP_BATCH = 1_000;
    const SWEEP_EVERY_CALLS = 64;
    const SWEEP_EVERY_MS = 30_000;
    let callsSinceSweep = 0;
    let lastSweepMs = 0;

    class RateRejected {
      constructor(readonly waitSeconds: number) {}
    }

    const waitSecondsFor = (curStored: number, prevCount: number, remMs: number, limit: number, windowMs: number): number => {
      if (curStored < limit && prevCount > 0) {
        const allowedPrevMs = ((limit - curStored - 1) * windowMs) / prevCount;
        return Math.max(1, Math.ceil((remMs - allowedPrevMs) / 1000));
      }
      const nextNeedMs = curStored > 0 ? ((curStored - limit + 1) * windowMs) / curStored : 0;
      return Math.max(1, Math.ceil((remMs + nextNeedMs) / 1000));
    };

    return {
      take: async (agentId, ownerId, nowMs, agentLimit, ownerLimit, windowMs) => {
        if (this.#isClosed) throw new AtomError("store.closed");
        const now = Math.floor(nowMs);
        const agentBucket = `a:${agentId}`;
        const ownerBucket = `o:${ownerId}`;
        const curStart = Math.floor(now / windowMs) * windowMs;
        const curEnd = curStart + windowMs;
        let result: { allowed: true } | { allowed: false; waitSeconds: number };
        try {
          await this.#sql.begin(async pg => {
            const [row] = await pg<{
              a_count: number | string;
              a_prev: number | string;
              a_exp: number | string;
              o_count: number | string | null;
              o_prev: number | string | null;
              o_exp: number | string | null;
            }[]>`
              WITH a_try AS (
                INSERT INTO agent_rate (bucket, count, prev_count, expires_at)
                VALUES (${agentBucket}, 1, 0, ${curEnd}::bigint)
                ON CONFLICT (bucket) DO UPDATE SET
                  prev_count = CASE
                    WHEN agent_rate.expires_at >= ${curEnd} THEN agent_rate.prev_count
                    WHEN agent_rate.expires_at >= ${curStart} THEN agent_rate.count
                    ELSE 0
                  END,
                  count = CASE
                    WHEN agent_rate.expires_at >= ${curEnd} THEN agent_rate.count + 1
                    ELSE 1
                  END,
                  expires_at = CASE
                    WHEN agent_rate.expires_at > ${curEnd} THEN agent_rate.expires_at
                    ELSE ${curEnd}::bigint
                  END
                RETURNING count, prev_count, expires_at
              ),
              o_try AS (
                INSERT INTO agent_rate (bucket, count, prev_count, expires_at)
                SELECT ${ownerBucket}, 1, 0, ${curEnd}::bigint
                FROM a_try
                WHERE (
                  a_try.prev_count::bigint * GREATEST(0, LEAST(${windowMs}::bigint, a_try.expires_at - ${now}::bigint))
                  + a_try.count::bigint * ${windowMs}::bigint
                ) <= (${agentLimit}::bigint * ${windowMs}::bigint)
                ON CONFLICT (bucket) DO UPDATE SET
                  prev_count = CASE
                    WHEN agent_rate.expires_at >= ${curEnd} THEN agent_rate.prev_count
                    WHEN agent_rate.expires_at >= ${curStart} THEN agent_rate.count
                    ELSE 0
                  END,
                  count = CASE
                    WHEN agent_rate.expires_at >= ${curEnd} THEN agent_rate.count + 1
                    ELSE 1
                  END,
                  expires_at = CASE
                    WHEN agent_rate.expires_at > ${curEnd} THEN agent_rate.expires_at
                    ELSE ${curEnd}::bigint
                  END
                RETURNING count, prev_count, expires_at
              )
              SELECT
                a_try.count AS a_count,
                a_try.prev_count AS a_prev,
                a_try.expires_at AS a_exp,
                o_try.count AS o_count,
                o_try.prev_count AS o_prev,
                o_try.expires_at AS o_exp
              FROM a_try
              LEFT JOIN o_try ON true
            `;
            if (!row) throw new AtomError("store.failed", "agent_rate returned no row");
            const aCount = Number(row.a_count);
            const aPrev = Number(row.a_prev);
            const aRawRem = Math.max(0, Number(row.a_exp) - now);
            const aRem = Math.min(windowMs, aRawRem);
            if (aPrev * aRem + aCount * windowMs > agentLimit * windowMs) {
              throw new RateRejected(waitSecondsFor(aCount - 1, aPrev, aRawRem, agentLimit, windowMs));
            }
            if (row.o_count === null || row.o_prev === null || row.o_exp === null) {
              throw new RateRejected(waitSecondsFor(aCount - 1, aPrev, aRawRem, agentLimit, windowMs));
            }
            const oCount = Number(row.o_count);
            const oPrev = Number(row.o_prev);
            const oRawRem = Math.max(0, Number(row.o_exp) - now);
            const oRem = Math.min(windowMs, oRawRem);
            if (oPrev * oRem + oCount * windowMs > ownerLimit * windowMs) {
              throw new RateRejected(waitSecondsFor(oCount - 1, oPrev, oRawRem, ownerLimit, windowMs));
            }
          });
          result = { allowed: true };
        } catch (error) {
          if (error instanceof RateRejected) {
            result = { allowed: false, waitSeconds: error.waitSeconds };
          } else {
            throw nameOf(error);
          }
        }

        callsSinceSweep++;
        if (!this.#isClosed && (callsSinceSweep >= SWEEP_EVERY_CALLS || now - lastSweepMs >= SWEEP_EVERY_MS)) {
          callsSinceSweep = 0;
          lastSweepMs = now;
          // Keep rows alive through the immediately following window (where their `count` serves as `prev_count`).
          const staleCutoff = curStart - windowMs;
          try {
            await this.#sql`
              DELETE FROM agent_rate
              WHERE bucket IN (
                SELECT bucket FROM agent_rate
                WHERE expires_at <= ${staleCutoff}
                ORDER BY expires_at ASC
                LIMIT ${SWEEP_BATCH}
                FOR UPDATE SKIP LOCKED
              )
            `;
            const [cnt] = await this.#sql<{ n: number | string }[]>`SELECT count(*)::int AS n FROM agent_rate`;
            const excess = Number(cnt?.n ?? 0) - MAX_ROWS;
            if (excess > 0) {
              await this.#sql`
                DELETE FROM agent_rate
                WHERE bucket IN (
                  SELECT bucket FROM agent_rate
                  ORDER BY expires_at ASC
                  LIMIT ${Math.min(excess, SWEEP_BATCH)}
                  FOR UPDATE SKIP LOCKED
                )
              `;
            }
          } catch {
            // Best-effort maintenance must never turn an already-decided rate check into an error.
          }
        }

        return result;
      },
    };
  }
}

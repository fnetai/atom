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
  type FoundAtom,
  type FoundHow,
  type Id,
  type JsonObject,
  type MatchRange,
  type NewAtom,
  type Page,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../contract/model";
import { nameOf } from "./failures";
import {
  delKeysOfName,
  delKeysOfWord,
  FOLDING,
  fold,
  hasAccents,
  ID_NAMED_TYPES,
  isSeparatorOnly,
  nameIndexText,
  NEAR_QUERY_MAX,
  NEAR_QUERY_MIN,
  normalizeNameSep,
  SORTING,
  strip,
  WORD_BREAKS,
  wordsOf,
} from "./fold";
import { englishFormQueryPlan, pgTsFormsOnlyQueryOf, pgTsFormsQueryOf, pgTsSlotQueryOf, reduceSearchWords, type EnglishFormPlan } from "./english";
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
  FindRankBudget,
  ImportOptions,
  Kernel,
  Place,
  ReadTx,
  ScanPlacesOptions,
  ScanPlacesResult,
  SubtreeSummary,
  WriteTx,
} from "./kernel";
import {
  classifyNameKey,
  compareNameHits,
  comparePartialTextHits,
  compareTextHits,
  isOwnPath,
  drawSearchBudget,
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
  nearPiecesOf,
  nearWordIn,
  parseStrictIsoTimestamp,
  partialNeedOf,
  recordSearchWork,
  ROOTS_MATCHES_MOST,
  searchBounds,
  subtractPathSpans,
  type NameTier,
  type PartialRankedPlace,
  type RankedTextBatch,
  type RankedTextPlace,
} from "./search-rank";
import {
  AGENT_TRAIL_MAX_BYTES,
  AGENT_TRAIL_MAX_COUNT,
  AGENT_TRAIL_RETENTION_MS,
  agentTrailEntryBytes,
  ASK_AT_MOST,
  CLOSING_AT_MOST,
  COUNTED_AT_MOST,
  FIND_LIMIT,
  FIND_LIMIT_MOST,
  FIND_READS,
  FIND_TEXT_MOST,
  later,
  LIST_LOOK_AT_MOST,
  LOOK_AT_MOST,
  TYPE_READS_AT_MOST,
} from "./kernel";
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
  LIGHT_ATOM_SQL_PG,
  OPENED_MAX_PER_USER,
  type BinAtomRow,
  type BinEntry,
  type BinGrantRow,
  type BinLimits,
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
import { FORMAT, type StoreOptions } from "./store";
import {
  extractText,
  compilePartialNameMatcher,
  fingerprintOfPaths,
  isNonSearchableBuiltinTypeUrn,
  matchPartialNameIn,
  popcount8,
  pgTokensOf,
  pgTsQueryOf,
  scorePartialMatch,
  scoreTextMatch,
  searchPathsOfTypeAtom,
  SEARCH_WORDS_MAX,
  SWEEP_ATOMS_LIMIT,
  SWEEP_DOC_BYTES,
  SWEEP_TEXT_BYTES,
  trigramsOf,
  TYPE_CHAIN_MAX,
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
    updated_via text COLLATE "C"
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
    PRIMARY KEY (bin_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS bin_grant (
    bin_id       text COLLATE "C" NOT NULL,
    atom_id      text COLLATE "C" NOT NULL,
    kind         text COLLATE "C" NOT NULL,
    principal_id text COLLATE "C" NOT NULL,
    role_id      text COLLATE "C" NOT NULL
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
  `CREATE INDEX IF NOT EXISTS atom_ix_type ON atom (type COLLATE "C")`,
  `CREATE INDEX IF NOT EXISTS atom_ix_type_at ON atom (type COLLATE "C", updated_at COLLATE "C", id COLLATE "C")`,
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
  textOps: Id[];
  bodyOps: Id[];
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
/** CL4: maximum number of closed folder subtrees remembered to skip on the PG index road. */
export const CLOSED_FOLDER_SKIP_MOST = 64;

/** Builds the parameterized PG places-road SQL using `LATERAL` lookups on `name_text` and `atom_text` (SR11, CL4). */
export function buildPgPlacesQuerySql(opts: {
  loArr: readonly string[];
  hiArr: readonly string[];
  outLo: string;
  outHi: string;
  includeNames: boolean;
  accented: boolean;
  qComp: string;
  sepOnly?: boolean;
  nearPieces?: readonly string[] | null;
  wordsProbe?: string | null;
  includeText: boolean;
  tsQuery: string;
  tsFormsQuery?: string | null;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [opts.loArr, opts.hiArr];
  let outClause = "";
  if (opts.outLo !== "") {
    params.push(opts.outLo, opts.outHi);
    outClause = `\n          AND NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`;
  }
  const branches: string[] = [];
  if (opts.includeNames) {
    if (opts.sepOnly) {
      params.push(opts.qComp);
      branches.push(`SELECT p.id FROM places p WHERE strpos(p.name, $${params.length}) > 0`);
    } else {
      const col = opts.accented ? "name" : "plain";
      const checks: string[] = [];
      if (opts.nearPieces && opts.nearPieces.length > 0) {
        if (opts.accented) {
          params.push(opts.qComp);
          checks.push(`strpos(n.name, $${params.length}) > 0`);
        }
        for (const piece of opts.nearPieces) {
          params.push(piece);
          checks.push(`strpos(n.plain, $${params.length}) > 0`);
        }
      } else {
        params.push(opts.qComp);
        checks.push(`strpos(n.${col}, $${params.length}) > 0`);
      }
      if (opts.wordsProbe) {
        params.push(opts.wordsProbe);
        checks.push(`strpos(n.${col}, $${params.length}) > 0`);
      }
      branches.push(
        `SELECT p.id FROM places p CROSS JOIN LATERAL (SELECT 1 FROM name_text n WHERE n.id = p.id AND (${checks.join(" OR ")}) LIMIT 1) h`,
      );
    }
  }
  if (opts.includeText) {
    const query = opts.tsFormsQuery || opts.tsQuery;
    params.push(query);
    branches.push(
      `SELECT p.id FROM places p CROSS JOIN LATERAL (SELECT 1 FROM atom_text t WHERE t.id = p.id AND t.tsv @@ $${params.length}::tsquery LIMIT 1) h`,
    );
  }
  const sql = `
    WITH places AS MATERIALIZED (
      SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM unnest($1::text[], $2::text[]) p(lo, hi)
      CROSS JOIN LATERAL (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
        FROM atom a
        WHERE a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi${outClause}
      ) a
    ),
    hit_ids AS (${branches.join(" UNION ")})
    SELECT p.* FROM places p JOIN hit_ids h ON h.id = p.id
  `;
  return { sql, params };
}

/**
 * Builds the parameterized PG places-road SQL for zero-hit partial fallback using the same
 * `MATERIALIZED` places + `LATERAL` lookups on `name_text` and `atom_text` as `buildPgPlacesQuerySql` (SR6, SR11, CL4).
 */
export function buildPgPartialPlacesQuerySql(opts: {
  loArr: readonly string[];
  hiArr: readonly string[];
  outLo: string;
  outHi: string;
  includeNames: boolean;
  words: readonly string[];
  includeText: boolean;
  tsQueries: readonly string[];
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [opts.loArr, opts.hiArr];
  let outClause = "";
  if (opts.outLo !== "") {
    params.push(opts.outLo, opts.outHi);
    outClause = `\n          AND NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`;
  }
  const placesCte = `
    WITH places AS MATERIALIZED (
      SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM unnest($1::text[], $2::text[]) p(lo, hi)
      CROSS JOIN LATERAL (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
        FROM atom a
        WHERE a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi${outClause}
      ) a
    )`;

  const nameConds: string[] = [];
  if (opts.includeNames) {
    for (const w of opts.words) {
      params.push(w);
      nameConds.push(`strpos(n.plain, $${params.length}) > 0`);
    }
  }
  const textConds: string[] = [];
  const textMaskTerms: string[] = [];
  if (opts.includeText) {
    for (let i = 0; i < opts.tsQueries.length; i++) {
      params.push(opts.tsQueries[i]!);
      const pIdx = params.length;
      const bit = 1 << i;
      textConds.push(`t.tsv @@ $${pIdx}::tsquery`);
      textMaskTerms.push(`CASE WHEN t.tsv @@ $${pIdx}::tsquery THEN ${bit} ELSE 0 END`);
    }
  }

  if (opts.includeNames && opts.includeText && nameConds.length > 0 && textConds.length > 0) {
    const maskExpr = textMaskTerms.map(term => `(${term})`).join(" + ");
    const sql = `${placesCte}
    SELECT p.*, (CASE WHEN t.id IS NOT NULL THEN (${maskExpr}) ELSE 0 END)::int AS text_mask
    FROM places p
    LEFT JOIN LATERAL (SELECT n.plain FROM name_text n WHERE n.id = p.id LIMIT 1) n ON true
    LEFT JOIN LATERAL (SELECT t.id, t.tsv FROM atom_text t WHERE t.id = p.id LIMIT 1) t ON true
    WHERE (n.plain IS NOT NULL AND (${nameConds.join(" OR ")}))
       OR (t.id IS NOT NULL AND (${textConds.join(" OR ")}))`;
    return { sql, params };
  }

  if (opts.includeNames && nameConds.length > 0) {
    const sql = `${placesCte}
    SELECT p.*, 0::int AS text_mask
    FROM places p
    CROSS JOIN LATERAL (
      SELECT 1 FROM name_text n WHERE n.id = p.id AND (${nameConds.join(" OR ")}) LIMIT 1
    ) h`;
    return { sql, params };
  }

  if (opts.includeText && textConds.length > 0) {
    const maskExpr = textMaskTerms.join(" + ");
    const sql = `${placesCte}
    SELECT p.*, (${maskExpr})::int AS text_mask
    FROM places p
    CROSS JOIN LATERAL (
      SELECT t.tsv FROM atom_text t WHERE t.id = p.id AND (${textConds.join(" OR ")}) LIMIT 1
    ) t`;
    return { sql, params };
  }

  return {
    sql: `${placesCte} SELECT p.*, 0::int AS text_mask FROM places p WHERE false`,
    params,
  };
}

/** Source descriptor for PostgreSQL index-road search queries shared with `postgres.test.ts` (CL4). */
export interface PgSearchSource {
  readonly from: string;
  readonly where: string;
  readonly order: string;
  readonly keys: string;
  readonly selectKeys: string;
  readonly after: string;
  readonly params: readonly unknown[];
}

/** Place filter descriptor for PostgreSQL index-road pages. */
export interface PgPlaceFilter {
  readonly everywhere: boolean;
  readonly rootNames: readonly string[];
  readonly ownExact: string;
  readonly loBound: string;
  readonly hiBound: string;
  readonly spanLo?: readonly string[];
  readonly spanHi?: readonly string[];
  readonly outLo: string;
  readonly outHi: string;
  readonly closedPermRanges: readonly [string, string][];
}

/** Shared PostgreSQL search SQL builders used identically by `#findAsPg` and `postgres.test.ts` plan checks. */
export const pgSearchSql = {
  countPlaces: (loArr: readonly string[], hiArr: readonly string[], limit: number): { sql: string; params: unknown[] } => ({
    sql: `SELECT count(*)::int AS n FROM (
      SELECT 1 FROM unnest($1::text[], $2::text[]) p(lo, hi)
      JOIN atom a ON a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi
      LIMIT $3
    ) s`,
    params: [loArr, hiArr, limit],
  }),
  places: buildPgPlacesQuerySql,
  partialPlaces: buildPgPartialPlacesQuerySql,
  nameKey: (word: number, qComp: string, eq: boolean, curKey: string, curId: string, end: string): PgSearchSource =>
    eq
      ? {
          from: "name_key",
          where: "word = $1 AND key = $2",
          order: "id ASC",
          keys: "key, id",
          selectKeys: "m.key AS ckey, m.id AS cid",
          after: "id > $3",
          params: [word, qComp, curId],
        }
      : {
          from: "name_key",
          where: "word = $1 AND key < $2",
          order: "key ASC, id ASC",
          keys: "key, id",
          selectKeys: "m.key AS ckey, m.id AS cid",
          after: "(key, id) > ($3, $4)",
          params: [word, end, curKey, curId],
        },
  holds: (accented: boolean, trigrams: readonly string[], qComp: string, afterId: string): PgSearchSource => {
    const col = accented ? "name" : "plain";
    return {
      from: "name_text",
      where: `${col}_trgm @> $1::text[] AND strpos(${col}, $2) > 0`,
      order: "id ASC",
      keys: "id",
      selectKeys: "m.id AS cid",
      after: "id > $3",
      params: [trigrams, qComp, afterId],
    };
  },
  text: (tsQuery: string, beforeSeq: string | null): PgSearchSource => ({
    from: "atom_text",
    where: "tsv @@ $1::tsquery",
    order: "seq DESC",
    keys: "id, seq",
    selectKeys: "m.seq::text AS cseq",
    after: beforeSeq === null ? "" : "seq < $2::bigint",
    params: beforeSeq === null ? [tsQuery] : [tsQuery, beforeSeq],
  }),
  near: (delKey: string, afterId: string): PgSearchSource => ({
    from: "name_del",
    where: "del = $1",
    order: "id ASC",
    keys: "id",
    selectKeys: "m.id AS cid",
    after: "id > $2",
    params: [delKey, afterId],
  }),
  tierCount: (src: PgSearchSource, limit: number): { sql: string; params: unknown[] } => {
    const params = [...src.params, limit];
    const whereClause = src.after ? `${src.where} AND ${src.after}` : src.where;
    return {
      sql: `SELECT count(*)::int AS n FROM (
        SELECT 1 FROM ${src.from}
        WHERE ${whereClause}
        LIMIT $${params.length}
      ) s`,
      params,
    };
  },
  tierPage: (src: PgSearchSource, filter: PgPlaceFilter, tierLeft: number, pageOf: number): { sql: string; params: unknown[] } => {
    const params: unknown[] = [...src.params, tierLeft];
    const limIdx = params.length;
    const whereClause = src.after ? `${src.where} AND ${src.after}` : src.where;
    const preds: string[] = [];
    if (!filter.everywhere) {
      if (filter.spanLo !== undefined && filter.spanHi !== undefined) {
        params.push(filter.spanLo, filter.spanHi);
        preds.push(
          `EXISTS (SELECT 1 FROM unnest($${params.length - 1}::text[], $${params.length}::text[]) s(lo, hi) WHERE a.path COLLATE "C" >= s.lo AND a.path COLLATE "C" < s.hi)`,
        );
      } else {
        params.push(filter.rootNames, filter.ownExact, filter.loBound, filter.hiBound);
        const rIdx = params.length - 3;
        preds.push(
          `(split_part(a.path, '/', 1) = ANY($${rIdx}::text[]) OR a.path COLLATE "C" = $${rIdx + 1} OR (a.path COLLATE "C" >= $${rIdx + 2} AND a.path COLLATE "C" < $${rIdx + 3}))`,
        );
      }
    }
    if (filter.outLo !== "") {
      params.push(filter.outLo, filter.outHi);
      preds.push(`NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`);
    }
    if (filter.closedPermRanges.length > 0) {
      params.push(
        filter.closedPermRanges.map(r => r[0]),
        filter.closedPermRanges.map(r => r[1]),
      );
      preds.push(
        `NOT EXISTS (SELECT 1 FROM unnest($${params.length - 1}::text[], $${params.length}::text[]) c(lo, hi) WHERE a.path COLLATE "C" >= c.lo AND a.path COLLATE "C" < c.hi)`,
      );
    }
    params.push(pageOf);
    const pageIdx = params.length;
    const filterSql = preds.length > 0 ? `\n      WHERE ${preds.join(" AND ")}` : "";
    return {
      sql: `WITH m AS MATERIALIZED (
        SELECT ${src.keys}, row_number() OVER () AS rn
        FROM (
          SELECT ${src.keys} FROM ${src.from}
          WHERE ${whereClause}
          ORDER BY ${src.order}
          LIMIT $${limIdx}
        ) sub
      )
      SELECT m.rn::int AS rn, ${src.selectKeys}, a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM m
      CROSS JOIN LATERAL (
        SELECT id, parent_id, path, name, type, system, updated_at
        FROM atom WHERE id = m.id LIMIT 1
      ) a${filterSql}
      ORDER BY m.rn ASC
      LIMIT $${pageIdx}`,
      params,
    };
  },
};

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

  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;
  #activeTx = 0;
  #unindexed: readonly string[] = [];
  #listRead: { text: string | null; list: readonly string[] } = { text: null, list: [] };
  #sweepCursor: { type: string; fingerprint: string; updated_at: string; id: string } | null = null;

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

  async sweepPending(): Promise<string[]> {
    return await this.#readOp(undefined, async pg => (await this.#pendingSweepTypesPg(pg)).map(entry => entry.type));
  }

  async sweepBatch(options?: { beforeWrite?: () => void | Promise<void> }): Promise<{ type: string | null; swept: number; more: boolean }> {
    if (this.#isClosed) throw new AtomError("store.closed");

    const plan = await this.#readOp(undefined, async pg => {
      const pending = await this.#pendingSweepTypesPg(pg);
      if (pending.length === 0) {
        this.#sweepCursor = null;
        return null;
      }
      const chosen =
        this.#sweepCursor !== null
          ? pending.find(entry => entry.type === this.#sweepCursor!.type && entry.fingerprint === this.#sweepCursor!.fingerprint) ?? pending[0]!
          : pending[0]!;
      if (this.#sweepCursor === null || this.#sweepCursor.type !== chosen.type || this.#sweepCursor.fingerprint !== chosen.fingerprint) {
        this.#sweepCursor = { type: chosen.type, fingerprint: chosen.fingerprint, updated_at: "", id: "" };
      }

      const rows = await pg<{ id: string; path: string; type: string; doc: string; urn: string | null; revision: number; updated_at: string }[]>`
        SELECT id, path, type, doc, urn, revision, updated_at
        FROM atom
        WHERE type = ${chosen.type}
          AND (updated_at, id) > (${this.#sweepCursor.updated_at}, ${this.#sweepCursor.id})
        ORDER BY updated_at ASC, id ASC
        LIMIT ${SWEEP_ATOMS_LIMIT + 1}
      `;

      const prepared: { id: string; revision: number; folded: string }[] = [];
      let scanned = 0;
      let docBytes = 0;
      let textBytes = 0;
      let lastAt = this.#sweepCursor.updated_at;
      let lastId = this.#sweepCursor.id;
      let reachedEnd = true;

      for (const row of rows) {
        if (scanned >= SWEEP_ATOMS_LIMIT) {
          reachedEnd = false;
          break;
        }
        const docSize = Buffer.byteLength(row.doc, "utf8");
        if (scanned > 0 && docBytes + docSize > SWEEP_DOC_BYTES) {
          reachedEnd = false;
          break;
        }
        if (!(await this.#indexedPg(pg, row.path, row.urn))) {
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
        prepared.push({ id: row.id, revision: Number(row.revision), folded });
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

    let swept = 0;
    await this.#writeOp(undefined, async (pg, ws) => {
      for (const item of plan.prepared) {
        const [now] = await pg<{ revision: number; path: string; urn: string | null; type: string }[]>`
          SELECT revision, path, urn, type FROM atom WHERE id = ${item.id}
        `;
        if (!now || Number(now.revision) !== item.revision || now.type !== plan.type || !(await this.#indexedPg(pg, now.path, now.urn))) continue;
        await this.#putAtomTextPg(pg, ws, item.id, item.folded);
        swept++;
      }
      if (plan.reachedEnd) {
        if (plan.fingerprint === "") {
          await pg`DELETE FROM type_search WHERE type = ${plan.type}`;
        } else {
          await pg`
            INSERT INTO type_search (type, fingerprint) VALUES (${plan.type}, ${plan.fingerprint})
            ON CONFLICT (type) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
          `;
        }
      }
    });

    this.#sweepCursor = plan.reachedEnd ? null : { type: plan.type, fingerprint: plan.fingerprint, updated_at: plan.lastAt, id: plan.lastId };
    const more = !plan.reachedEnd || plan.otherPending || (await this.sweepPending()).length > 0;
    return { type: plan.type, swept, more };
  }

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

  /** CL6 (ST8): streams every atom in parent-before-child UTF-8 path order inside one REPEATABLE READ snapshot. */
  async exportSnapshot(
    onHeader: (meta: ExportMeta, tx: ReadTx) => void | Promise<void>,
    onAtom: (row: ExportRow, tx: ReadTx) => void | Promise<void>,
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
            SELECT id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via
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
    });
  }

  /** CL6, CL7 (ST8): atomically bulk-loads a verified stream via batched multi-row inserts into an empty PostgreSQL store. */
  async importSnapshot(input: ImportOptions): Promise<{ atoms: number }> {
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
    const savedTextLen = ws.textOps.length;
    const savedBodyLen = ws.bodyOps.length;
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
      ws.textOps.length = savedTextLen;
      ws.bodyOps.length = savedBodyLen;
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
      let savedTextLen = 0;
      let savedBodyLen = 0;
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
        savedTextLen = ws.textOps.length;
        savedBodyLen = ws.bodyOps.length;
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
            ws.textOps.length = savedTextLen;
            ws.bodyOps.length = savedBodyLen;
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
      textOps: [],
      bodyOps: [],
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
            // ST12 + forced lock_timeout reset + single-RTT preload of format, name_index, change_last, text_seq under STORE_WRITE_LOCK.
            const metaRows = await pgTx<{ name: string; value: string }[]>`
              SELECT name, value FROM store WHERE name IN ('format', 'name_index', 'change_last', 'text_seq')
              UNION ALL
              SELECT '_lt', set_config('lock_timeout', '0', true)
            `;
            let liveFormat: number | null = null;
            let rawNameIndex: string | null = null;
            for (const r of metaRows) {
              if (r.name === "format") liveFormat = /^[1-9]\d*$/.test(r.value) ? Number(r.value) : NaN;
              else if (r.name === "name_index") rawNameIndex = r.value;
              else if (r.name === "change_last") ws.changeLast = Number(r.value);
              else if (r.name === "text_seq") ws.textSeq = Number(r.value);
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
      binIdsTaken: binId => this.#readOp(ctx, pg => this.#binIdsTakenPg(pg, binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#binUsagePg(pg, ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, pg => this.#binAtomIdsPg(pg, ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, pg => this.#getDraftPg(pg, userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, pg => this.#listDraftMetasPg(pg, userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, pg => this.#listOpenedPg(pg, userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, pg => this.#isMemberPublicPg(pg, user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, pg => this.#keyFingerprintPg(pg)),
      seedRevision: () => this.#readOp(ctx, pg => this.#seedRevisionPg(pg)),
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
      binIdsTaken: binId => this.#readOp(ctx, pg => this.#binIdsTakenPg(pg, binId)),
      binUsage: (ownerId, nowMs) => this.#readOp(ctx, pg => this.#binUsagePg(pg, ownerId, nowMs)),
      binAtomIds: (ownerIds, atomIds, nowMs) => this.#readOp(ctx, pg => this.#binAtomIdsPg(pg, ownerIds, atomIds, nowMs)),
      getDraft: (userId, atomId, app) => this.#readOp(ctx, pg => this.#getDraftPg(pg, userId, atomId, app)),
      listDraftMetas: (userId, limit) => this.#readOp(ctx, pg => this.#listDraftMetasPg(pg, userId, limit)),
      listOpened: (userId, limit) => this.#readOp(ctx, pg => this.#listOpenedPg(pg, userId, limit)),
      isMember: (user_id, group_id) => this.#readOp(ctx, pg => this.#isMemberPublicPg(pg, user_id, group_id)),
      keyFingerprint: () => this.#readOp(ctx, pg => this.#keyFingerprintPg(pg)),
      seedRevision: () => this.#readOp(ctx, pg => this.#seedRevisionPg(pg)),
      searchPathsOf: typeName => this.#readOp(ctx, pg => this.#searchPathsOfPg(pg, text(typeName, "type"))),
      reading: work => this.#runReading(work, ctx),
      create: (atom, by) => this.#writeOp(ctx, (pg, ws) => this.#createPg(pg, ws, atom, by)),
      update: (id, change, by) => this.#writeOp(ctx, (pg, ws) => this.#updatePg(pg, ws, id, change, by)),
      move: (id, parent_id, by) => this.#writeOp(ctx, (pg, ws) => this.#movePg(pg, ws, id, parent_id, by)),
      remove: (id, by) => this.#writeOp(ctx, (pg, ws) => this.#removePg(pg, ws, id, by)),
      setKeyFingerprint: fingerprint => this.#writeOp(ctx, pg => this.#setKeyFingerprintPg(pg, fingerprint)),
      setSeedRevision: revision => this.#writeOp(ctx, pg => this.#setSeedRevisionPg(pg, revision)),
      recordAgentTrail: (entry, limits) => this.#writeOp(ctx, pg => this.#recordAgentTrailPg(pg, entry, limits)),
      deleteAgentTrailAndReads: filter => this.#writeOp(ctx, pg => this.#deleteAgentTrailAndReadsPg(pg, filter)),
      purgeExpiredBinStep: (nowMs, limits) => this.#writeOp(ctx, pg => this.#purgeExpiredBinStepPg(pg, nowMs, limits)),
      moveToBin: input => this.#writeOp(ctx, (pg, ws) => this.#moveToBinPg(pg, ws, input)),
      deleteBinEntry: (binId, ownerId, nowMs) => this.#writeOp(ctx, pg => this.#deleteBinEntryPg(pg, binId, ownerId, nowMs)),
      emptyBinStep: (ownerId, nowMs, limits) => this.#writeOp(ctx, pg => this.#emptyBinStepPg(pg, ownerId, nowMs, limits)),
      transferBinToAdmin: removedUserId => this.#writeOp(ctx, pg => this.#transferBinToAdminPg(pg, removedUserId)),
      clearUserDraftsAndOpened: userId => this.#writeOp(ctx, pg => this.#clearUserDraftsAndOpenedPg(pg, userId)),
      insertBulkSubtree: input => this.#writeOp(ctx, (pg, ws) => this.#insertBulkSubtreePg(pg, ws, input)),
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
      const keys = this.#keysOf(row.name);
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
        if (typeDefFound) ws.bodyOps.push(id);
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
    };
    const renamed = updated.name !== row.name;

    if (listedNow !== listedBefore) {
      const { lower: under, upper: over } = below(row.path);
      await this.#unindexBelowPg(pg, ws, row.path, under, over);
      await this.#writeAtomPg(pg, ws, { kind: "update", row: updated });
      const subRows = await pg<{ id: string; path: string; name: string; urn: string | null }[]>`
        SELECT id, path, name, urn FROM atom WHERE path = ${row.path} OR (path > ${under} AND path < ${over})
      `;
      for (const atom of subRows) {
        if (await this.#indexedPg(pg, atom.path, atom.urn)) await this.#indexPg(pg, ws, atom.id, atom.name);
      }
    } else {
      await this.#writeAtomPg(pg, ws, { kind: "update", row: updated });
      const isIndexed = await this.#indexedPg(pg, row.path, urn, ws);
      if (wasIndexed && (!isIndexed || renamed)) await this.#unindexNamePg(pg, ws, id, row.name);
      if (isIndexed && (!wasIndexed || renamed)) await this.#indexNamePg(pg, ws, id, updated.name);
      ws.freshCreated.delete(id);
      if (wasIndexed || isIndexed) ws.bodyOps.push(id);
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
      SELECT id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via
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
      INSERT INTO bin_atom (bin_id, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via)
      SELECT ${input.binId}, id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via
      FROM atom
      WHERE path = ${row.path} OR (path >= ${lower} AND path < ${upper})
    `;

    const removed = await this.#removePg(pg, ws, input.atomId, input.asked, true);
    return { removed, binId: input.binId };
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
        for (const [w, k] of this.#keysOf(row.name)) {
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
          const body = strip(extractText(JSON.parse(row.doc) as JsonObject, searchPaths));
          if (body !== "") {
            const tokens = pgTokensOf(body);
            if (tokens.length > 0) {
              const seq = await this.#nextTextSeqPg(pg, ws);
              bodyTextBatch.push({ id: row.id, seq, tokens });
              if (bodyTextBatch.length >= BATCH_TEXT) await flushBodyTexts();
            }
          }
        }
      }
    }
    await flushKeys();
    await flushDels();
    await flushNameTexts();
    await flushBodyTexts();

    // C1, C2, C4: exactly ONE `created` change for the whole restore/undo/copy, with `atoms: n`.
    await this.#changedPg(pg, ws, "created", rootRow, maker, { atoms: input.atoms.length });

    if (input.deleteBinId !== undefined) {
      const bid = text(input.deleteBinId, "bin_id");
      await pg`DELETE FROM bin_grant WHERE bin_id = ${bid}`;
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

  async #findAsPg(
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
    const user = text(user_id, "user_id");
    if (typeof sought !== "string") throw new AtomError("input.invalid", "text: what is looked for");
    if (within !== "names" && within !== "text" && within !== "all") throw new AtomError("input.invalid", "in: names, text or all");
    const said = sought.trim();
    const length = [...said].length;
    if (length < 1 || length > FIND_TEXT_MOST) throw new AtomError("input.invalid", `text: 1 to ${FIND_TEXT_MOST} characters`);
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
    const ask = await this.#askerPg(pg, permission);
    const who = await this.#whoPg(pg);
    if (!who) return { atoms: [], more: false };
    if (!said.isWellFormed()) return { atoms: [], more: false };
    if (filterType !== undefined && ID_NAMED_TYPES.has(filterType)) return { atoms: [], more: false };
    const hasFilters = filterType !== undefined || filterUpdatedSince !== undefined;
    const matchesFilters = (row: Place & { updated_at: string }): boolean =>
      (filterType === undefined || row.type === filterType) &&
      (filterUpdatedSince === undefined || row.updated_at >= filterUpdatedSince);
    const filteredOutMost = searchBounds.filteredOutMost;
    let filteredOut = 0;

    const listed = await this.#listedPg(pg, ws ?? undefined);
    const secretIds: Id[] = [];
    const secretCuts: [string, string][] = [];
    for (const folder of listed) {
      const sp = await this.#placeByUrnRowPg(pg, folder);
      if (sp) {
        secretIds.push(sp.id);
        const sub = below(sp.path);
        secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
      }
    }
    const secretIdSet = new Set(secretIds);
    const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

    // SR14: resolve optional caller-bounded places (batched doc-free lookup, maximal unless `exact: true`).
    let boundPlaces: Place[] | null = null;
    let boundPlaceIds: ReadonlySet<Id> | null = null;
    const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
    if (place !== undefined && "places" in place && place.places !== undefined) {
      const reqIds: Id[] = [];
      const seenReq = new Set<Id>();
      for (const rawId of place.places) {
        const cleanId = text(rawId, "places");
        if (seenReq.has(cleanId)) continue;
        seenReq.add(cleanId);
        reqIds.push(cleanId);
      }
      const loaded = await this.#placesPg(pg, reqIds);
      const fetched: Place[] = [];
      for (const id of reqIds) {
        const foundPlace = loaded.get(id);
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
        const sp = await this.#placeRowPg(pg, text(place.under, "under"));
        if (!sp) return { atoms: [], more: false };
        if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
          return { atoms: [], more: false };
        }
        const { lower, upper } = below(sp.path);
        scopeRange = { lower, upper, mode: "under" };
      } else if ("outside" in place) {
        const sp = await this.#placeRowPg(pg, text(place.outside, "outside"));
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

    // Inside a write transaction, flush pending text/body updates without clearing undo logs.
    if (ws !== null) {
      if (ws.textOps.length > 0) await this.#writeTextsPg(pg, ws, false);
      if (ws.bodyOps.length > 0) await this.#writeBodyTextsPg(pg, ws, false);
    }

    const may = new Map<Id, boolean>();
    let hiddenAsked = 0;
    const closedPermRanges: [string, string][] = [];
    let trackClosedRanges = false;
    let ownPathNow: string | null = null;
    const recordClosedFolder = (path: string): void => {
      if (!trackClosedRanges || closedPermRanges.length >= CLOSED_FOLDER_SKIP_MOST) return;
      const sub = below(path);
      const ranges: [string, string][] =
        ownPathNow !== null && ownPathNow >= sub.lower && ownPathNow < sub.upper
          ? subtractPathSpans(
              [[sub.lower, sub.upper]],
              [
                [ownPathNow, ownPathNow + "\u0001"],
                [below(ownPathNow).lower, below(ownPathNow).upper],
              ],
            )
          : [[sub.lower, sub.upper]];
      for (const [lo, hi] of ranges) {
        if (closedPermRanges.length >= CLOSED_FOLDER_SKIP_MOST) return;
        let covered = false;
        for (const [elo, ehi] of closedPermRanges) {
          if (lo >= elo && hi <= ehi) {
            covered = true;
            break;
          }
        }
        if (!covered) closedPermRanges.push([lo, hi]);
      }
    };
    const listByAtom = new Map<Id, Id | null>();
    const placeCache = new Map<Id, Place | null>();
    const holdsCache = new Map<string, boolean>();
    const prepareVisible = async (rows: readonly Place[]): Promise<void> => {
      const needLists = new Set<Id>();
      const needPlaces = new Set<Id>();
      for (const row of rows) {
        placeCache.set(row.id, row);
        const ids = row.path.split(SEPARATOR);
        const start =
          boundPlaceIds !== null
            ? exactPlaces
              ? boundPlaceIds.has(row.id)
                ? ids.length - 1
                : -1
              : ids.findIndex(id => boundPlaceIds.has(id))
            : own === undefined
              ? 0
              : Math.max(0, ids.indexOf(own));
        if (boundPlaceIds !== null && start === -1) continue;
        for (let i = start; i < ids.length; i++) {
          const seg = ids[i]!;
          if (!listByAtom.has(seg)) needLists.add(seg);
          if (i < ids.length - 1 && !may.has(seg) && !placeCache.has(seg)) needPlaces.add(seg);
        }
        // Also preload ancestors before `start` for governing-list inheritance.
        for (let i = 0; i < start; i++) {
          const seg = ids[i]!;
          if (!listByAtom.has(seg)) needLists.add(seg);
        }
      }
      if (needLists.size > 0) {
        const listIds = [...needLists];
        const foundLists = await this.#listsForMapPg(pg, who.lists, listIds);
        for (const id of listIds) listByAtom.set(id, foundLists.get(id) ?? null);
      }
      if (needPlaces.size > 0) {
        const placeIds = [...needPlaces];
        const ancRows = await pg<Place[]>`
          SELECT id, parent_id, path, name, type, system
          FROM atom
          WHERE id = ANY(${pg.array(placeIds, "TEXT")})
        `;
        for (const id of placeIds) placeCache.set(id, null);
        for (const anc of ancRows) {
          const norm = normalizePlace(anc);
          placeCache.set(norm.id, norm);
        }
      }
    };
    const governingCached = async (path: string): Promise<Id | null> => {
      const ids = path.split(SEPARATOR);
      for (let i = ids.length - 1; i >= 0; i--) {
        const seg = ids[i]!;
        if (!listByAtom.has(seg)) return await this.#governingPg(pg, who, path);
        const lid = listByAtom.get(seg);
        if (lid !== null && lid !== undefined) return lid;
      }
      return null;
    };
    const visible = async (place: Place): Promise<boolean> => {
      const known = may.get(place.id);
      if (known !== undefined) return known;
      placeCache.set(place.id, place);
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
      for (let idx = start; idx < ids.length; idx++) {
        const id = ids[idx]!;
        let answer = may.get(id);
        if (answer === undefined) {
          let at: Place | null | undefined = id === place.id ? place : placeCache.get(id);
          if (at === undefined) {
            at = await this.#placeRowPg(pg, id);
            placeCache.set(id, at);
          }
          const list = at ? await governingCached(at.path) : null;
          const permission_id = at ? await ask(at) : null;
          let ok = false;
          if (at !== null && list !== null && permission_id !== null) {
            const hKey = `${list}\0${permission_id}`;
            const cachedHold = holdsCache.get(hKey);
            if (cachedHold !== undefined) {
              ok = cachedHold;
            } else {
              ok = (await this.#holdsPg(pg, who, list, user, permission_id)) === true;
              holdsCache.set(hKey, ok);
            }
          }
          if (ok && also !== undefined) {
            const extra = also(at!);
            ok = extra instanceof Promise ? await extra : extra;
          }
          answer = ok;
          if (!ok) hiddenAsked++;
          may.set(id, answer);
        }
        if (!answer) {
          if (id !== place.id) recordClosedFolder(ids.slice(0, idx + 1).join(SEPARATOR));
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
      let rAfter: string | undefined;
      let rootsChecked = 0;
      let rootsOverflow = false;
      for (;;) {
        const batch = await this.#placesOfChildrenPg(pg, null, PAGE_LIMIT, rAfter, { order: "sort" });
        const checkable: Place[] = [];
        for (const rp of batch) {
          rAfter = rp.name;
          if (secretIdSet.has(rp.id)) continue;
          rootsChecked++;
          if (rootsChecked > LIST_LOOK_AT_MOST) {
            rootsOverflow = true;
            break;
          }
          checkable.push(rp);
        }
        if (checkable.length > 0) {
          await prepareVisible(checkable);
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
          const ownPlace = await this.#placeRowPg(pg, own);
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

    // SR16: caller-safe local text ranking budget (shared across both parts of `first_in`).
    const rankBudget: FindRankBudget = filters?.rankBudget ?? {
      docsLeft: searchBounds.rankDocsMost,
      bytesLeft: searchBounds.rankBytesMost,
    };
    const loadedRows = new Map<Id, Row>();
    const pathsCache = new Map<string, SearchPath[]>();
    const searchPathsCached = async (typeName: string): Promise<SearchPath[]> => {
      let cached = pathsCache.get(typeName);
      if (cached === undefined) {
        cached = await this.#searchPathsOfPg(pg, typeName);
        pathsCache.set(typeName, cached);
      }
      return cached;
    };
    const rankTextRows = async (
      rows: (Place & { updated_at: string })[],
      activeFormPlan?: EnglishFormPlan | null,
      activeBudget: FindRankBudget = rankBudget,
    ): Promise<RankedTextBatch<Place & { updated_at: string }>> => {
      if (rows.length === 0 || activeBudget.docsLeft <= 0 || activeBudget.bytesLeft <= 0) {
        return { scored: [], unscored: rows };
      }
      const candCount = Math.min(rows.length, activeBudget.docsLeft);
      const cand = rows.slice(0, candCount);
      const byteRows = await pg<{ id: Id; bytes: number }[]>`
        SELECT id, octet_length(doc)::int AS bytes FROM atom WHERE id = ANY(${pg.array(cand.map(r => r.id), "TEXT")})
      `;
      recordSearchWork(byteRows.length);
      const bytesById = new Map<Id, number>();
      for (const br of byteRows) bytesById.set(br.id, Number(br.bytes));

      const toScore: (Place & { updated_at: string })[] = [];
      let consumed = 0;
      for (const row of cand) {
        const bytes = bytesById.get(row.id);
        if (bytes === undefined) {
          consumed += 1;
          continue;
        }
        if (activeBudget.docsLeft <= 0 || bytes > activeBudget.bytesLeft) break;
        consumed += 1;
        toScore.push(row);
        activeBudget.docsLeft -= 1;
        activeBudget.bytesLeft -= bytes;
      }
      if (toScore.length === 0) return { scored: [], unscored: rows };

      const wholeRows = await pg<Row[]>`
        SELECT * FROM atom WHERE id = ANY(${pg.array(toScore.map(r => r.id), "TEXT")})
      `;
      recordSearchWork(wholeRows.length);
      for (const wr of wholeRows) loadedRows.set(wr.id, normalizeRow(wr));

      const isForm = Boolean(activeFormPlan);
      const scored: Array<{ row: Place & { updated_at: string } } & RankedTextPlace> = [];
      for (const row of toScore) {
        const norm = loadedRows.get(row.id);
        if (!norm) continue;
        const parsed = JSON.parse(norm.doc) as JsonObject;
        const paths = await searchPathsCached(row.type);
        const { band, nameHits, tfScore } = scoreTextMatch(
          parsed,
          row.name,
          paths,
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
    const rankFormRows = async (rows: (Place & { updated_at: string })[]): Promise<RankedTextBatch<Place & { updated_at: string }>> => {
      const startDocs = Math.floor(rankBudget.docsLeft / 2);
      const startBytes = Math.floor(rankBudget.bytesLeft / 2);
      const formBudget: FindRankBudget = { docsLeft: startDocs, bytesLeft: startBytes };
      const batch = await rankTextRows(rows, formPlan, formBudget);
      rankBudget.docsLeft -= startDocs - formBudget.docsLeft;
      rankBudget.bytesLeft -= startBytes - formBudget.bytesLeft;
      return batch;
    };

    // SR6, SR16: shared partial fallback ranker used on the places road when 0 full hits were found (`N >= 3`).
    type PartialCandidate = {
      row: Place & { updated_at: string };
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

    const finalizePartial = async (
      candMap: Map<Id, PartialCandidate>,
      partialMore: boolean,
    ): Promise<Found> => {
      if (candMap.size === 0 || needPartial === null) {
        return { atoms: [], more: partialMore };
      }
      const list = [...candMap.values()].sort(comparePartialCandidate);
      if (within === "names") {
        const kept = list.filter(c => c.nameHits >= needPartial);
        if (kept.length === 0) return { atoms: [], more: partialMore };
        kept.sort((a, b) => b.nameHits - a.nameHits || compareNameHits(a.row, b.row, own));
        const picked = kept.slice(0, most);
        const missingIds = picked.map(c => c.row.id).filter(id => !loadedRows.has(id));
        if (missingIds.length > 0) {
          const wholeRows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingIds, "TEXT")})`;
          for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
        }
        const atoms: FoundAtom[] = picked.map(c => ({
          ...toAtom(loadedRows.get(c.row.id)!),
          found: "name",
          matched: matchPartialNameIn(c.row.name, qWords),
        }));
        return { atoms, more: kept.length > most || partialMore, partial: true };
      }

      const candRows = list.slice(0, Math.max(0, rankBudget.docsLeft)).map(c => c.row);
      const bytesById = new Map<Id, number>();
      if (candRows.length > 0 && rankBudget.docsLeft > 0 && rankBudget.bytesLeft > 0) {
        const byteRows = await pg<{ id: Id; bytes: number }[]>`
          SELECT id, octet_length(doc)::int AS bytes FROM atom WHERE id = ANY(${pg.array(candRows.map(r => r.id), "TEXT")})
        `;
        recordSearchWork(byteRows.length);
        for (const br of byteRows) bytesById.set(br.id, Number(br.bytes));
      }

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
        const wholeRows = await pg<Row[]>`
          SELECT * FROM atom WHERE id = ANY(${pg.array(missingLoad, "TEXT")})
        `;
        recordSearchWork(wholeRows.length);
        for (const wr of wholeRows) loadedRows.set(wr.id, normalizeRow(wr));
      }

      const ranked: Array<{ row: Place & { updated_at: string }; found: "name" | "text" } & PartialRankedPlace> = [];
      for (const c of list) {
        if (toReadSet.has(c.row.id)) {
          const norm = loadedRows.get(c.row.id);
          if (norm) {
            const parsed = JSON.parse(norm.doc) as JsonObject;
            const paths = await searchPathsCached(c.row.type);
            const sc = scorePartialMatch(
              parsed,
              c.row.name,
              paths,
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
      const missingPicked = picked.map(r => r.row.id).filter(id => !loadedRows.has(id));
      if (missingPicked.length > 0) {
        const wholeRows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingPicked, "TEXT")})`;
        for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
      }
      const atoms: FoundAtom[] = picked.map(r => ({
        ...toAtom(loadedRows.get(r.row.id)!),
        found: r.found,
        matched: r.found === "name" ? matchPartialNameIn(r.row.name, qWords) : [],
      }));
      return { atoms, more: ranked.length > most || partialMore || budgetExceeded, partial: true };
    };

    const VISIBLE_SLICE = 64;
    const scoreCandidates = async (
      kept: (Place & { updated_at?: string })[],
      partialPlacesScope?: { loArr: string[]; hiArr: string[]; outLo: string; outHi: string },
    ): Promise<Found> => {
      const missingUpdated = kept.filter(p => p.updated_at === undefined).map(p => p.id);
      const updatedMap = new Map<Id, string>();
      if (missingUpdated.length > 0) {
        const rows = await pg<{ id: Id; updated_at: string }[]>`
          SELECT id, updated_at FROM atom WHERE id = ANY(${pg.array(missingUpdated, "TEXT")})
        `;
        for (const r of rows) updatedMap.set(r.id, r.updated_at);
      }

      const candidates: (Place & { updated_at: string })[] = [];
      const byId = new Map<Id, Place & { updated_at: string }>();
      for (const p of kept) {
        const updated_at = p.updated_at ?? updatedMap.get(p.id);
        if (updated_at === undefined) continue;
        const row: Place & { updated_at: string } = { ...p, updated_at };
        candidates.push(row);
        byId.set(row.id, row);
      }

      const checkSorted = async <T>(
        items: readonly T[],
        placeOf: (item: T) => Place & { updated_at: string },
        onVisible: (item: T) => void,
        stopWhen: () => boolean = () => found.length > most,
      ): Promise<void> => {
        let visSlice = VISIBLE_SLICE;
        for (let i = 0; i < items.length; ) {
          if (stopWhen() || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
          const slice = items.slice(i, i + visSlice);
          i += slice.length;
          const need: (Place & { updated_at: string })[] = [];
          for (const item of slice) {
            const p = placeOf(item);
            if (!taken.has(p.id)) need.push(p);
          }
          if (need.length > 0) await prepareVisible(need);
          for (const item of slice) {
            if (stopWhen() || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
            const p = placeOf(item);
            if (taken.has(p.id)) continue;
            taken.add(p.id);
            if (await visible(p)) onVisible(item);
          }
          if (hasFilters && visSlice < 512) visSlice = Math.min(512, visSlice * 2);
        }
      };

      const pushIfMatch = (row: Place & { updated_at: string }, entry: Hit): void => {
        if (matchesFilters(row)) found.push(entry);
        else if (hasFilters) filteredOut++;
      };

      const sepOnly = isSeparatorOnly(qComp);
      const normTarget = sepOnly ? qComp : normalizeNameSep(qComp);
      const normTargetLen = sepOnly ? qCompLen : [...normTarget].length;
      const strippedByIdx = new Array<string | undefined>(candidates.length);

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
          await checkSorted(bucket, row => row, row => pushIfMatch(row, { place: row, found: "name", tier }));
          if (found.length > most || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost) break;
        }
      }

      if (partialMode !== "only" && within !== "names" && qWords.length > 0 && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost) {
        const textIds = candidates.filter(r => !taken.has(r.id)).map(r => r.id);
        if (textIds.length > 0) {
          const tsQuery = pgTsQueryOf(qWords);
          const read = await pg<{ id: string }[]>`
            SELECT id FROM atom_text
            WHERE id = ANY(${pg.array(textIds, "TEXT")})
              AND tsv @@ ${tsQuery}::tsquery
            ORDER BY seq DESC
            LIMIT ${textIds.length}
          `;
          recordSearchWork(read.length);
          const these: (Place & { updated_at: string })[] = [];
          for (const { id } of read) {
            if (taken.has(id)) continue;
            const row = byId.get(id);
            if (row) these.push(row);
          }
          const exactIds = new Set(these.map(r => r.id));
          these.sort(compareTextTier);
          const needText = most + 1 - found.length;
          const textCollectCap = found.length >= most ? needText : Math.max(needText, rankBudget.docsLeft);
          const textVisible: (Place & { updated_at: string })[] = [];
          await checkSorted(
            these,
            row => row,
            row => {
              if (matchesFilters(row)) textVisible.push(row);
              else if (hasFilters) filteredOut++;
            },
            () => textVisible.length >= textCollectCap,
          );
          const runNearPlaces = async (): Promise<void> => {
            if (!((nearEligible || multiNear !== null) && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost)) return;
            const qNearChars = nearEligible ? [...strippedQ] : [];
            if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
            const nearList: (Place & { updated_at: string })[] = [];
            for (let i = 0; i < candidates.length; i++) {
              const row = candidates[i]!;
              if (taken.has(row.id)) continue;
              const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
              const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
              if (!ok) continue;
              nearList.push(row);
            }
            nearList.sort(compareNameTier);
            await checkSorted(nearList, row => row, row => pushIfMatch(row, { place: row, found: "near" }));
          };
          const collectFormsPlaces = async (): Promise<(Place & { updated_at: string })[]> => {
            if (!(formPlan !== null && found.length <= most && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost)) {
              return [];
            }
            const remTextIds = textIds.filter(id => !taken.has(id) && !exactIds.has(id));
            if (remTextIds.length === 0) return [];
            const tsFormsQuery = pgTsFormsQueryOf(formPlan);
            const formRead = await pg<{ id: string }[]>`
              SELECT id FROM atom_text
              WHERE id = ANY(${pg.array(remTextIds, "TEXT")})
                AND tsv @@ ${tsFormsQuery}::tsquery
              ORDER BY seq DESC
              LIMIT ${remTextIds.length}
            `;
            recordSearchWork(formRead.length);
            const formHits: (Place & { updated_at: string })[] = [];
            for (const { id } of formRead) {
              if (taken.has(id) || exactIds.has(id)) continue;
              const row = byId.get(id);
              if (row) formHits.push(row);
            }
            formHits.sort(compareTextTier);
            const needForms = most + 1 - found.length;
            const formCollectCap = found.length >= most ? needForms : Math.max(needForms, Math.floor(rankBudget.docsLeft / 2));
            const formVisible: (Place & { updated_at: string })[] = [];
            await checkSorted(
              formHits,
              row => row,
              row => {
                if (matchesFilters(row)) formVisible.push(row);
                else if (hasFilters) filteredOut++;
              },
              () => formVisible.length >= formCollectCap,
            );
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
                  : mergeRankedTextBatches({ scored: [], unscored: [] }, await rankFormRows(formVisible), own);
              for (const row of orderedForms) {
                found.push({ place: row, found: "text", matched: [] });
              }
            }
          } else if (found.length >= most) {
            for (const row of textVisible) {
              found.push({ place: row, found: "text", matched: [] });
            }
          } else {
            const exactBatch = await rankTextRows(textVisible);
            const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
            const formVisible = skipForms ? [] : await collectFormsPlaces();
            const formsBatch: RankedTextBatch<Place & { updated_at: string }> =
              formVisible.length > 0 ? await rankFormRows(formVisible) : { scored: [], unscored: [] };
            for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
              found.push({ place: row, found: "text", matched: [] });
            }
            await runNearPlaces();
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
            const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
            const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
            if (!ok) continue;
            these.push(row);
          }
          these.sort(compareNameTier);
          await checkSorted(these, row => row, row => pushIfMatch(row, { place: row, found: "near" }));
        }
      }

      // SR6, SR7, SC7: zero-hit partial fallback (`N >= 3`, `need = max(2, ceil(N / 2))`) on the places road only, inside the remaining shared budget.
      if (partialMode !== "never" && found.length === 0 && needPartial !== null && hiddenAsked < LIST_LOOK_AT_MOST && filteredOut < filteredOutMost) {
        const matcher = compilePartialNameMatcher(qWords);
        const nameMaskCache = new Map<Id, number>();
        const getNameMask = (row: Place & { updated_at: string }): number => {
          if (within === "text") return 0;
          let m = nameMaskCache.get(row.id);
          if (m === undefined) {
            m = matcher.nameMaskOf(row.name);
            nameMaskCache.set(row.id, m);
          }
          return m;
        };

        const candMap = new Map<Id, PartialCandidate>();
        const ensureEntry = (row: Place & { updated_at: string }): PartialCandidate => {
          let entry = candMap.get(row.id);
          if (entry === undefined) {
            const nameMask = getNameMask(row);
            entry = {
              row,
              own: isOwnPath(row.path, own),
              nameMask,
              textMask: 0,
              knownWords: popcount8(nameMask),
              nameHits: popcount8(nameMask),
              hitViaText: false,
            };
            candMap.set(row.id, entry);
          }
          return entry;
        };

        if (partialPlacesScope !== undefined) {
          const { loArr: pLo, hiArr: pHi, outLo: pOutLo, outHi: pOutHi } = partialPlacesScope;
          const words = within !== "text" ? matcher.uniqueWords : [];
          const tsQueries =
            within !== "names"
              ? matcher.uniqueSlots.map(k => pgTsSlotQueryOf(qWords[k]!, k === qWords.length - 1 && lastQIsPrefix, formPlan?.slots[k] ?? null))
              : [];
          const { sql, params } = buildPgPartialPlacesQuerySql({
            loArr: pLo,
            hiArr: pHi,
            outLo: pOutLo,
            outHi: pOutHi,
            includeNames: within !== "text",
            words,
            includeText: within !== "names",
            tsQueries,
          });
          const pRows = (await pg.unsafe(sql, params)) as Array<Place & { updated_at: string; text_mask: number }>;
          recordSearchWork(pRows.length);
          for (const raw of pRows) {
            const nr = normalizePlaceWithAt(raw);
            if (ID_NAMED_TYPES.has(nr.type)) continue;
            const entry = ensureEntry(nr);
            const tMask = Number(raw.text_mask) | 0;
            if (tMask !== 0) {
              entry.hitViaText = true;
              entry.textMask |= tMask;
            }
          }
        } else {
          if (within !== "text") {
            for (const row of candidates) {
              const m = getNameMask(row);
              if (m !== 0) ensureEntry(row);
            }
          }
          if (within !== "names" && candidates.length > 0) {
            const textIds = candidates.map(r => r.id);
            const qParams: unknown[] = [textIds];
            const maskTerms: string[] = [];
            for (let s = 0; s < matcher.uniqueSlots.length; s++) {
              const k = matcher.uniqueSlots[s]!;
              const isLast = k === qWords.length - 1 && lastQIsPrefix;
              const tsQ = pgTsSlotQueryOf(qWords[k]!, isLast, formPlan?.slots[k] ?? null);
              qParams.push(tsQ);
              maskTerms.push(`CASE WHEN tsv @@ $${qParams.length}::tsquery THEN ${1 << s} ELSE 0 END`);
            }
            const maskExpr = maskTerms.length > 0 ? maskTerms.join(" + ") : "0";
            const read = (await pg.unsafe(
              `SELECT id, (${maskExpr})::int AS text_mask FROM atom_text WHERE id = ANY($1::text[])`,
              qParams,
            )) as Array<{ id: string; text_mask: number }>;
            recordSearchWork(read.length);
            for (const r of read) {
              const tMask = Number(r.text_mask) | 0;
              if (tMask === 0) continue;
              const row = byId.get(r.id);
              if (!row) continue;
              const entry = ensureEntry(row);
              entry.hitViaText = true;
              entry.textMask |= tMask;
            }
          }
        }

        if (candMap.size > 0) {
          const eligible: PartialCandidate[] = [];
          for (const entry of candMap.values()) {
            const kw = popcount8(entry.nameMask | entry.textMask);
            if (kw < needPartial) continue;
            entry.knownWords = kw;
            eligible.push(entry);
          }
          if (eligible.length > 0) {
            eligible.sort(comparePartialCandidate);
            const visibleCands = new Map<Id, PartialCandidate>();
            await checkSorted(
              eligible,
              entry => entry.row,
              entry => {
                if (matchesFilters(entry.row)) visibleCands.set(entry.row.id, entry);
                else if (hasFilters) filteredOut++;
              },
              () => visibleCands.size >= FIND_READS,
            );
            const moreStop = hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost || visibleCands.size >= FIND_READS;
            return await finalizePartial(visibleCands, moreStop);
          }
        }
      }

      const picked = found.slice(0, most);
      const qNearChars = nearEligible ? [...strippedQ] : [];
      const atoms: FoundAtom[] = [];
      if (picked.length > 0) {
        const missingIds = picked.map(h => h.place.id).filter(id => !loadedRows.has(id));
        if (missingIds.length > 0) {
          const wholeRows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingIds, "TEXT")})`;
          for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
        }
        for (const hit of picked) {
          atoms.push({
            ...toAtom(loadedRows.get(hit.place.id)!),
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
          });
        }
      }
      return { atoms, more: found.length > most || hiddenAsked >= LIST_LOOK_AT_MOST || filteredOut >= filteredOutMost };
    };

    // SR11, SR12, SR14, CL4: road is chosen by the size of the asker's places (excluding secret folders)
    // and by whether the store has more than 2,000 roots: at most PLACES_MOST reads places via
    // LATERAL lookups; over that reads the indexes within a per-user, per-`in`, per-words budget near 90 %.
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

    const loArr = spans.map(s => s[0]);
    const hiArr = spans.map(s => s[1]);
    const rootNames = (readableTops ?? []).filter(t => !t.path.includes(SEPARATOR)).map(t => t.path);
    const ownTop =
      scopeRange !== null && scopeRange.mode === "under"
        ? undefined
        : (readableTops ?? []).find(t => t.path.includes(SEPARATOR));
    const ownRange = ownTop !== undefined ? below(ownTop.path) : null;
    const ownExact = ownTop?.path ?? "";
    const loBound = ownRange !== null ? ownRange.lower : scopeRange?.mode === "under" ? scopeRange.lower : "";
    const hiBound = ownRange !== null ? ownRange.upper : scopeRange?.mode === "under" ? scopeRange.upper : "";
    const outLo = scopeRange?.mode === "outside" ? scopeRange.lower : "";
    const outHi = scopeRange?.mode === "outside" ? scopeRange.upper : "";

    const placesCap = searchBounds.placesMost;
    const sizeQuery = everywhere ? null : pgSearchSql.countPlaces(loArr, hiArr, placesCap + 1);
    const size =
      sizeQuery === null
        ? Infinity
        : (((await pg.unsafe(sizeQuery.sql, sizeQuery.params)) as { n: number }[])[0]?.n ?? 0);
    if (!everywhere) recordSearchWork(size);
    if (!everywhere && size === 0) return { atoms: [], more: false };

    const normalizePlaceWithAt = (r: Place & { updated_at: string }): Place & { updated_at: string } => ({
      ...normalizePlace(r),
      updated_at: r.updated_at,
    });
    const nearPieces: readonly string[] | null = nearEligible
      ? nearPiecesOf(strippedQ)
      : multiNear !== null
        ? multiNear.pgPieces
        : null;
    const delKeys = nearEligible && nearPieces !== null ? delKeysOfWord(strippedQ) : multiNear !== null ? multiNear.delKeys : [];

    if (!everywhere && size <= placesCap) {
      const includeNames = within !== "text";
      const includeText = within !== "names" && qWords.length > 0;
      if (!includeNames && !includeText) return { atoms: [], more: false };
      await pg`SELECT set_config('jit', 'off', true)`;
      if (partialMode === "only") {
        return await scoreCandidates([], { loArr, hiArr, outLo, outHi });
      }
      const tsQuery = includeText ? pgTsQueryOf(qWords) : "";
      const tsFormsQuery = includeText && formPlan !== null ? pgTsFormsQueryOf(formPlan) : null;
      const { sql, params } = buildPgPlacesQuerySql({
        loArr,
        hiArr,
        outLo,
        outHi,
        includeNames,
        accented,
        qComp: qNameKey,
        sepOnly: isSeparatorOnly(qComp),
        nearPieces,
        wordsProbe: nwPlan?.probe ?? null,
        includeText,
        tsQuery,
        tsFormsQuery,
      });
      const rows = (await pg.unsafe(sql, params)) as (Place & { updated_at: string })[];
      recordSearchWork(rows.length);
      return await scoreCandidates(rows.map(normalizePlaceWithAt).filter(x => !ID_NAMED_TYPES.has(x.type)), {
        loArr,
        hiArr,
        outLo,
        outHi,
      });
    }

    // Fast Path A: only reached when everywhere or size > PLACES_MOST (e.g. a large folder that
    // hides most atoms behind closed subfolders, leaving <= FIND_READS visible descendants).
    const ownAt = own === undefined || secretIdSet.has(own) ? null : await this.#placeRowPg(pg, own);
    if (scopeRange !== null && scopeRange.mode === "under") {
      const underId = (place as { under: Id }).under;
      const includeOwn =
        boundPlaces === null &&
        ownAt !== null &&
        ownAt.path >= scopeRange.lower &&
        ownAt.path < scopeRange.upper &&
        (await visible(ownAt));
      const scanLimit = includeOwn ? FIND_READS + 2 : FIND_READS + 1;
      const scan = await this.#scanPlacesAsPg(pg, user, includeOwn ? [ownAt.id, underId] : underId, {
        permission,
        limit: scanLimit,
        maxVisited: 4 * scanLimit,
        order: "path",
        ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
      });
      const belowUnder = scan.places.filter(p => p.id !== underId && !ID_NAMED_TYPES.has(p.type));
      if (!scan.truncated && belowUnder.length <= FIND_READS) {
        const dedup: Place[] = [];
        const added = new Set<Id>();
        for (const p of belowUnder) {
          if (added.has(p.id)) continue;
          added.add(p.id);
          dedup.push(p);
        }
        return await scoreCandidates(dedup);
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
      const scan = await this.#scanPlacesAsPg(
        pg,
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
        const candidates = [...scanTops, ...scan.places].filter(raw => !ID_NAMED_TYPES.has(raw.type) && matchesPlace(raw.path));
        await prepareVisible(candidates);
        const kept: Place[] = [];
        const added = new Set<Id>();
        for (const raw of candidates) {
          if (added.has(raw.id)) continue;
          added.add(raw.id);
          if (await visible(raw)) kept.push(raw);
        }
        return await scoreCandidates(kept);
      }
    }

    // Partial-only pass never runs on the index road (SR6: places road only).
    if (partialMode === "only") return { atoms: [], more: false };

    trackClosedRanges = true;
    ownPathNow = boundPlaces !== null ? null : (ownAt?.path ?? null);
    let work = everywhere
      ? drawSearchBudget(ROOTS_MATCHES_MOST, searchBounds.rootsMatchesMost, user, within, qWords)
      : drawSearchBudget(MATCHES_MOST, searchBounds.matchesMost, user, within, qWords);
    let visibleLeft = FIND_READS;
    let visibleStopped = false;
    let workCapHit = false;
    let subCapHit = false;
    const PAGE_OF = FIND_READS + 1;
    const currentPlaceFilter = (): PgPlaceFilter => ({
      everywhere,
      rootNames,
      ownExact,
      loBound,
      hiBound,
      ...(boundPlaces !== null ? { spanLo: loArr, spanHi: hiArr } : {}),
      outLo,
      outHi,
      closedPermRanges,
    });

    type PgMatchRow = Place & { updated_at: string; rn: number; ckey?: string; cid?: string; cseq?: string };
    const runPgTier = async (
      srcOf: () => PgSearchSource,
      advance: (last: PgMatchRow) => void,
      take: (row: Place & { updated_at: string }) => Promise<boolean>,
      opts?: {
        match?: (row: Place & { updated_at: string }) => boolean;
        subBudget?: { left: number; hit: boolean };
      },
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
      const countQ = pgSearchSql.tierCount(srcOf(), cap + 1);
      const many = (((await pg.unsafe(countQ.sql, countQ.params)) as { n: number }[])[0]?.n ?? 0);
      recordSearchWork(many);
      let tierLeft = Math.min(many, cap);
      const tierCut = many > cap;
      work -= tierLeft;
      if (sub !== undefined) sub.left -= tierLeft;

      // SR11, CL4: always execute page 1 so 0 vs 1 hidden match runs the same statements.
      // With a filter, grow the visibility slice 64 -> 128 -> 256 -> 512 (never counting unreached rows).
      let visSlice = VISIBLE_SLICE;
      do {
        const pageQ = pgSearchSql.tierPage(srcOf(), currentPlaceFilter(), Math.max(1, tierLeft), PAGE_OF);
        const rows = (await pg.unsafe(pageQ.sql, pageQ.params)) as PgMatchRow[];
        recordSearchWork(rows.length);
        if (rows.length === 0) break;
        for (let i = 0; i < rows.length; ) {
          const slice = rows.slice(i, i + visSlice);
          i += slice.length;
          const matchedRows: (Place & { updated_at: string })[] = [];
          for (const raw of slice) {
            if (taken.has(raw.id)) continue;
            if (ID_NAMED_TYPES.has(raw.type)) {
              taken.add(raw.id);
              continue;
            }
            const row = normalizePlaceWithAt(raw);
            if (opts?.match !== undefined && !opts.match(row)) continue;
            matchedRows.push(row);
          }
          if (matchedRows.length > 0) await prepareVisible(matchedRows);
          for (const row of matchedRows) {
            if (taken.has(row.id)) continue;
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
          if (hasFilters && visSlice < 512) visSlice = Math.min(512, visSlice * 2);
        }
        if (rows.length < PAGE_OF) break;
        const last = rows[rows.length - 1]!;
        tierLeft -= last.rn;
        if (tierLeft <= 0) break;
        advance(last);
      } while (tierLeft > 0);
      if (tierCut) {
        if (sub !== undefined && work > 0) {
          sub.hit = true;
          subCapHit = true;
        } else {
          workCapHit = true;
        }
      }
    };
    const going = () => found.length <= most && !visibleStopped && !workCapHit;
    const FAR = "\u{10FFFF}";

    const takeFiltered = async (row: Place & { updated_at: string }, these: (Place & { updated_at: string })[]): Promise<boolean> => {
      if (!(await visible(row))) return false;
      if (!matchesFilters(row)) {
        if (hasFilters && ++filteredOut >= filteredOutMost) visibleStopped = true;
        return false;
      }
      return these.push(row) > 0;
    };

    // 1. SC9 + SR1 + SR3 + CL4: matches-leading name tiers with LATERAL atom_pkey lookup.
    if (within !== "text") {
      const wWhole = accented ? 0 : 2;
      const wWord = accented ? 1 : 3;
      const end = qNameKey + FAR;
      const qTrigrams = qNameKeyLen >= 3 ? trigramsOf(qNameKey) : [];

      const runNameKey = async (kind: Exclude<NameTier, "words">, word: number, eq: boolean, target = qNameKey, rangeEnd = end, skipExact = kind === "begins"): Promise<void> => {
        const these: (Place & { updated_at: string })[] = [];
        let curKey = target;
        let curId = eq ? "" : skipExact ? FAR : "";
        await runPgTier(
          () => pgSearchSql.nameKey(word, target, eq, curKey, curId, rangeEnd),
          last => {
            curKey = last.ckey!;
            curId = last.cid!;
          },
          row => takeFiltered(row, these),
        );
        these.sort(compareNameTier);
        for (const row of these) found.push({ place: row, found: "name", tier: kind });
      };

      await runNameKey("equal", wWhole, true);
      if (going()) await runNameKey("begins", wWhole, false);
      if (going()) await runNameKey("word", wWord, false);

      if (qNameKeyLen >= 3 && qTrigrams.length > 0 && going()) {
        const these: (Place & { updated_at: string })[] = [];
        let afterId = "";
        await runPgTier(
          () => pgSearchSql.holds(accented, qTrigrams, qNameKey, afterId),
          last => {
            afterId = last.cid!;
          },
          row => takeFiltered(row, these),
        );
        these.sort(compareNameTier);
        for (const row of these) found.push({ place: row, found: "name", tier: "holds" });
      }

      if (nwPlan !== null && going()) {
        const probeEnd = nwPlan.probe + FAR;
        const wordHits: (Place & { updated_at: string })[] = [];
        const wordsBudget = { left: Math.floor(work / 2), hit: false };
        if (wordsBudget.left <= 0) {
          subCapHit = true;
        } else {
          const probeWord = async (wordIdx: number): Promise<void> => {
            let curKey = nwPlan.probe;
            let curId = "";
            await runPgTier(
              () => pgSearchSql.nameKey(wordIdx, nwPlan.probe, false, curKey, curId, probeEnd),
              last => {
                curKey = last.ckey!;
                curId = last.cid!;
              },
              row => takeFiltered(row, wordHits),
              {
                match: row => nameWordsMatch(row.name, nwPlan, accented),
                subBudget: wordsBudget,
              },
            );
          };
          await probeWord(wWhole);
          if (going() && !wordsBudget.hit) await probeWord(wWord);
          wordHits.sort(compareNameTier);
          for (const row of wordHits) found.push({ place: row, found: "name", tier: "words" });
        }
      }
    }

    // 2. SR7 + SR3 + SR16 + CL4: matches-leading text word index (`atom_text` GIN on `tsv`, ordered by `seq DESC`).
    const exactThese: (Place & { updated_at: string })[] = [];
    if (within !== "names" && qWords.length > 0 && going()) {
      const tsQuery = pgTsQueryOf(qWords);
      let beforeSeq: string | null = null;
      await runPgTier(
        () => pgSearchSql.text(tsQuery, beforeSeq),
        last => {
          beforeSeq = last.cseq!;
        },
        row => takeFiltered(row, exactThese),
      );
      exactThese.sort(compareTextTier);
    }

    const collectFormsIndex = async (): Promise<(Place & { updated_at: string })[]> => {
      // 2b. SR17 + SR3 + SR16 + CL4: English word-form matches (excludes exact hits via `& !(exact)`).
      if (formPlan === null || !going()) return [];
      const tsFormsQuery = pgTsFormsOnlyQueryOf(formPlan, pgTsQueryOf(qWords));
      const these: (Place & { updated_at: string })[] = [];
      let beforeSeq: string | null = null;
      // CL4, SR17: PG's `tsquerysel` inflates selectivity for multi-form OR `tsquery` (~0.5% per missing lexeme),
      // which can trigger a full `Seq Scan` on `atom_text` instead of `atom_text_ix_tsv` GIN.
      // Save the prior setting and restore only after success so a failed statement's real error is never
      // replaced by `25P02`; transaction or savepoint rollback restores transaction-local GUCs automatically.
      const prevSeqScan = (await pg<{ prev: string }[]>`SELECT current_setting('enable_seqscan') AS prev`)[0]?.prev ?? "on";
      if (prevSeqScan !== "off") {
        await pg`SELECT set_config('enable_seqscan', 'off', true)`;
      }
      await runPgTier(
        () => pgSearchSql.text(tsFormsQuery, beforeSeq),
        last => {
          beforeSeq = last.cseq!;
        },
        row => takeFiltered(row, these),
      );
      if (prevSeqScan !== "off") {
        await pg`SELECT set_config('enable_seqscan', ${prevSeqScan}, true)`;
      }
      these.sort(compareTextTier);
      return these;
    };

    const runNearIndex = async (beforeForms: boolean): Promise<void> => {
      // 3. SR2 + SR3 + CL4: matches-leading near tier (one-edit Damerau-Levenshtein via `name_del`, single- or multi-word).
      if (!(delKeys.length > 0 && going())) return;
      const nearBudget = beforeForms ? { left: Math.floor(work / 2), hit: false } : undefined;
      if (nearBudget !== undefined && nearBudget.left <= 0) {
        subCapHit = true;
        return;
      }
      const qNearChars = nearEligible ? [...strippedQ] : [];
      const these: (Place & { updated_at: string })[] = [];
      for (const delKey of delKeys) {
        let afterId = "";
        await runPgTier(
          () => pgSearchSql.near(delKey, afterId),
          last => {
            afterId = last.cid!;
          },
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
            : mergeRankedTextBatches({ scored: [], unscored: [] }, await rankFormRows(formThese), own);
        for (const row of orderedForms) found.push({ place: row, found: "text", matched: [] });
      }
    } else if (found.length >= most) {
      for (const row of exactThese) found.push({ place: row, found: "text", matched: [] });
    } else {
      const exactBatch = await rankTextRows(exactThese);
      const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
      const formThese = skipForms ? [] : await collectFormsIndex();
      const formsBatch: RankedTextBatch<Place & { updated_at: string }> =
        formThese.length > 0 ? await rankFormRows(formThese) : { scored: [], unscored: [] };
      for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
        found.push({ place: row, found: "text", matched: [] });
      }
      await runNearIndex(false);
    }

    const picked = found.slice(0, most);
    const qNearChars = nearEligible ? [...strippedQ] : [];
    const atoms: FoundAtom[] = [];
    if (picked.length > 0) {
      const missingIds = picked.map(h => h.place.id).filter(id => !loadedRows.has(id));
      if (missingIds.length > 0) {
        const wholeRows = await pg<Row[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingIds, "TEXT")})`;
        for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
      }
      for (const hit of picked) {
        atoms.push({
          ...toAtom(loadedRows.get(hit.place.id)!),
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
        });
      }
    }
    return { atoms, more: found.length > most || visibleStopped || workCapHit || subCapHit };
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

  async #listedPg(pg: TransactionSQL, ws?: PgWriteState): Promise<readonly string[]> {
    if (ws !== undefined && ws.listedFolders !== null) return ws.listedFolders;
    const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
    const raw = row ? row.value : null;
    if (raw !== this.#listRead.text) {
      const keptIdx = raw === null ? null : (JSON.parse(raw) as NameIndex | string[]);
      this.#listRead = { text: raw, list: keptIdx === null ? this.#unindexed : Array.isArray(keptIdx) ? keptIdx : keptIdx.folders };
    }
    if (ws !== undefined) ws.listedFolders = this.#listRead.list;
    return this.#listRead.list;
  }

  async #indexedPg(pg: TransactionSQL, path: string, urn: string | null, ws?: PgWriteState): Promise<boolean> {
    const listed = await this.#listedPg(pg, ws);
    if (listed.length === 0) return true;
    if (urn !== null && listed.includes(urn)) return false;
    for (const folder of listed) {
      const place = await this.#placeByUrnRowPg(pg, folder);
      if (place && isAtOrUnder(path, place.path)) return false;
    }
    return true;
  }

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

  async #indexNamePg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    const keys = this.#keysOf(name);
    if (keys.length > 0) {
      await pg`
        INSERT INTO name_key (word, key, id)
        SELECT w, k, ${id}
        FROM UNNEST(${pg.array(keys.map(x => x[0]), "INT2")}::smallint[], ${pg.array(keys.map(x => x[1]), "TEXT")}::text[]) AS t(w, k)
        ON CONFLICT DO NOTHING
      `;
    }
    const dels = delKeysOfName(name);
    if (dels.length > 0) {
      await pg`
        INSERT INTO name_del (del, id)
        SELECT d, ${id}
        FROM UNNEST(${pg.array(dels, "TEXT")}::text[]) AS t(d)
        ON CONFLICT DO NOTHING
      `;
    }
    ws.textOps.push(id);
  }

  async #indexPg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    await this.#indexNamePg(pg, ws, id, name);
    ws.bodyOps.push(id);
  }

  async #unindexNamePg(pg: TransactionSQL, ws: PgWriteState, id: Id, name: string): Promise<void> {
    const keys = this.#keysOf(name);
    if (keys.length > 0) {
      await pg`
        DELETE FROM name_key
        WHERE id = ${id} AND (word, key) IN (
          SELECT w, k FROM UNNEST(${pg.array(keys.map(x => x[0]), "INT2")}::smallint[], ${pg.array(keys.map(x => x[1]), "TEXT")}::text[]) AS t(w, k)
        )
      `;
    }
    const dels = delKeysOfName(name);
    if (dels.length > 0) {
      await pg`DELETE FROM name_del WHERE id = ${id} AND del = ANY(${pg.array(dels, "TEXT")})`;
    }
    ws.textOps.push(id);
  }

  async #unindexBelowPg(pg: TransactionSQL, ws: PgWriteState, path: string, lower: string, upper: string): Promise<void> {
    const atoms = await pg<{ id: string; name: string }[]>`
      SELECT id, name FROM atom WHERE path = ${path} OR (path > ${lower} AND path < ${upper})
    `;
    await this.#unindexRowsPg(pg, ws, atoms);
  }

  async #unindexRowsPg(pg: TransactionSQL, ws: PgWriteState, atoms: readonly { id: string; name: string }[]): Promise<void> {
    if (atoms.length === 0) return;
    const BATCH_IDS = 1000;
    const BATCH_TUPLES = 2500;

    // Delete `name_text` and `atom_text` directly in batched `ANY(...)` queries (rolled back automatically on savepoint).
    for (let i = 0; i < atoms.length; i += BATCH_IDS) {
      const slice = atoms.slice(i, i + BATCH_IDS);
      const ids = slice.map(a => a.id);
      for (const id of ids) ws.freshCreated.delete(id);
      const idArr = pg.array(ids, "TEXT");
      await pg`
        WITH del_nt AS (DELETE FROM name_text WHERE id = ANY(${idArr}))
        DELETE FROM atom_text WHERE id = ANY(${idArr})
      `;
    }

    // Batch-delete `name_key` and `name_del` via `USING UNNEST(...)` so removing large subtrees stays O(batches) RTTs.
    let kWords: number[] = [];
    let kKeys: string[] = [];
    let kIds: string[] = [];
    const flushKeys = async () => {
      if (kIds.length === 0) return;
      await pg`
        DELETE FROM name_key nk
        USING UNNEST(
          ${pg.array(kWords, "INT2")}::smallint[],
          ${pg.array(kKeys, "TEXT")}::text[],
          ${pg.array(kIds, "TEXT")}::text[]
        ) AS t(w, k, id)
        WHERE nk.word = t.w AND nk.key = t.k AND nk.id = t.id
      `;
      kWords = [];
      kKeys = [];
      kIds = [];
    };

    let dDels: string[] = [];
    let dIds: string[] = [];
    const flushDels = async () => {
      if (dIds.length === 0) return;
      await pg`
        DELETE FROM name_del nd
        USING UNNEST(
          ${pg.array(dDels, "TEXT")}::text[],
          ${pg.array(dIds, "TEXT")}::text[]
        ) AS t(d, id)
        WHERE nd.del = t.d AND nd.id = t.id
      `;
      dDels = [];
      dIds = [];
    };

    for (const atom of atoms) {
      for (const [w, k] of this.#keysOf(atom.name)) {
        kWords.push(w);
        kKeys.push(k);
        kIds.push(atom.id);
      }
      if (kIds.length >= BATCH_TUPLES) await flushKeys();
      for (const d of delKeysOfName(atom.name)) {
        dDels.push(d);
        dIds.push(atom.id);
      }
      if (dIds.length >= BATCH_TUPLES) await flushDels();
    }
    await flushKeys();
    await flushDels();
  }

  async #writeTextsPg(pg: TransactionSQL, ws: PgWriteState, clear = true): Promise<void> {
    if (ws.textOps.length === 0) return;
    const unique = [...new Set(ws.textOps)];
    for (const id of unique) {
      const [atom] = await pg<{ name: string; path: string; urn: string | null }[]>`SELECT name, path, urn FROM atom WHERE id = ${id}`;
      if (atom && (await this.#indexedPg(pg, atom.path, atom.urn))) {
        const folded = nameIndexText(fold(atom.name));
        const plain = nameIndexText(strip(atom.name));
        const nameTrgm = trigramsOf(folded);
        const plainTrgm = trigramsOf(plain);
        await pg`
          INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
          VALUES (${id}, ${folded}, ${plain}, ${pg.array(nameTrgm, "TEXT")}, ${pg.array(plainTrgm, "TEXT")})
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            plain = EXCLUDED.plain,
            name_trgm = EXCLUDED.name_trgm,
            plain_trgm = EXCLUDED.plain_trgm
        `;
      } else {
        await pg`DELETE FROM name_text WHERE id = ${id}`;
      }
    }
    if (clear) ws.textOps.length = 0;
  }

  async #putAtomTextPg(pg: TransactionSQL, ws: PgWriteState, id: Id, strippedBody: string): Promise<void> {
    const tokens = pgTokensOf(strippedBody);
    if (tokens.length === 0) {
      await pg`DELETE FROM atom_text WHERE id = ${id}`;
      return;
    }
    const seq = await this.#nextTextSeqPg(pg, ws);
    await pg`
      INSERT INTO atom_text (id, seq, tsv)
      VALUES (${id}, ${seq}, array_to_tsvector(${pg.array(tokens, "TEXT")}))
      ON CONFLICT (id) DO UPDATE SET seq = EXCLUDED.seq, tsv = EXCLUDED.tsv
    `;
  }

  async #writeBodyTextsPg(pg: TransactionSQL, ws: PgWriteState, clear = true): Promise<void> {
    if (ws.bodyOps.length === 0 && !(ws.typesTouched && ws.freshCreated.size > 0)) return;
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
    if (ws.typesTouched && ws.freshCreated.size > 0) {
      for (const id of ws.freshCreated.keys()) {
        if (!seen.has(id)) {
          seen.add(id);
          ordered.push(id);
        }
      }
    }
    const pathsByType = new Map<string, SearchPath[]>();
    const pathsFor = async (typeName: string): Promise<SearchPath[]> => {
      let cached = pathsByType.get(typeName);
      if (cached === undefined) {
        cached = await this.#searchPathsOfPg(pg, typeName);
        pathsByType.set(typeName, cached);
      }
      return cached;
    };

    for (const id of ordered) {
      const fresh = ws.freshCreated.get(id);
      if (fresh !== undefined) {
        if (fresh.indexed) {
          const paths = await pathsFor(fresh.type);
          if (paths.length > 0) {
            const body = strip(extractText(JSON.parse(fresh.doc) as JsonObject, paths));
            if (body !== "") await this.#putAtomTextPg(pg, ws, id, body);
          }
        }
        continue;
      }
      const [atom] = await pg<{ type: string; doc: string; path: string; urn: string | null }[]>`
        SELECT type, doc, path, urn FROM atom WHERE id = ${id}
      `;
      if (atom && (await this.#indexedPg(pg, atom.path, atom.urn, ws))) {
        const paths = await pathsFor(atom.type);
        const body = paths.length > 0 ? strip(extractText(JSON.parse(atom.doc) as JsonObject, paths)) : "";
        await this.#putAtomTextPg(pg, ws, id, body);
      } else {
        await pg`DELETE FROM atom_text WHERE id = ${id}`;
      }
    }
    if (clear) {
      ws.bodyOps.length = 0;
      ws.freshCreated.clear();
    }
  }

  async #touchesTypesPg(pg: TransactionSQL, parent_id: Id | null, type: string, urn: string | null): Promise<boolean> {
    if (urn === "types") return true;
    if (type !== ATOM_TYPE || parent_id === null) return false;
    const types = await this.#placeByUrnRowPg(pg, "types");
    return types !== null && parent_id === types.id;
  }

  async #searchPathsOfPg(pg: TransactionSQL, typeName: string): Promise<SearchPath[]> {
    const collected: SearchPath[] = [];
    const seenPaths = new Set<string>();
    const seenTypes = new Set<string>();
    let currentName: string | null = typeName;
    for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
      if (seenTypes.has(currentName)) break;
      seenTypes.add(currentName);
      const [row] = await pg<{ urn: string | null; doc: string }[]>`
        SELECT c.urn, c.doc
        FROM atom p
        JOIN atom c ON coalesce(c.parent_id, '') = p.id
        WHERE p.urn = 'types' AND c.type = 'atom.type' AND c.name = ${currentName}
      `;
      if (!row) break;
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

  async #allTypeSearchPathsPg(pg: TransactionSQL): Promise<Map<string, SearchPath[]>> {
    const result = new Map<string, SearchPath[]>();
    const types = await this.#placeByUrnRowPg(pg, "types");
    if (!types) return result;
    const rawByName = new Map<string, { urn: string | null; doc: JsonObject }>();
    let after = "";
    for (;;) {
      const batch = await pg<{ name: string; urn: string | null; doc: string }[]>`
        SELECT name, urn, doc FROM atom
        WHERE coalesce(parent_id, '') = ${types.id} AND type = 'atom.type' AND name > ${after}
        ORDER BY name ASC
        LIMIT ${PAGE_LIMIT}
      `;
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

  async #pendingSweepTypesPg(pg: TransactionSQL): Promise<{ type: string; paths: SearchPath[]; fingerprint: string }[]> {
    const current = await this.#allTypeSearchPathsPg(pg);
    const stored = new Map<string, string>();
    let after = "";
    for (;;) {
      const batch = await pg<{ type: string; fingerprint: string }[]>`
        SELECT type, fingerprint FROM type_search WHERE type > ${after} ORDER BY type ASC LIMIT ${PAGE_LIMIT}
      `;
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
      const keptFp = stored.get(name) ?? "";
      if (fp !== keptFp) pending.push({ type: name, paths, fingerprint: fp });
    }
    return pending;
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
          created_at, updated_at, created_by, updated_by, created_via, updated_via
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
          ${pg.array(rows.map(r => r.updated_via ?? null), "TEXT")}::text[]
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
            revision = ${r.revision}, updated_at = ${r.updated_at}, updated_by = ${r.updated_by}, updated_via = ${r.updated_via ?? null}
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
            INSERT INTO atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via)
            VALUES (
              ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${key}, ${row.type}, ${row.system},
              ${row.doc}, ${row.config}, ${row.urn}, ${row.revision},
              ${row.created_at}, ${row.updated_at}, ${row.created_by}, ${row.updated_by}, ${row.created_via ?? null}, ${row.updated_via ?? null}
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
            INSERT INTO atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via)
            VALUES (
              ${row.id}, ${row.parent_id}, ${row.path}, ${row.name}, ${key}, ${row.type}, ${row.system},
              ${row.doc}, ${row.config}, ${row.urn}, ${row.revision},
              ${row.created_at}, ${row.updated_at}, ${row.created_by}, ${row.updated_by}, ${row.created_via ?? null}, ${row.updated_via ?? null}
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

  async #settleNames(said: readonly string[] | undefined): Promise<void> {
    const storedFrom = async (conn: SQL | TransactionSQL): Promise<NameIndex | null> => {
      const [row] = await conn<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
      return row ? (JSON.parse(row.value) as NameIndex) : null;
    };
    const foldersOf = (now: NameIndex | string[] | null): string[] | undefined => (Array.isArray(now) ? now : now?.folders);
    const want = (now: NameIndex | null): NameIndex => ({
      folders: said === undefined ? (foldersOf(now) ?? []) : [...new Set(said)].sort(),
      fold: FOLDING,
    });
    const same = (a: NameIndex | null, b: NameIndex) => a !== null && JSON.stringify(a.folders) === JSON.stringify(b.folders) && a.fold === b.fold;

    let before: NameIndex | null;
    try {
      before = await storedFrom(this.#sql);
    } catch (error) {
      throw nameOf(error, "postgres");
    }
    this.#unindexed = want(before).folders;
    if (same(before, want(before))) return;

    await this.transaction(async () => {
      const ctx = this.#als.getStore()!;
      const now = await storedFrom(ctx.pg);
      const next = want(now);
      this.#unindexed = next.folders;
      if (same(now, next)) return;
      await this.#rebuildSearchIndexesPg(ctx.pg, ctx.writeState!, next.folders);
    });
  }

  async #rebuildSearchIndexesPg(pg: TransactionSQL, ws: PgWriteState, folders: readonly string[]): Promise<void> {
    const next: NameIndex = { folders: [...new Set(folders)].sort(), fold: FOLDING };
    this.#unindexed = next.folders;
    this.#listRead = { text: null, list: next.folders };
    ws.listedFolders = next.folders;
    await pg`
      INSERT INTO store (name, value) VALUES ('name_index', ${JSON.stringify(next)})
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
    await pg`DELETE FROM name_key`;
    await pg`DELETE FROM name_del`;
    await pg`DELETE FROM name_text`;
    await pg`DELETE FROM atom_text`;
    await pg`DELETE FROM type_search`;

    const pathsByType = await this.#allTypeSearchPathsPg(pg);
    for (const [typeName, paths] of pathsByType) {
      const fp = fingerprintOfPaths(paths);
      if (fp !== "") {
        await pg`
          INSERT INTO type_search (type, fingerprint) VALUES (${typeName}, ${fp})
          ON CONFLICT (type) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
        `;
      }
    }

    // Resolve unindexed folder paths ONCE before scanning (zero per-row RTTs inside STORE_WRITE_LOCK).
    const unindexedUrns = next.folders;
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
        if (isAtOrUnder(path, p)) return false;
      }
      return true;
    };

    // Bounded batch buffers matching `importRows` (never pushing to `ws.textOps` / `ws.bodyOps`).
    const BATCH_TUPLES = 10_000;
    const BATCH_TEXT_ROWS = 1_500;
    const BATCH_NAME_BYTES = 4 * 1024 * 1024;
    const BATCH_BODY_BYTES = 8 * 1024 * 1024;
    const CURSOR_FETCH = 200;

    let kWords: number[] = [];
    let kKeys: string[] = [];
    let kIds: string[] = [];
    let dDels: string[] = [];
    let dIds: string[] = [];
    let nameTextBatch: Array<{ id: string; name: string; plain: string; name_trgm: string[]; plain_trgm: string[] }> = [];
    let nameTextBytes = 0;
    let bodyTextBatch: Array<{ id: string; seq: number; tokens: string[] }> = [];
    let bodyTextBytes = 0;
    let textSeq = 0;

    const flushKeys = async (): Promise<void> => {
      if (kIds.length === 0) return;
      await pg`
        INSERT INTO name_key (word, key, id)
        SELECT w, k, i
        FROM UNNEST(${pg.array(kWords, "INT2")}::smallint[], ${pg.array(kKeys, "TEXT")}::text[], ${pg.array(kIds, "TEXT")}::text[]) AS t(w, k, i)
        ON CONFLICT DO NOTHING
      `;
      kWords = [];
      kKeys = [];
      kIds = [];
    };
    const flushDels = async (): Promise<void> => {
      if (dIds.length === 0) return;
      await pg`
        INSERT INTO name_del (del, id)
        SELECT d, i
        FROM UNNEST(${pg.array(dDels, "TEXT")}::text[], ${pg.array(dIds, "TEXT")}::text[]) AS t(d, i)
        ON CONFLICT DO NOTHING
      `;
      dDels = [];
      dIds = [];
    };
    const flushNameTexts = async (): Promise<void> => {
      if (nameTextBatch.length === 0) return;
      await pg`
        INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
        SELECT x.id, x.name, x.plain, x.name_trgm, x.plain_trgm
        FROM jsonb_to_recordset(CAST(${JSON.stringify(nameTextBatch)} AS text)::jsonb)
          AS x(id text, name text, plain text, name_trgm text[], plain_trgm text[])
      `;
      nameTextBatch = [];
      nameTextBytes = 0;
    };
    const flushBodyTexts = async (): Promise<void> => {
      if (bodyTextBatch.length === 0) return;
      await pg`
        INSERT INTO atom_text (id, seq, tsv)
        SELECT x.id, x.seq, array_to_tsvector(x.tokens)
        FROM jsonb_to_recordset(CAST(${JSON.stringify(bodyTextBatch)} AS text)::jsonb)
          AS x(id text, seq bigint, tokens text[])
      `;
      bodyTextBatch = [];
      bodyTextBytes = 0;
    };

    // Single-pass oldest-first cursor so `atom_text.seq` matches SR5/SR7 last-written order without O(N^2) keyset rescans.
    // `LEFT JOIN type_search` omits `a.doc` for non-searchable types.
    await pg.unsafe(`
      DECLARE _rb_atoms NO SCROLL CURSOR FOR
      SELECT a.id, a.path, a.name, a.type,
             CASE WHEN ts.type IS NOT NULL THEN a.doc ELSE NULL END AS doc,
             a.urn
      FROM atom a
      LEFT JOIN type_search ts ON ts.type = a.type
      ORDER BY a.updated_at ASC, a.id ASC
    `);
    try {
      for (;;) {
        const batch = (await pg.unsafe(`FETCH ${CURSOR_FETCH} FROM _rb_atoms`)) as Array<{
          id: string;
          path: string;
          name: string;
          type: string;
          doc: string | null;
          urn: string | null;
        }>;
        if (batch.length === 0) break;
        for (const row of batch) {
          if (!isIndexedBulk(row.path, row.urn)) continue;
          for (const [w, k] of this.#keysOf(row.name)) {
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
          const nameTrgm = trigramsOf(folded);
          const plainTrgm = trigramsOf(plain);
          nameTextBatch.push({
            id: row.id,
            name: folded,
            plain,
            name_trgm: nameTrgm,
            plain_trgm: plainTrgm,
          });
          nameTextBytes += row.id.length + folded.length + plain.length + nameTrgm.length * 4 + plainTrgm.length * 4 + 32;
          if (nameTextBatch.length >= BATCH_TEXT_ROWS || nameTextBytes >= BATCH_NAME_BYTES) {
            await flushNameTexts();
          }
          if (row.doc !== null) {
            const paths = pathsByType.get(row.type);
            if (paths && paths.length > 0) {
              const body = strip(extractText(JSON.parse(row.doc) as JsonObject, paths));
              if (body.length > 0) {
                const tokens = pgTokensOf(body);
                if (tokens.length > 0) {
                  textSeq++;
                  bodyTextBatch.push({ id: row.id, seq: textSeq, tokens });
                  for (const tok of tokens) bodyTextBytes += tok.length + 3;
                  if (bodyTextBatch.length >= BATCH_TEXT_ROWS || bodyTextBytes >= BATCH_BODY_BYTES) {
                    await flushBodyTexts();
                  }
                }
              }
            }
          }
        }
        if (batch.length < CURSOR_FETCH) break;
      }
    } finally {
      try {
        await pg.unsafe(`CLOSE _rb_atoms`);
      } catch {
        // Ignore close error if the transaction aborted so the original error is never masked.
      }
    }

    await flushKeys();
    await flushDels();
    await flushNameTexts();
    await flushBodyTexts();
    await pg`
      INSERT INTO store (name, value) VALUES ('text_seq', ${String(textSeq)})
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
    `;
    ws.textSeq = textSeq;
    ws.textSeqDirty = false;
    ws.textOps.length = 0;
    ws.bodyOps.length = 0;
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

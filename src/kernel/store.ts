// The store in a file (or in memory). See
// .justai/expert/contract/the-store-and-its-upgrades.md for the rules it keeps.

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AtomError, DEPTH_LIMIT, DOC_LIMIT, GRANT_LIMIT, GROUP_GRANTS_LIMIT, NAME_LIMIT } from "../../contract/model";
import { unopened } from "./failures";
import { SORTING } from "./fold";
import { newKey } from "./mark";
import { readConfig, readDoc } from "./rules";
import { sortKey } from "../shared/sort-key";
import { extractFrontmatterTagsFromDocJson, markdownTypesFromTypeRows } from "./tags";
import { SWEEP_TEXT_BYTES } from "./text";

/** The format of the store this Atom writes. ST4. */
export const FORMAT = 20;

/**
 * ST5, ST7. The steps from one format to the next, by the format they lead to. A step is
 * never changed once it is on `main`: a test keeps the fingerprint of each. A new format
 * is a new entry.
 */
export const STEPS: Record<number, string[]> = {
  1: [
    // name, type and system repeat what the doc says, so that they can be found and
    // ordered without reading the doc. The kernel writes them with every doc. ST2, ST3.
    `create table atom (
       id          text primary key,
       parent_id   text,
       path        text not null,
       name        text not null,
       type        text not null,
       system      integer not null,
       doc         text not null,
       config      text,
       urn         text,
       created_at  text not null,
       updated_at  text not null,
       created_by  text,
       updated_by  text
     ) strict`,
  ],
  2: [
    // R12: an atom counts its changes. What was there has been written once, as far as anyone can say.
    `alter table atom add column revision integer not null default 1`,
    // R11: a urn names one atom. Format 1 let several atoms carry one urn and found the
    // one made first; that one keeps it, and the others, which could not be found by it, lose it.
    `update atom set urn = null
     where urn is not null and rowid not in (select min(rowid) from atom where urn is not null group by urn)`,
    // What the store has to know about itself. Not atoms: nothing here is anybody's content.
    `create table store (name text primary key, value text not null) strict`,
  ],
  3: [
    // C1, C9: what changed. One row for each operation that held, written by the kernel in
    // the transaction of the operation. Its number is the key of the table, so that it is
    // the store's own order of the rows and stays when the store is packed (C5). What an
    // atom holds is not here (C2). A store that is brought here begins with none.
    `create table change (
       number       integer primary key,
       kind         text not null,
       id           text not null,
       parent_id    text,
       path         text not null,
       name         text not null,
       type         text not null,
       revision     integer not null,
       at           text not null,
       by           text,
       from_parent  text,
       from_path    text,
       was_name     text,
       was_type     text,
       atoms        integer
     ) strict`,
  ],
  4: [
    // SC12: what finds an atom by its name. The kernel writes it, in the transaction that
    // writes the name, from the name folded as SC9 says; an Atom of format 3 would write names
    // without it, and so this is a format and not something made at open (ST3, ST12). Nothing
    // here is a path or a doc: a move writes nothing to it. A store brought here has it empty,
    // and the kernel builds it when it opens the store (`name_index` in `store` says for which
    // folders it was built, and is not there until it is).
    //
    // The folded name (word 0), and what follows each start of a word in it (word 1), in an
    // order a prefix is read from.
    // One tree: what a prefix is read from is its key; a row is found again from the name it was made of.
    `create table name_key (
       word  integer not null,
       key   text not null,
       id    text not null,
       primary key (word, key, id)
     ) strict, without rowid`,
    // The name in SQLite's full-text index, by trigrams: what holds three characters anywhere.
    // It keeps its own copy of the name, so that SQLite 3.34 and later can hold it.
    `create virtual table name_text using fts5(name, id unindexed, tokenize = 'trigram')`,
    // The row of an atom's name in name_text: the atom table has no number of its own that lasts.
    `create table name_row (
       id   text primary key,
       row  integer not null
     ) strict, without rowid`,
  ],
  5: [
    // SC12, SC13: the full-text table keeps no copy of the names, and a row goes without its
    // name read back (contentless_delete, SQLite 3.43+: macOS 26 ships 3.51+ and Bun brings its own on Linux). The
    // atom of a row is found by name_row. It is built anew when the store is opened: name_index
    // goes, and the kernel builds the index again from the names.
    `drop table name_text`,
    `create virtual table name_text using fts5(name, content = '', contentless_delete = 1, tokenize = 'trigram')`,
    `delete from name_row`,
    `delete from store where name = 'name_index'`,
  ],
  6: [
    // SC9: the folding of names composes a text first (NFC) and takes Turkish's I, ı, İ and i as
    // one. A change of the folding is a format: an Atom of the folding before, with the store
    // open, would write keys folded its way into an index built this way; ST12 stops it. The index
    // is built anew when the store is opened.
    `delete from store where name = 'name_index'`,
  ],
  7: [
    // VT13, SC12: `vault` joins the secret folders kept out of the index of names. Bringing a store
    // to format 7 stops an older Atom from serving `vault` as plain atoms or rebuilding the index
    // with it (ST12). The index is built anew when the store is opened.
    `delete from store where name = 'name_index'`,
  ],
  8: [
    // SR1, SR2, SR5, SR10: accent-stripped name keys and trigrams (SR1), deletion keys for
    // one-edit typo tolerance (SR2), word index of atoms' text (SR5) with its row map, and
    // per-type search-path fingerprints for sweeps. Everything is built anew when the store is
    // opened (`name_index` goes); an Atom of format 7 stops (ST12).
    `drop table name_text`,
    `create virtual table name_text using fts5(name, plain, content = '', contentless_delete = 1, tokenize = 'trigram')`,
    `delete from name_row`,
    `update store set value = json_set(case when json_type(value) = 'array' then json_object('folders', json(value)) else value end, '$.fold', '') where name = 'name_index'`,
    `create table name_del (
       del  text not null,
       id   text not null,
       primary key (del, id)
     ) strict, without rowid`,
    `create virtual table atom_text using fts5(body, content = '', contentless_delete = 1, prefix = '3', tokenize = "unicode61 remove_diacritics 0 categories 'L* N* Co M*'")`,
    `create table atom_text_row (
       id   text primary key,
       row  integer not null
     ) strict, without rowid`,
    `create table type_search (
       type         text primary key,
       fingerprint  text not null
     ) strict, without rowid`,
  ],
  9: [
    // OW9, SU8, W17: `system/recoveries` joins the kept seed folders. Bringing a store to format 9
    // stops an older Atom from letting plain atom requests edit or remove recovery marks (ST12).
  ],
  10: [
    // AG12, C2, C3: an agent writes for its owner. An atom names the owner as who made it and who
    // changed it last (R1, R10) and the agent beside them; a change names the agent as `by`, the
    // owner it acted for, and who allowed it where its call was held. What was written before
    // was written by no agent: the new columns are empty. An Atom of format 9 would write atoms
    // and changes without them, and serve `agents` and `held` as plain atoms (W14): ST12 stops it.
    // (SC12: a server that keeps them out of the index of names says so, and the index is built anew.)
    `alter table atom add column created_via text`,
    `alter table atom add column updated_via text`,
    `alter table change add column for_user text`,
    `alter table change add column allowed_by text`,
  ],
  11: [
    // AG13: operational per-agent change history (with replaced doc/config/urn for put-back,
    // 30-day retention, 256 MiB / 10,000 changes per owner) and approximate daily read counts,
    // kept beside the atoms apart from `change` (C1, C6) and outside ST8 exports. An Atom of
    // format 10 would let agents write without recording undo history or enforcing the cap (ST12).
    `create table agent_trail (
       seq          integer primary key autoincrement,
       owner_id     text not null,
       agent_id     text not null,
       atom_id      text not null,
       kind         text not null,
       at_ms        integer not null,
       at           text not null,
       allowed_by   text,
       revision     integer not null,
       name         text not null,
       type         text not null,
       parent_id    text,
       from_parent  text,
       atoms        integer,
       was_doc      text,
       was_config   text,
       was_urn      text,
       bytes        integer not null
     ) strict`,
    `create index agent_trail_ix_owner_at on agent_trail (owner_id, at_ms)`,
    `create index agent_trail_ix_agent_seq on agent_trail (agent_id, seq desc)`,
    `create index agent_trail_ix_agent_atom_rev on agent_trail (agent_id, atom_id, revision)`,
    `create table agent_reads (
       agent_id  text not null,
       owner_id  text not null,
       day       text not null,
       count     integer not null,
       primary key (agent_id, day)
     ) strict, without rowid`,
    `create index agent_reads_ix_owner_day on agent_reads (owner_id, day)`,
  ],
  12: [
    // FL9, ST3, ST12: the closed 5-URN `type/atom.file*` allowlist gains `search: true` text and
    // bounded markdown frontmatter indexing in `atom_text`. An Atom of format 11 hard-codes all
    // `type/*` URNs as non-searchable and would wipe `atom.file*` rows from `atom_text` and thrash
    // `type_search` sweeps; ST12 stops it from opening a format-12 store.
  ],
  13: [
    // FL10, FL14, SU8, ST12, W17: `registry/avioos` joins W17's KEPT set and reserves `@avioos`
    // (and look-alikes) for Atom's built-in apps. An Atom of format 12 would let HTTP registry or
    // flow requests write under `@avioos`; ST12 stops it from opening a format-13 store.
  ],
  14: [
    // #297: operational tables for drafts, recently opened atoms, and the Bin (non-atoms, excluded
    // from ST8 exports/snapshots, included in upgrade copies). An Atom of format 13 would delete
    // permanently without the Bin or ignore drafts/opened; ST12 stops it from opening format 14.
    `create table draft (
       user_id   text not null,
       atom_id   text not null,
       app       text not null,
       revision  integer not null,
       text      text not null,
       at        integer not null,
       primary key (user_id, atom_id, app)
     ) strict`,
    `create index draft_ix_user_at on draft (user_id, at)`,
    `create index draft_ix_atom on draft (atom_id)`,
    `create table opened (
       user_id   text not null,
       atom_id   text not null,
       at        integer not null,
       primary key (user_id, atom_id)
     ) strict, without rowid`,
    `create index opened_ix_user_at on opened (user_id, at desc)`,
    `create index opened_ix_atom on opened (atom_id)`,
    `create table bin (
       id             text primary key,
       owner_id       text,
       was_owner      text,
       by             text,
       by_via         text,
       by_allowed_by  text,
       from_parent    text,
       name           text not null,
       root_id        text not null,
       root_type      text not null,
       at             integer not null,
       atoms          integer not null,
       bytes          integer not null,
       share_count    integer not null
     ) strict`,
    `create index bin_ix_owner_at on bin (coalesce(owner_id, ''), at desc, id desc)`,
    `create index bin_ix_at on bin (at, id)`,
    `create table bin_atom (
       bin_id       text not null,
       id           text not null,
       parent_id    text,
       path         text not null,
       name         text not null,
       type         text not null,
       system       integer not null,
       doc          text not null,
       config       text,
       urn          text,
       revision     integer not null,
       created_at   text not null,
       updated_at   text not null,
       created_by   text,
       updated_by   text,
       created_via  text,
       updated_via  text,
       primary key (bin_id, id)
     ) strict`,
    `create index bin_atom_ix_path on bin_atom (bin_id, path)`,
    `create table bin_grant (
       bin_id        text not null,
       atom_id       text not null,
       kind          text not null,
       principal_id  text not null,
       role_id       text not null
     ) strict`,
    `create index bin_grant_ix_bin_atom on bin_grant (bin_id, atom_id)`,
  ],
  15: [
    // #297: nullable text-hash base on drafts (`doc.sha256` for files, or null) so renames,
    // moves, and config edits do not falsely trigger a text conflict. An Atom of format 14
    // does not know `draft.base`; ST12 stops it from opening a format-15 store.
    `alter table draft add column base text`,
  ],
  16: [
    // #309 (H14, ST19): natural, case- and accent-folded sort key kept beside `name` and indexed
    // by `(coalesce(parent_id, ''), sort_key, name)`. Backfilled in batches inside the upgrade
    // transaction via `PLAN.after[16]` (`backfillSortKeysSqlite`).
    `alter table atom add column sort_key text not null default ''`,
  ],
  17: [
    // GR1–GR3 (Format 17): internal nullable `text_by` and `text_via` recording who last wrote
    // `doc.text`, plus WITHOUT ROWID tables for edges, pending links, wake cursors, and Bin link
    // anchors. No table backfill during upgrade (nullable columns + empty tables only).
    `alter table atom add column text_by text`,
    `alter table atom add column text_via text`,
    `alter table bin_atom add column text_by text`,
    `alter table bin_atom add column text_via text`,
    `create table atom_edge (
       from_id    text not null,
       kind       text not null,
       anchor_key text not null,
       to_id      text not null,
       weight     real not null default 1.0 check (weight > 0),
       check (from_id != to_id),
       primary key (from_id, kind, anchor_key, to_id)
     ) without rowid, strict`,
    `create table atom_link_pending (
       from_id text not null,
       key     text not null,
       primary key (from_id, key)
     ) without rowid, strict`,
    `create table link_wake (
       key           text not null,
       atom_id       text not null,
       by            text,
       by_via        text,
       by_token      text,
       after_from_id text not null default '',
       primary key (key, atom_id)
     ) without rowid, strict`,
    `create table bin_link (
       bin_id  text not null,
       from_id text not null,
       key     text not null,
       to_id   text not null,
       primary key (bin_id, from_id, key, to_id)
     ) without rowid, strict`,
    // GR1, GR4: reverse edge lookup (backlinks / related), plus single-target invariant for `'link'`.
    `create index atom_edge_ix_to on atom_edge (to_id, kind, from_id, anchor_key)`,
    `create unique index atom_edge_ix_link_one on atom_edge (from_id, anchor_key) where kind = 'link'`,
    // GR2: reverse lookup of waiting links by folded target key, and delete lookup on `link_wake`.
    `create index atom_link_pending_ix_key on atom_link_pending (key, from_id)`,
    `create index link_wake_ix_atom on link_wake (atom_id)`,
  ],
  18: [
    // GR1–GR3 (Format 18): write-time link/ref/trigger edges, Bin link anchors (including pending
    // links as `to_id = ''`), and delete/kept-out demotion. Empty SQL step so Format-17 Atoms stop (ST12).
  ],
  19: [
    // SM6, SM7, SM8b, SM9, SM10 (Format 19): derived vector storage (excluded from ST8 exports).
    // `atom_vec` uses a normal ROWID table (NOT WITHOUT ROWID) so large packed vector blobs stay
    // on lean B-tree leaves (~1,114 B/row 768-d, ~1,460 B/row 1024-d, zero overflow at 4 KiB pages).
    `create table atom_vec (
       atom_id      text not null,
       chunk_no     integer not null check (chunk_no >= 0 and chunk_no <= 65535),
       gen          integer not null check (gen >= 0),
       kind         text not null check (kind in ('passage', 'question')),
       path_key     text not null check (length(path_key) > 0),
       start_u16    integer not null check (start_u16 >= 0),
       end_u16      integer not null check (end_u16 >= start_u16),
       heading_u16  integer not null check (heading_u16 >= -1),
       vec          blob not null check (length(vec) >= 5),
       content_hash blob not null check (length(content_hash) = 32),
       input_hash   blob not null check (length(input_hash) = 32),
       primary key (atom_id, chunk_no)
     ) strict`,
    `create table vec_state (
       atom_id text not null primary key,
       seq     integer not null check (seq >= 1),
       gen     integer not null check (gen >= 0),
       rows    integer not null check (rows >= 0)
     ) without rowid, strict`,
    `create table vec_queue (
       atom_id    text not null primary key,
       updated_at integer not null check (updated_at >= 0),
       token      text not null,
       attempts   integer not null default 0 check (attempts >= 0),
       retry_at   integer not null default 0 check (retry_at >= 0)
     ) without rowid, strict`,
    // SM9, SM10: old-gen bounded drains and keyset first-load slices.
    `create index atom_vec_ix_gen on atom_vec (gen, atom_id, chunk_no)`,
    // SM6: unique per atom across all rows (no `gen` column); duplicate passages inside one note share one row.
    `create unique index atom_vec_ix_input on atom_vec (atom_id, kind, input_hash)`,
    // SM10: keyset replica catch-up and `rows = 0` floor pruning.
    `create unique index vec_state_ix_seq on vec_state (seq)`,
    // SM8b: newest-first queue claiming order.
    `create index vec_queue_ix_order on vec_queue (updated_at desc, atom_id)`,
  ],
  20: [
    // GR8 (Format 20): derived frontmatter/agent/suggested tag index (excluded from ST8 exports),
    // plus partial unique indexes completing GR9 ('quote') and GR10 ('supersedes') in one format step.
    `create table atom_tag (
       atom_id text not null,
       tag_key text not null check (length(cast(tag_key as blob)) > 0 and length(cast(tag_key as blob)) <= 64),
       display text not null check (length(cast(display as blob)) > 0 and length(cast(display as blob)) <= 64),
       source  text not null default 'frontmatter' check (source in ('frontmatter', 'agent', 'suggested')),
       primary key (atom_id, tag_key, source)
     ) without rowid, strict`,
    `create index atom_tag_ix_key on atom_tag (tag_key, atom_id, source, display)`,
    `create unique index atom_edge_ix_quote_one on atom_edge (from_id, anchor_key) where kind = 'quote'`,
    `create unique index atom_edge_ix_supersedes_one on atom_edge (from_id, anchor_key) where kind = 'supersedes'`,
  ],
};

/**
 * ST3. What is derived from the atoms: made when a store is opened and it is missing.
 * Changing this list is not a migration. Every name starts with `atom_ix_`; an index that
 * changes gets a new name, and its old name goes to RETIRED.
 */
const DERIVED: Record<string, string> = {
  // H2, H13: one name among the children of one parent; the roots count as children of ''.
  // Also gives their names alone in UTF-8 byte order without reading a doc (H20).
  atom_ix_sibling: `create unique index atom_ix_sibling on atom (coalesce(parent_id, ''), name)`,
  // H14 (#309): natural, case- and accent-folded order of children under one parent (format 16+).
  atom_ix_order: `create index atom_ix_order on atom (coalesce(parent_id, ''), sort_key, name)`,
  // H6, H7, H12, H16: an atom and everything below it is a range of paths.
  atom_ix_path: `create unique index atom_ix_path on atom (path)`,
  // R8, R11: a urn names one atom.
  atom_ix_urn_one: `create unique index atom_ix_urn_one on atom (urn) where urn is not null`,
  // P3, P13: the children of one parent that are of one type, such as the grants to groups in a grant list.
  atom_ix_kind: `create index atom_ix_kind on atom (coalesce(parent_id, ''), type, name)`,
  // SR5: the atoms of one type in the order they were changed, oldest first, for sweeping the word table.
  atom_ix_type_at: `create index atom_ix_type_at on atom (type, updated_at, id)`,
  // GR8 (ST3): index-only keyset scan by `(type, id)` for bounded visible-note counting in Related.
  atom_ix_type_id: `create index atom_ix_type_id on atom (type, id)`,
  // SC9: the atom of a row of the full-text table, which keeps none of its own.
  atom_ix_name_row: `create index atom_ix_name_row on name_row (row, id)`,
  // SR5, SR7: the atom of a row of the word table, read newest row first.
  atom_ix_text_row: `create index atom_ix_text_row on atom_text_row (row, id)`,
  // GR2 (d4), ST3: partial index for daily round skipping Bin-reclaimable incoming anchors (`to_id <> ''`).
  atom_ix_bin_link_from_key: `create index atom_ix_bin_link_from_key on bin_link (from_id, key) where to_id <> ''`,
};

/**
 * ST3. Indexes that an earlier Atom made and this one has no use for. They are dropped.
 * An index that is in neither list is left alone: it is of an Atom this one does not know,
 * which may have the store open.
 */
const RETIRED = ["atom_ix_urn", "atom_ix_type"];

/**
 * ST16. What this Atom needs of a store that an earlier one wrote, before it brings it to
 * its format: the limits it keeps and relies on, which the Atom of format 1 did not have.
 * Each is a question that finds one atom that is in the way; the upgrade is then refused,
 * with the store as it was. `until` is the last format whose Atom did not keep the limit:
 * a store of a later format cannot hold what breaks it, and is not asked.
 *
 * Each question reads the table once, however many atoms and lists there are: the upgrade
 * holds the store while it asks. What is asked of the docs themselves comes after these,
 * in `unfit`, so that no doc is read that is larger than a doc can be.
 */
const bytes = (column: string) => `length(cast(coalesce(${column}, '') as blob))`;
const one = (where: string) => `select id from atom where ${where} limit 1`;
/** The ids Atom gives are this long (`newId`); a path, and so the mark of a subtree, is measured by it. */
const ID_BYTES = 12;
export const NEEDS: { until: number; what: string; find: string }[] = [
  { until: 1, what: `an id of more than ${ID_BYTES} bytes, or with a slash in it`, find: one(`${bytes("id")} > ${ID_BYTES} or instr(id, '/') > 0`) },
  {
    until: 1,
    what: "an atom whose path is not the path of its parent and its own id",
    find: `select child.id as id from atom child left join atom parent on parent.id = child.parent_id
           where child.path <> case when child.parent_id is null then child.id else parent.path || '/' || child.id end
              or (child.parent_id is not null and parent.id is null) limit 1`,
  },
  {
    until: 1,
    what: `a name, a type or a urn of more than ${NAME_LIMIT} bytes, or a urn that is empty`,
    find: one(`${bytes("name")} > ${NAME_LIMIT} or ${bytes("type")} > ${NAME_LIMIT} or ${bytes("urn")} > ${NAME_LIMIT} or urn = ''`),
  },
  { until: 1, what: `a doc or a config of more than ${DOC_LIMIT} bytes`, find: one(`${bytes("doc")} > ${DOC_LIMIT} or ${bytes("config")} > ${DOC_LIMIT}`) },
  { until: 1, what: `an atom below level ${DEPTH_LIMIT}`, find: one(`length(path) - length(replace(path, '/', '')) >= ${DEPTH_LIMIT}`) },
  {
    until: 1,
    what: `a grant list with more than ${GROUP_GRANTS_LIMIT} grants to groups`,
    find: `select list.id as id from atom grant_ join atom list on list.id = grant_.parent_id
           where grant_.type = 'atom.rbac.group' and list.type = 'atom.rbac'
           group by list.id having count(*) > ${GROUP_GRANTS_LIMIT} limit 1`,
  },
  { until: 1, what: `a grant of more than ${GRANT_LIMIT} bytes`, find: one(`type in ('atom.rbac.user', 'atom.rbac.group') and ${bytes("doc")} > ${GRANT_LIMIT}`) },
];

/** The last format whose Atom took docs that this one would not. */
const DOCS_UNTIL = 1;

/**
 * ST16. The first atom whose doc or config this Atom would not have taken, or whose name,
 * type or system mark is not what its doc says: read the way the kernel reads a doc, not the way the
 * store's own reader of JSON would, which differs from it (in a doc that says a name
 * twice, for one). One pass over the atoms.
 */
function unfit(db: Database): { id: string; what: string } | null {
  type Kept = { id: string; name: string; type: string; system: number; doc: string; config: string | null };
  const rows = db.query("select id, name, type, system, doc, config from atom").iterate() as Iterable<Kept>;
  for (const row of rows) {
    try {
      const said = readDoc(JSON.parse(row.doc));
      if (said.name !== row.name || said.type !== row.type || said.system !== (row.system === 1)) {
        return { id: row.id, what: "a name, a type or a system mark that is not what the doc says" };
      }
      if (row.config !== null && readConfig(JSON.parse(row.config)) === null) return { id: row.id, what: "a config that is not an object" };
    } catch (error) {
      const why = error instanceof AtomError ? error.code : "not JSON";
      return { id: row.id, what: `a doc or a config that this Atom does not take (${why})` };
    }
  }
  return null;
}

/** What a store is brought to when it is opened. The tests open a store with a later plan. */
export interface Plan {
  format: number;
  steps: Record<number, string[]>;
  /** ST5, ST19: per-format JS backfill hooks run inside the same upgrade transaction right after `steps[format]`. */
  after?: Record<number, (db: Database) => void>;
  /** C6: how many changes the record keeps. For the tests alone: every Atom on a store keeps as many. */
  kept?: number;
}

/**
 * ST5, ST19 (#309): recomputes `atom.sort_key` for every row in bounded `rowid` batches without
 * holding all names in memory, then stamps `store['sorting'] = SORTING`. Runs inside the caller's
 * immediate write transaction.
 */
export function backfillSortKeysSqlite(db: Database, batchSize = 2_000): void {
  const read = db.prepare<{ rowid: number; name: string; sort_key: string | null }, [number, number]>(
    "select rowid, name, sort_key from atom where rowid > ?1 order by rowid limit ?2",
  );
  const write = db.prepare<unknown, [string, number]>(
    "update atom set sort_key = ?1 where rowid = ?2 and sort_key is not ?1",
  );
  let lastRowid = 0;
  for (;;) {
    const batch = read.all(lastRowid, batchSize);
    if (batch.length === 0) break;
    for (const row of batch) {
      const key = sortKey(row.name);
      if (key !== row.sort_key) write.run(key, row.rowid);
      lastRowid = row.rowid;
    }
    if (batch.length < batchSize) break;
  }
  db.prepare("insert into store (name, value) values ('sorting', ?1) on conflict (name) do update set value = excluded.value").run(SORTING);
}

function unindexedFoldersFromStoreValue(raw: string | undefined): string[] {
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
 * capping loaded `doc` bytes per sub-batch at `SWEEP_TEXT_BYTES`) inside the upgrade transaction.
 */
export function backfillTagsSqlite(db: Database, batchSize = 200): void {
  const typesRoot = db.prepare<{ id: string }, []>("select id from atom where urn = 'types'").get();
  const typeRows = typesRoot
    ? db
        .prepare<{ name: string; doc: string }, [string]>(
          "select name, doc from atom where parent_id = ?1 and type = 'atom.type'",
        )
        .all(typesRoot.id)
    : [];
  const markdownTypes = markdownTypesFromTypeRows(typeRows);
  const nameIndexRow = db.prepare<{ value: string }, []>("select value from store where name = 'name_index'").get();
  const folderUrns = unindexedFoldersFromStoreValue(nameIndexRow?.value);
  const unindexedPaths: string[] = [];
  if (folderUrns.length > 0) {
    const byUrn = db.prepare<{ path: string }, [string]>("select path from atom where urn = ?1");
    for (const urn of folderUrns) {
      const row = byUrn.get(urn);
      if (row) unindexedPaths.push(row.path);
    }
  }
  const readMeta = db.prepare<
    { id: string; path: string; updated_at: string; doc_bytes: number },
    [string, string, string, number]
  >(
    `select id, path, updated_at, length(cast(doc as blob)) as doc_bytes
     from atom
     where type = ?1 and (updated_at, id) > (?2, ?3) and instr(doc, '"tags"') > 0
     order by updated_at asc, id asc
     limit ?4`,
  );
  const readDocs = db.prepare<{ id: string; doc: string }, [string]>(
    "select id, doc from atom where id in (select value from json_each(?1))",
  );
  const write = db.prepare<unknown, [string, string, string]>(
    "insert or replace into atom_tag (atom_id, tag_key, display, source) values (?1, ?2, ?3, 'frontmatter')",
  );
  const flushIds = (ids: string[]) => {
    if (ids.length === 0) return;
    for (const row of readDocs.all(JSON.stringify(ids))) {
      for (const tag of extractFrontmatterTagsFromDocJson(row.doc)) {
        write.run(row.id, tag.tag_key, tag.display);
      }
    }
  };
  for (const typeName of [...markdownTypes].sort()) {
    let lastAt = "";
    let lastId = "";
    for (;;) {
      const batch = readMeta.all(typeName, lastAt, lastId, batchSize);
      if (batch.length === 0) break;
      let chunkIds: string[] = [];
      let chunkBytes = 0;
      for (const row of batch) {
        lastAt = row.updated_at;
        lastId = row.id;
        if (unindexedPaths.some(p => row.path === p || row.path.startsWith(`${p}/`))) continue;
        if (chunkIds.length > 0 && chunkBytes + row.doc_bytes > SWEEP_TEXT_BYTES) {
          flushIds(chunkIds);
          chunkIds = [];
          chunkBytes = 0;
        }
        chunkIds.push(row.id);
        chunkBytes += row.doc_bytes;
      }
      flushIds(chunkIds);
      if (batch.length < batchSize) break;
    }
  }
}

export const PLAN: Plan = { format: FORMAT, steps: STEPS, after: { 16: backfillSortKeysSqlite, 20: backfillTagsSqlite } };

export interface StoreOptions {
  plan?: Plan;
  /**
   * ST10. `full` (the default): what an operation has answered is on the disk, also when
   * the power goes the moment after. `normal`: the last operations before a loss of power
   * can be lost; the store stays whole.
   */
  durability?: "full" | "normal";
  /**
   * ST11. How long, in milliseconds, an operation waits for another Atom that is writing
   * to the same store. 5,000 when nothing is said; `Infinity` to wait as long as it takes.
   */
  wait?: number;
  /**
   * SC12, for the kernel: the urns of the folders whose atoms are kept out of the index of
   * names (a server's secret folders). The store keeps the list it was built for; an Atom that
   * says another builds it anew. Not said: the list the store has, or none for a new store.
   */
  unindexed?: readonly string[];
  /**
   * CL5 (ST6): explicit operator acknowledgement (`AVIOOS_UPGRADE_COPY=<from-format>`) allowing
   * a forward format upgrade on a non-empty PostgreSQL store from that exact format number.
   */
  upgradeCopy?: number | null;
  /** CL5: seconds to wait for PostgreSQL's `UPGRADE_LOCK_KEY` during startup (1..3600, default 300). */
  upgradeSeconds?: number;
  /** CL1, CL5: PostgreSQL connection pool max size (>= 2; default 10). */
  poolMax?: number;
}

export interface Opened {
  db: Database;
  format: number;
  /** Where the copy went, when opening meant an upgrade of a store in a file. ST6. */
  copy: string | null;
}

const WAIT = 5000;
const LONGEST_WAIT = 2 ** 31 - 1;

/** Opens the store at `file`, or one in memory for `:memory:`, and brings it to the format of the plan. */
export function openStore(file: string, options: StoreOptions = {}): Opened {
  if (typeof file !== "string" || file === "" || file.includes("\u0000")) throw new AtomError("input.invalid", "file: the path of a store, or :memory:");
  if (typeof options !== "object" || options === null || Array.isArray(options)) throw new AtomError("input.invalid", "options: an object, or nothing");
  if (options.durability !== undefined && options.durability !== "full" && options.durability !== "normal") {
    throw new AtomError("input.invalid", "durability: full or normal");
  }
  const plan = options.plan ?? PLAN;
  const wait = waitOf(options.wait);
  const inMemory = file === ":memory:";
  // SC13: what the index of names is made of is there, before anything of the store is looked at or written.
  supported();

  if (!inMemory) {
    try {
      // ST14: a store that is not there yet is made for its owner alone. ST4: one that is
      // there is first looked at without the right to write, and left alone when it is refused.
      if (!made(file)) {
        const found = peek(file, wait);
        if (found > plan.format) throw tooNew(found, plan.format);
      }
    } catch (error) {
      throw unopened(error, file);
    }
  }

  let db: Database;
  try {
    db = new Database(file, { strict: true });
  } catch (error) {
    throw unopened(error, file);
  }

  try {
    db.run(`PRAGMA busy_timeout = ${wait}`);
    const found = formatOf(db);
    if (found > plan.format) throw tooNew(found, plan.format);

    if (!inMemory) patiently(() => db.run("PRAGMA journal_mode = WAL"), wait);
    if (options.durability === "normal") {
      db.run("PRAGMA synchronous = NORMAL");
    } else {
      db.run("PRAGMA synchronous = FULL");
      // Where the system keeps writes back after a sync (macOS), ask it not to.
      db.run("PRAGMA fullfsync = ON");
    }

    const copy = upgrade(db, file, plan, wait, inMemory, options.durability !== "normal");
    settle(db);
    return { db, format: plan.format, copy };
  } catch (error) {
    db.close(true);
    throw unopened(error, file);
  }
}

/**
 * SC13. A SQLite without FTS5, or older than 3.43 and so without its trigram tokenizer or a
 * table that deletes without its content, cannot hold the index of names: asked once in a process, in a store of its own in memory.
 */
let fts: boolean | null = null;
/** For the tests alone: what the probe is taken to have found (null: ask it again). */
export function fullTextFound(found: boolean | null): void {
  fts = found;
}
function supported(): void {
  if (fts === null) {
    const probe = new Database(":memory:");
    try {
      probe.run("create virtual table probe using fts5(name, plain, content = '', contentless_delete = 1, tokenize = 'trigram')");
      probe.run(`create virtual table probe_text using fts5(body, content = '', contentless_delete = 1, prefix = '3', tokenize = "unicode61 remove_diacritics 0 categories 'L* N* Co M*'")`);
      fts = true;
    } catch {
      fts = false;
    } finally {
      probe.close();
    }
  }
  if (!fts) throw new AtomError("store.unsupported", "this SQLite has no full-text index with trigrams and word indexing that deletes without its content (FTS5, SQLite 3.43 or later)");
}

/** ST12: the format of the store as it is now. */
export function formatOf(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

export function tooNew(found: number, read: number): AtomError {
  return new AtomError("store.too_new", `the store has format ${found}; this Atom reads up to ${read}`);
}

/**
 * ST14. Makes the file of a store that is not there yet, so that only its owner can read
 * and write it; the files the store keeps beside it take their mode from it. False when
 * there is a file already: that one keeps the mode it has.
 */
function made(file: string): boolean {
  try {
    closeSync(openSync(file, "wx", 0o600));
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * ST4. The format of the store in a file that is there, found without the right to write,
 * so that a store that turns out to be too new was not written to.
 *
 * A store of Atom is in write-ahead mode from its first page. When it has no log beside
 * it, or an empty one, its first page says all there is to say, and the format is read
 * from the file as it lies: nothing is opened, and nothing is made beside it. That is
 * also the only way to read a store that was copied alone, on a system whose SQLite does
 * not open such a file read-only. When there is a log, the store is asked read-only: it
 * waits for another Atom as a statement does, and when it cannot say what the format is
 * it fails. The store is not opened another way to find out.
 */
export function peek(file: string, wait: number): number {
  const head = headOf(file);
  if (head.length === 0) return 0;
  const writeAhead = head.length === HEAD && head.toString("latin1", 0, MAGIC.length) === MAGIC && head[18] === 2 && head[19] === 2;
  if (writeAhead && (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) === 0) return head.readInt32BE(USER_VERSION_AT);

  const db = new Database(file, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${wait}`);
    return formatOf(db);
  } finally {
    db.close(true);
  }
}

// The first page of an SQLite file begins with these bytes; the two after byte 18 are 2
// for write-ahead mode, and the four at byte 60 are `user_version`. https://sqlite.org/fileformat2.html
const HEAD = 100;
const MAGIC = "SQLite format 3\u0000";
const USER_VERSION_AT = 60;

function headOf(file: string): Buffer {
  const handle = openSync(file, "r");
  try {
    const head = Buffer.alloc(HEAD);
    return head.subarray(0, readSync(handle, head, 0, HEAD, 0));
  } finally {
    closeSync(handle);
  }
}

/**
 * ST5, ST6. Brings the store to the format of the plan, in one transaction: the store is
 * taken first, so that no other Atom can write; then the format is read again, a copy of
 * the store as it is written, and the steps run. Either all of it holds or the store is
 * as it was. Atoms that open an older store at the same moment wait here for the first,
 * and then find nothing left to do.
 */
function upgrade(db: Database, file: string, plan: Plan, wait: number, inMemory: boolean, full: boolean): string | null {
  if (formatOf(db) === plan.format) return null;

  return db
    .transaction((): string | null => {
      const format = formatOf(db);
      if (format > plan.format) throw tooNew(format, plan.format);
      if (format === plan.format) return null;

      // Whoever holds the store is the only one writing a copy: what is left of one was left by an Atom that died.
      if (format > 0 && !inMemory) sweep(file);

      const inTheWay = (what: string, id: string) =>
        new AtomError("store.failed", `the store cannot be brought to format ${plan.format}: it holds ${what} (atom ${id})`);
      for (const need of NEEDS) {
        if (format < 1 || format > need.until) continue;
        const found = db.query(need.find).get() as { id: string } | null;
        if (found) throw inTheWay(need.what, found.id);
      }
      if (format >= 1 && format <= DOCS_UNTIL) {
        const found = unfit(db);
        if (found) throw inTheWay(found.what, found.id);
      }
      const copy = format > 0 && !inMemory ? copyOf(file, format, wait, full) : null;
      for (let next = format + 1; next <= plan.format; next++) {
        for (const step of plan.steps[next] ?? []) db.run(step);
        plan.after?.[next]?.(db);
      }
      db.run(`PRAGMA user_version = ${plan.format}`);
      return copy;
    })
    .immediate();
}

/**
 * ST6. Writes the store as it is next to itself, and says where. It is called by the
 * Atom that holds the store and has not written to it yet, and it reads through a
 * connection of its own: what it copies is the store as it was before the upgrade, and no
 * other Atom can change that meanwhile. A copy of an earlier attempt is replaced.
 *
 * ST14: the copy holds every atom, so it is written inside a folder that only its owner
 * can enter, and is given the mode of the store before it gets its name. ST15: it does
 * not hold the key of the store's marks, which is taken out of it before it gets its name:
 * also the copy of an upgrade that then fails is without it. An Atom that dies while it
 * writes can leave a part that still holds the key, inside that folder; the next upgrade
 * removes it (`sweep`).
 */
function copyOf(file: string, format: number, wait: number, full: boolean): string {
  const copy = `${file}.format-${format}.copy`;
  const folder = dirname(file);

  const part = `${copy}.${Bun.randomUUIDv7()}.part`;
  const written = join(part, "copy");
  try {
    // ST14: a folder that only its owner can enter.
    mkdirSync(part, { mode: 0o700 });
    const reader = new Database(file);
    try {
      reader.run(`PRAGMA busy_timeout = ${wait}`);
      if (full) {
        // ST10: ask for the copy to be put on the disk the way the store is. It is synced again below, by name.
        reader.run("PRAGMA synchronous = FULL");
        reader.run("PRAGMA fullfsync = ON");
      }
      reader.run("VACUUM INTO ?", [written]);
    } finally {
      reader.close(true);
    }
    withoutKey(written);
    chmodSync(written, statSync(file).mode & 0o777);
    synced(written);
    renameSync(written, copy);
    synced(folder);
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
  return copy;
}

/**
 * ST6, ST15. Removes what an Atom that died while it wrote a copy left beside the store:
 * the folder of that copy, which may hold a part that still has the key in it.
 */
function sweep(file: string): void {
  const folder = dirname(file);
  // Exactly the names this store's copies are written under: `<file>.format-<n>.copy.<id>.part`.
  // A store that lies beside this one under a longer name has parts of its own, which are not this one's.
  const own = `${basename(file)}.format-`;
  const rest = /^\d+\.copy\.[^.]+\.part(-journal)?$/;
  for (const name of readdirSync(folder)) {
    if (name.startsWith(own) && rest.test(name.slice(own.length))) rmSync(join(folder, name), { recursive: true, force: true });
  }
}

/**
 * ST15. Takes the key of the marks out of a copy, so that nothing of it stays in the file.
 * An Atom that opens the copy as a store gives it a key of its own.
 */
function withoutKey(copy: string): void {
  const db = new Database(copy);
  try {
    // What is deleted is written over, not only left out.
    db.run("PRAGMA secure_delete = ON");
    if (db.query("select 1 from sqlite_master where type = 'table' and name = 'store'").get() !== null) {
      db.run("delete from store where name = 'mark_key'");
    }
  } finally {
    db.close(true);
  }
}

/**
 * ST3. What the store needs beside its atoms and can make itself: the derived indexes,
 * and the key of its marks. Looked at first, and made with the store held, where it is
 * looked at again: another Atom may have made it in between.
 */
function settle(db: Database): void {
  const hasSortKey = db.query("select 1 from pragma_table_info('atom') where name = 'sort_key'").get() !== null;
  const hasBinLink = db.query("select 1 from sqlite_master where type = 'table' and name = 'bin_link'").get() !== null;
  const missing = () => {
    const present = (db.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%'").all() as { name: string }[]).map(
      row => row.name,
    );
    return {
      make: Object.keys(DERIVED).filter(
        name =>
          !present.includes(name) &&
          (name !== "atom_ix_order" || hasSortKey) &&
          (name !== "atom_ix_bin_link_from_key" || hasBinLink),
      ),
      drop: RETIRED.filter(name => present.includes(name)),
      key: db.query("select 1 from store where name = 'mark_key'").get() === null,
      sorting: hasSortKey && db.query("select 1 from store where name = 'sorting'").get() === null,
    };
  };

  const looked = missing();
  if (looked.make.length === 0 && looked.drop.length === 0 && !looked.key && !looked.sorting) return;
  db.transaction(() => {
    const now = missing();
    for (const name of now.drop) db.run(`drop index ${name}`);
    for (const name of now.make) db.run(DERIVED[name]!);
    // P11: the key the marks of pages are sealed with. Every Atom on this store reads the same marks.
    if (now.key) db.run("insert into store (name, value) values ('mark_key', ?)", [newKey()]);
    // ST19: brand-new empty stores get `sorting` stamped right away (existing rows are settled in Kernel.open).
    if (now.sorting && db.query("select 1 from atom limit 1").get() === null) {
      db.run("insert into store (name, value) values ('sorting', ?)", [SORTING]);
    }
  }).immediate();
}

/** Asks the system to put a file, or a folder's list of names, on the disk. */
function synced(path: string): void {
  const handle = openSync(path, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** ST11. A wait in whole milliseconds that the store accepts. */
function waitOf(wait: number | undefined): number {
  if (wait === undefined) return WAIT;
  if (typeof wait !== "number" || Number.isNaN(wait) || wait < 0) {
    throw new AtomError("input.invalid", "wait: milliseconds, zero or more, or Infinity");
  }
  return Math.min(Math.trunc(wait), LONGEST_WAIT);
}

/**
 * Some settings of the store do not wait for another Atom the way a statement does: they
 * are refused at once. This tries them again for as long as a statement would wait.
 */
function patiently(work: () => void, wait: number): void {
  const until = Date.now() + wait;
  for (;;) {
    try {
      return work();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const busy = typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
      if (!busy || Date.now() >= until) throw error;
      Bun.sleepSync(5);
    }
  }
}

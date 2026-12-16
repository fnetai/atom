// The kernel: atoms, the hierarchy, permissions and the record of what changed, on a store
// in the same process.
//
// Its operations are synchronous. An operation that writes is one transaction, and an
// operation that asks more than one thing of the store reads all of it from one state, so
// nothing comes between what it checks and what it does, also when another Atom has the
// same store open (ST1). `asModel` gives the kernel the shape the contract is written against.

import type { Database, Statement } from "bun:sqlite";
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
} from "../../contract/model";
import { nameOf, unopened } from "./failures";
import { fold, FOLDING } from "./fold";
import { Marks } from "./mark";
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
  readUrn,
  roleOf,
  SEPARATOR,
  text,
  textOrNothing,
  textOrNull,
} from "./rules";
import { openStore, tooNew, type StoreOptions } from "./store";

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
 * P11: how many children one answer of `childrenAs` or `subtreeAs` looks at before it answers with what it
 * has. A user who may see little of a large folder gets short pages, not a long wait.
 */
export const LOOK_AT_MOST = 10_000;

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

/** SC8, SC11: what a search looks for, how many it answers, and how many names it reads at most. */
const FIND_TEXT_MOST = 100;
const FIND_LIMIT = 20;
const FIND_LIMIT_MOST = 50;
export const FIND_READS = 1000;
/** SC9: where a word begins: after one of these. */
const WORD_BREAKS = new Set([" ", ".", "_", "-"]);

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
  // H14: the children of ?1 whose names come after ?2, in the order of their names.
  children: "select * from atom where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  // The same, without their docs: for looking at children that may not be shown. P11.
  look: "select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  // The same for a subtree: the paths after ?1 and before ?2, without their docs. P20.
  lookBelow: "select id, parent_id, path, name, type, system from atom where path > ?1 and path < ?2 order by path limit ?3",
  // H16: the paths after ?1 and before ?2, in their order. Everything below an atom is such a range.
  range: "select * from atom where path > ?1 and path < ?2 order by path limit ?3",
  // The atoms whose ids are in the JSON array ?1.
  byIds: "select * from atom where id in (select value from json_each(?1))",
  byUrn: "select * from atom where urn = ?",
  placeByUrn: "select id, parent_id, path, name, type, system from atom where urn = ?",
  childPlace: "select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name = ?2",
  insert: `insert into atom (id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by)
           values ($id, $parent_id, $path, $name, $type, $system, $doc, $config, $urn, $revision, $created_at, $updated_at, $created_by, $updated_by)`,
  write: "update atom set name = ?, type = ?, system = ?, doc = ?, config = ?, urn = ?, revision = ?, updated_at = ?, updated_by = ? where id = ?",
  reparent: "update atom set parent_id = ?, revision = ?, updated_at = ?, updated_by = ? where id = ?",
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
  // ST2: the fingerprint of the key of the installation, which a server keeps here (A45).
  fingerprint: "select value from store where name = 'key_fingerprint'",
  setFingerprint: "insert into store (name, value) values ('key_fingerprint', ?1) on conflict (name) do update set value = excluded.value",
  // ST2, SU2: the revision of the seed the store has, which a server keeps here.
  seedRevision: "select value from store where name = 'seed_revision'",
  setSeedRevision: "insert into store (name, value) values ('seed_revision', ?1) on conflict (name) do update set value = excluded.value",
  // C1, C2: what the record says of one operation that held.
  record: `insert into change (kind, id, parent_id, path, name, type, revision, at, by, from_parent, from_path, was_name, was_type, atoms)
           values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  // C6: the changes whose number is at or below ?1 are not kept.
  forget: "delete from change where number <= ?1",
  // C7: the changes after ?1, in the order of their numbers.
  changesAfter: "select * from change where number > ?1 order by number limit ?2",
  lastChange: "select max(number) as n from change",
  // C7: the oldest change the record keeps.
  firstChange: "select min(number) as n from change",
  // P22: the atoms of a subtree that have a grant list of their own: the names of the lists under ?1, at most ?5.
  listedBelow: `select name from atom where coalesce(parent_id, '') = ?1 and type = 'atom.rbac' and name in (select id from atom where ${inSubtree(2)}) order by name limit ?5`,
  // SC12: what finds an atom by its name, written with the name, removed with the atom.
  nameKeyPut: "insert or ignore into name_key (word, key, id) values (?1, ?2, ?3)",
  nameTextPut: "insert into name_text (name) values (?1)",
  nameRowPut: "insert into name_row (id, row) values (?1, ?2)",
  nameRowOf: "select row from name_row where id = ?1",
  nameKeyDrop: "delete from name_key where word = ?1 and key = ?2 and id = ?3",
  nameTextDrop: "delete from name_text where rowid = ?1",
  nameRowDrop: "delete from name_row where id = ?1",
  // SC9, SC11: the tiers, each in the order of its index, at most ?n read. A name that is ?1;
  // one that begins with ?1 (after ?1, before ?2); one with a word that does; one that holds ?1.
  findEqual: "select id from name_key where word = 0 and key = ?1 limit ?2",
  findBegins: "select id from name_key where word = 0 and key > ?1 and key < ?2 order by key limit ?3",
  findWords: "select id from name_key where word = 1 and key >= ?1 and key < ?2 order by key limit ?3",
  findHolds: "select r.id as id from name_text t join name_row r indexed by atom_ix_name_row on r.row = t.rowid where name_text match ?1 limit ?2",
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
} as const;

export class Kernel {
  /** Where the copy of the store went, when opening it meant an upgrade. */
  readonly copy: string | null;
  readonly #db: Database;
  readonly #format: number;
  readonly #marks: Marks;
  readonly #inOne: ReturnType<Database["transaction"]>;
  #closed = false;
  /** How deep in `reading` the kernel is: a write there is refused. */
  #readings = 0;
  /** How deep in operations that write, and in transactions, the kernel is: `changes` there is refused. C7. */
  #writings = 0;
  /** C3: the user the transaction that is on its way was said to be by, for the operations in it that say none. */
  #by: string | null = null;
  /** C6: how many changes the record keeps. */
  readonly #remembers: number;
  /** LV9: listeners notified after an outermost write transaction that recorded a change commits. */
  readonly #onCommit = new Set<(paths: readonly string[]) => void>();
  /** Paths touched by `#changed` in the current outermost write transaction (saved/restored across nested savepoints). */
  #committedPaths: string[] = [];

  readonly #formatNow: Statement<{ user_version: number }, []>;
  readonly #get: Statement<Row, [string]>;
  readonly #place: Statement<Place, [string]>;
  readonly #child: Statement<Row, [string, string]>;
  readonly #children: Statement<Row, [string, string, number]>;
  readonly #look: Statement<Place, [string, string, number]>;
  readonly #lookBelow: Statement<Place, [string, string, number]>;
  readonly #range: Statement<Row, [string, string, number]>;
  readonly #byIds: Statement<Row, [string]>;
  readonly #byUrn: Statement<Row, [string]>;
  readonly #placeByUrn: Statement<Place, [string]>;
  readonly #childPlace: Statement<Place, [string, string]>;
  readonly #insert: Statement<unknown, [Row]>;
  readonly #write: Statement<unknown, [string, string, number, string, string | null, string | null, number, string, string | null, string]>;
  readonly #reparent: Statement<unknown, [string | null, number, string, string | null, string]>;
  readonly #repath: Statement<unknown, [string, number, string, string, string]>;
  readonly #count: Statement<{ n: number }, [string, string, string]>;
  readonly #deepest: Statement<{ n: number | null }, [string, string, string]>;
  readonly #delete: Statement<unknown, [string, string, string]>;
  readonly #listsOf: Statement<{ path: string }, [string, string, string, string]>;
  readonly #listedBelow: Statement<{ name: string }, [string, string, string, string, number]>;
  readonly #fingerprint: Statement<{ value: string }, []>;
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
  readonly #lastChange: Statement<{ n: number | null }, []>;
  readonly #firstChange: Statement<{ n: number | null }, []>;
  readonly #nameKeyPut: Statement<unknown, [number, string, string]>;
  readonly #nameTextPut: Statement<unknown, [string]>;
  readonly #nameRowPut: Statement<unknown, [string, number]>;
  readonly #nameRowOf: Statement<{ row: number }, [string]>;
  readonly #nameKeyDrop: Statement<unknown, [number, string, string]>;
  readonly #nameTextDrop: Statement<unknown, [number]>;
  readonly #nameRowDrop: Statement<unknown, [string]>;
  readonly #findEqual: Statement<{ id: string }, [string, number]>;
  readonly #findBegins: Statement<{ id: string }, [string, string, number]>;
  readonly #findWords: Statement<{ id: string }, [string, string, number]>;
  readonly #findHolds: Statement<{ id: string }, [string, number]>;
  readonly #nameIndexNow: Statement<{ value: string }, []>;
  readonly #textedBelow: Statement<{ id: string }, [string, string, string]>;
  readonly #nameOf: Statement<{ id: string; path: string; name: string; urn: string | null }, [string]>;
  readonly #seen: Statement<Place & { updated_at: string }, [string]>;
  /** SC12: the atoms whose row in the full-text table is to be written anew when the outermost transaction ends. */
  readonly #texts = new Set<Id>();
  /** SC12: the list of folders kept out of the index of names as the store has it, and the text it was read from. */
  #listRead: { text: string | null; list: readonly string[] } = { text: null, list: [] };
  readonly #subtreeNames: Statement<{ id: string; path: string; name: string; urn: string | null }, [string, string, string]>;
  /** SC12: the urns of the folders whose atoms are not in the index of names, as the store keeps them. */
  #unindexed: readonly string[] = [];

  constructor(db: Database, format: number, copy: string | null = null, kept: number = CHANGES_KEPT, unindexed?: readonly string[]) {
    if (!Number.isInteger(kept) || kept < 1) throw new AtomError("input.invalid", "kept: a whole number, 1 or more");
    this.#db = db;
    this.#format = format;
    this.#remembers = kept;
    this.copy = copy;
    this.#inOne = db.transaction((work: () => unknown) => work());

    this.#formatNow = db.prepare(STATEMENTS.format);
    this.#get = db.prepare(STATEMENTS.get);
    this.#place = db.prepare(STATEMENTS.place);
    this.#child = db.prepare(STATEMENTS.child);
    this.#children = db.prepare(STATEMENTS.children);
    this.#look = db.prepare(STATEMENTS.look);
    this.#lookBelow = db.prepare(STATEMENTS.lookBelow);
    this.#range = db.prepare(STATEMENTS.range);
    this.#byIds = db.prepare(STATEMENTS.byIds);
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
    this.#lastChange = db.prepare(STATEMENTS.lastChange);
    this.#firstChange = db.prepare(STATEMENTS.firstChange);
    this.#nameKeyPut = db.prepare(STATEMENTS.nameKeyPut);
    this.#nameTextPut = db.prepare(STATEMENTS.nameTextPut);
    this.#nameRowPut = db.prepare(STATEMENTS.nameRowPut);
    this.#nameRowOf = db.prepare(STATEMENTS.nameRowOf);
    this.#nameKeyDrop = db.prepare(STATEMENTS.nameKeyDrop);
    this.#nameTextDrop = db.prepare(STATEMENTS.nameTextDrop);
    this.#nameRowDrop = db.prepare(STATEMENTS.nameRowDrop);
    this.#findEqual = db.prepare(STATEMENTS.findEqual);
    this.#findBegins = db.prepare(STATEMENTS.findBegins);
    this.#findWords = db.prepare(STATEMENTS.findWords);
    this.#findHolds = db.prepare(STATEMENTS.findHolds);
    this.#subtreeNames = db.prepare(STATEMENTS.subtreeNames);
    this.#textedBelow = db.prepare(STATEMENTS.textedBelow);
    this.#nameIndexNow = db.prepare(STATEMENTS.nameIndex);
    this.#nameOf = db.prepare(STATEMENTS.nameOf);
    this.#seen = db.prepare(STATEMENTS.seen);

    const key = db.prepare<{ value: string }, [string]>(STATEMENTS.setting).get("mark_key");
    if (!key) throw new AtomError("store.failed", "the store has no key for its marks");
    this.#marks = new Marks(key.value);
    this.#settleNames(unindexed);
  }

  /** Opens the store in `file`, or a store in memory when no file is given. */
  static open(file = ":memory:", options?: StoreOptions): Kernel {
    const { db, format, copy } = openStore(file, options);
    try {
      return new Kernel(db, format, copy, options?.plan?.kept, options?.unindexed);
    } catch (error) {
      db.close(true);
      throw unopened(error, file);
    }
  }

  /**
   * Runs several operations as one: either all of them hold or none. One inside another
   * is whole in itself: when it fails and the outer one goes on, nothing of it stays.
   * C3: with `by`, the operations in it that say no user are by that one, those of a
   * transaction inside it too, unless it says another. An operation in it cannot say that
   * it is by nobody: what is to be by nobody is written outside it.
   */
  transaction<T>(work: () => T, by?: Id): T {
    return this.#runTransaction(work, by, false);
  }

  /**
   * VT7: a best-effort transaction that fails immediately with `store.busy` when another
   * connection holds the write lock (`PRAGMA busy_timeout = 0`), rather than delaying the caller.
   */
  tryTransaction<T>(work: () => T, by?: Id): T {
    return this.#runTransaction(work, by, true);
  }

  #runTransaction<T>(work: () => T, by: Id | undefined, tryNow: boolean): T {
    // What the work itself throws is the caller's, and leaves as it came. The failures
    // of the operations inside it have their names already.
    let theirs: { error: unknown } | null = null;
    try {
      return this.#writing(() => {
        const said = textOrNothing(by, "by");
        const before = this.#by;
        if (said !== null) this.#by = said;
        try {
          return work();
        } catch (error) {
          if (!(error instanceof AtomError)) theirs = { error };
          throw error;
        } finally {
          this.#by = before;
        }
      }, tryNow);
    } catch (error) {
      // What comes out here is their error, as it came or with a name put on it on the
      // way; or, when undoing the transaction failed too, the failure of the store, which
      // is the one to show.
      const own = theirs as { error: unknown } | null;
      if (own !== null && (error === own.error || (error instanceof AtomError && error.cause === own.error))) throw own.error;
      throw error;
    }
  }

  /**
   * Several reads answered from one state of the store, as each read alone is: what one of
   * them says still holds for the next. Takes no lock for writing; inside a transaction it
   * is part of it. For reads only: a write inside it is refused with `input.invalid`, as
   * it could neither wait for another Atom (ST11) nor see what was written since it began.
   */
  reading<T>(work: () => T): T {
    return this.#reading(() => {
      this.#readings++;
      try {
        return work();
      } finally {
        this.#readings--;
      }
    });
  }

  create(atom: NewAtom, by?: Id): Atom {
    return this.#writing(() => {
      if (typeof atom !== "object" || atom === null) throw new AtomError("input.invalid", "an atom to create: an object");
      const parent_id = textOrNull(atom.parent_id, "parent_id");
      const said = readDoc(atom.doc);
      const config = readConfig(atom.config);
      const urn = readUrn(atom.urn);
      const maker = textOrNothing(by, "by") ?? this.#by;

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
        created_by: maker,
        updated_by: maker,
      };
      this.#insert.run(row);
      if (this.#indexed(row.path, urn)) this.#index(id, row.name);
      this.#changed("created", row, maker);
      return toAtom(row);
    });
  }

  get(id: Id): Atom | null {
    return this.#reading(() => {
      const row = this.#get.get(text(id, "id"));
      return row ? toAtom(row) : null;
    });
  }

  child(parent_id: Id | null, name: string): Atom | null {
    return this.#reading(() => {
      const row = this.#child.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name"));
      return row ? toAtom(row) : null;
    });
  }

  /** H14, H15. A page of the children of `parent_id`, in the order of their names. */
  children(parent_id: Id | null, page?: PageRequest): Page {
    return this.#reading(() => {
      const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
      const list = listOf("children", parent);
      const { after, limit } = asked(page);
      const from = after === null ? ROOTS : this.#marks.open(list, after);
      return this.#page(this.#children.iterate(parent, from, limit + 1), limit, row => this.#marks.seal(list, row.name));
    });
  }

  /** H16. A page of the atom and everything below it: each atom after the one it is in. */
  subtree(id: Id, page?: PageRequest): Page {
    return this.#reading(() => {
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
    });
  }

  /** R8, R11. */
  byUrn(urn: string): Atom | null {
    return this.#reading(() => {
      const row = this.#byUrn.get(text(urn, "urn"));
      return row ? toAtom(row) : null;
    });
  }

  update(id: Id, change: AtomChange, by?: Id): Atom {
    return this.#writing(() => {
      if (typeof change !== "object" || change === null) throw new AtomError("input.invalid", "a change: an object");
      // Each part of the change is looked at once.
      const given: { doc?: unknown; config?: unknown; urn?: unknown; expecting?: unknown } = change;
      const { doc, config: newConfig, urn: newUrn } = given;
      const expecting = readExpecting(given.expecting);
      const maker = textOrNothing(by, "by") ?? this.#by;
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

      // SC12: an atom that comes to name a folder kept out of the index of names, or stops naming
      // one, takes what is below it out of the index or into it, as a remove would take it out.
      const listedNow = urn !== null && this.#unindexed.includes(urn);
      const listedBefore = row.urn !== null && this.#unindexed.includes(row.urn);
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
        updated_by: maker ?? row.updated_by,
      };
      this.#write.run(updated.name, updated.type, updated.system, updated.doc, config, urn, updated.revision, updated.updated_at, updated.updated_by, id);
      const isIndexed = this.#indexed(row.path, urn);
      const renamed = updated.name !== row.name;
      if (listedNow !== listedBefore) {
        const { lower: under, upper: over } = below(row.path);
        this.#unindexBelow(row.path, under, over);
        for (const atom of this.#subtreeNames.iterate(row.path, under, over)) if (this.#indexed(atom.path, atom.urn)) this.#index(atom.id, atom.name);
      } else {
        if (wasIndexed && (!isIndexed || renamed)) this.#unindex(id, row.name);
        if (isIndexed && (!wasIndexed || renamed)) this.#index(id, updated.name);
      }
      // C2: what it was, where its name or its type is another now.
      const was = updated.name !== row.name || updated.type !== row.type ? { name: row.name, type: row.type } : undefined;
      this.#changed("updated", updated, maker, { was });
      return toAtom(updated);
    });
  }

  move(id: Id, parent_id: Id | null, by?: Id): Atom {
    return this.#writing(() => {
      const to = textOrNull(parent_id, "parent_id");
      const maker = textOrNothing(by, "by") ?? this.#by;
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
      const updated_by = maker ?? row.updated_by;
      this.#reparent.run(to, revision, updated_at, updated_by, id);
      const moved: Row = { ...row, parent_id: to, path, revision, updated_at, updated_by };
      this.#changed("moved", moved, maker, { from: { parent_id: row.parent_id, path: row.path } });
      return toAtom(moved);
    });
  }

  remove(id: Id, by?: Id): number {
    return this.#writing(() => {
      const maker = textOrNothing(by, "by") ?? this.#by;
      const row = this.#existing(text(id, "id"));
      const { lower, upper } = below(row.path);
      // P17: what a permission is read from does not go, nor anything it lies in.
      const held = this.#kept().find(place => isAtOrUnder(place.path, row.path));
      if (held) throw kept(held.urn, "is not removed, nor what it lies in");
      const removed = this.#count.get(row.path, lower, upper)!.n;

      // P9: the grant lists of what goes, go too.
      const lists = this.#placeByUrn.get("rbac");
      if (lists && !isAtOrUnder(lists.path, row.path)) {
        for (const list of this.#listsOf.all(lists.id, row.path, lower, upper)) {
          const range = below(list.path);
          this.#unindexBelow(list.path, range.lower, range.upper);
          this.#delete.run(list.path, range.lower, range.upper);
        }
      }

      this.#unindexBelow(row.path, lower, upper);
      this.#delete.run(row.path, lower, upper);
      // C2, C4: one change for all that went. Its time is the clock's, and after the atom's last, as any change's is (R10).
      this.#changed("removed", { ...row, updated_at: later(row.updated_at) }, maker, { atoms: removed });
      return removed;
    });
  }

  /**
   * C7. The changes after `after`, in the order of their numbers, at most `limit`; the
   * numbers of the oldest the record keeps and of the newest; and whether the record cannot
   * have given this reader all there was, in which case it is given none.
   */
  changes(after?: number, limit?: number): Changes {
    return this.#asking(() => {
      // There it would tell of changes, and give numbers, that are not there when the transaction is undone.
      if (this.#writings > 0) throw new AtomError("input.invalid", "changes: not inside a transaction");
      const from = whole(after, 0, 0, Number.MAX_SAFE_INTEGER, "after");
      const most = whole(limit, PAGE, 1, PAGE_LIMIT, "limit");
      return this.#reading(() => {
        const last = this.#lastChange.get()!.n ?? 0;
        // The oldest it keeps: what the record has itself, whatever any Atom on the store was told to keep.
        const first = this.#firstChange.get()!.n ?? last + 1;
        // What came after `after` was forgotten (C6), or it was not this record that gave it.
        if (from > last || from < first - 1) return { changes: [], first, last, missed: true };
        return { changes: this.#changesAfter.all(from, most).map(toChange), first, last, missed: false };
      });
    });
  }

  /** P21. The atom whose grant list decides for this one: itself, an atom above it, or nothing. */
  governing(atom_id: Id): Id | null {
    return this.#reading(() => {
      const atom = this.#place.get(text(atom_id, "atom_id"));
      const who = this.#who();
      if (!atom || !who) return null;
      const list = this.#governing(who, atom.path);
      return list === null ? null : this.#place.get(list)!.name;
    });
  }

  /**
   * P22. The atoms at or below this one that have a grant list of their own: at most `limit`,
   * so who asks for one more than it wants learns whether there are more. Finding them reads
   * the subtree whole, however few are asked for.
   */
  listedBelow(atom_id: Id, limit: number): Id[] {
    return this.#reading(() => {
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LOOK_AT_MOST) {
        throw new AtomError("input.invalid", `limit: a whole number from 1 to ${LOOK_AT_MOST}`);
      }
      const atom = this.#place.get(text(atom_id, "atom_id"));
      const who = this.#who();
      if (!atom || !who) return [];
      const { lower, upper } = below(atom.path);
      return this.#listedBelow.all(who.lists, atom.path, lower, upper, limit).map(list => list.name);
    });
  }

  /** T14: whether the store holds at least `n` atoms of this type, read from the index of types up to the nth. */
  ofTypeAtLeast(type: string, n: number): boolean {
    return this.#reading(() => this.#nthOfType.get(text(type, "type"), counted(n, COUNTED_AT_MOST) - 1) !== null);
  }

  /** T14: whether the parent (null: the roots) holds at least `n` children of this type. */
  childrenOfTypeAtLeast(parent_id: Id | null, type: string, n: number): boolean {
    return this.#reading(() => this.#nthOfKind.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(type, "type"), counted(n, COUNTED_AT_MOST) - 1) !== null);
  }

  /** T14: the types of the parent's children (null: the roots), each once, in order, at most `limit`: one search for each. */
  typesOfChildren(parent_id: Id | null, limit: number): string[] {
    return this.#reading(() => {
      const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
      const most = counted(limit);
      const types: string[] = [];
      for (let next = this.#nextChildType.get(parent, ""); next !== null && types.length < most; next = this.#nextChildType.get(parent, next.type)) types.push(next.type);
      return types;
    });
  }

  /**
   * H20: the names of the parent's children (null: the roots) alone, in the order of their
   * names, those after `after`, at most `limit`: read from the index of names, whatever the
   * children hold.
   */
  namesOfChildren(parent_id: Id | null, limit: number, after?: string): string[] {
    return this.#reading(() => {
      const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
      const from = after === undefined ? "" : text(after, "after");
      return this.#names.all(parent, from, counted(limit)).map(row => row.name);
    });
  }

  /** ST2, A45. The fingerprint of the key of the installation that a server keeps in the store, when there is one. */
  keyFingerprint(): string | null {
    return this.#reading(() => this.#fingerprint.get()?.value ?? null);
  }

  /** ST2, A45. */
  setKeyFingerprint(fingerprint: string): void {
    this.#writing(() => {
      this.#setFingerprint.run(text(fingerprint, "fingerprint"));
    });
  }

  /** ST2, SU2. The revision of the seed the store has, when there is one. */
  seedRevision(): number | null {
    return this.#reading(() => {
      const value = this.#seedRevision.get()?.value;
      if (value === undefined) return null;
      if (!/^(0|[1-9]\d*)$/.test(value)) throw new AtomError("store.failed", "seed_revision in store is not a whole number");
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new AtomError("store.failed", "seed_revision in store is out of range");
      return n;
    });
  }

  /** ST2, SU2. */
  setSeedRevision(revision: number): void {
    this.#writing(() => {
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
        throw new AtomError("input.invalid", "revision: a whole number, 0 or more");
      }
      this.#setSeedRevision.run(String(revision));
    });
  }

  can(user_id: Id, permission: string, atom_id: Id): boolean {
    return this.#reading(() => {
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
    });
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
  ): boolean | null {
    return this.#reading(() => {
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
    });
  }

  /** LV3, LV5: an atom's metadata without reading its doc; null where not found. */
  place(id: Id): Place | null {
    return this.#reading(() => this.#place.get(text(id, "id")) ?? null);
  }

  /** LV3, LV5: an atom's metadata by urn without reading its doc; null where not found. */
  placeByUrn(urn: string): Place | null {
    return this.#reading(() => this.#placeByUrn.get(text(urn, "urn")) ?? null);
  }

  /** AC4: a child's metadata by parent and name without reading its doc; null where not found. */
  childPlace(parent_id: Id | null, name: string): Place | null {
    return this.#reading(() => this.#childPlace.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name")) ?? null);
  }

  /** AC4: the metadata of a parent's children (without docs), in name order after `after`, at most `limit`. */
  placesOfChildren(parent_id: Id | null, limit: number, after?: string): Place[] {
    return this.#reading(() => {
      const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
      const from = after === undefined ? "" : text(after, "after");
      return this.#look.all(parent, from, counted(limit));
    });
  }

  /** LV5: whether `user_id` is a member of `group_id` (P12), without reading docs. */
  isMember(user_id: Id, group_id: Id): boolean {
    return this.#reading(() => {
      const who = this.#who();
      return who !== null && this.#isMember(who, text(group_id, "group_id"), text(user_id, "user_id"));
    });
  }

  /** LV9: registers a callback invoked with committed paths after an outermost write transaction commits. */
  onCommit(listener: (paths: readonly string[]) => void): () => void {
    this.#onCommit.add(listener);
    return () => {
      this.#onCommit.delete(listener);
    };
  }

  /**
   * SC8 to SC11. The atoms whose names `text` finds, best first, on which the user holds the
   * permission and on every atom above them, and of which `also` holds where it is given (what
   * a token may get, A33), each asked as the permission is, before anything is counted; at most `limit` (1 to 50, 20 when not said), and
   * whether there may be more. At most FIND_READS names are read, best first by tier; an atom
   * that may not be seen is left out as one that is not there. `from` (SC10, UX9): the user's
   * own directory, found by the server from the user, never from a request: for an atom in it,
   * the atoms above it are not asked, by the user nor by `also`.
   */
  findAs(user_id: Id, permission: string, sought: string, limit?: number, also?: (place: Place) => boolean, from?: Id): Found {
    return this.#reading(() => {
      const user = text(user_id, "user_id");
      if (typeof sought !== "string") throw new AtomError("input.invalid", "text: what is looked for");
      const said = sought.trim();
      const length = [...said].length;
      if (length < 1 || length > FIND_TEXT_MOST) throw new AtomError("input.invalid", `text: 1 to ${FIND_TEXT_MOST} characters`);
      // A control character is in no name a person types, and SQLite's full-text query ends at a NUL.
      if (/[\u0000-\u001f\u007f]/.test(said)) throw new AtomError("input.invalid", "text: no control characters");
      const most = whole(limit, FIND_LIMIT, 1, FIND_LIMIT_MOST, "limit");
      const own = from === undefined ? undefined : text(from, "from");
      const ask = this.#asker(permission);
      const who = this.#who();
      if (!who) return { atoms: [], more: false };

      // Inside a transaction, what it wrote is in the full-text table before it is read. The
      // marks stay: a part that is undone takes these rows with it, and they are written again at the end.
      if (this.#texts.size > 0 && this.#db.inTransaction && this.#writings > 0) this.#writeTexts(false);
      const q = fold(said);
      const end = q + "\u{10FFFF}";
      // The phrase as one, its quotes doubled: nothing of it is an operator of the index.
      const phrase = `"${q.replaceAll('"', '""')}"`;
      const tiers: ((left: number) => { id: string }[])[] = [
        left => this.#findEqual.all(q, left),
        left => this.#findBegins.all(q, end, left),
        left => this.#findWords.all(q, end, left),
      ];
      if (length >= 3) tiers.push(left => this.#findHolds.all(phrase, left));

      const may = new Map<Id, boolean>();
      const visible = (place: Place): boolean => {
        const known = may.get(place.id);
        if (known !== undefined) return known;
        // The atom and every atom above it: each asked once in a search; in the user's own
        // directory, from that directory down.
        const ids = place.path.split(SEPARATOR);
        const start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
        let holds = true;
        for (const id of ids.slice(start)) {
          let answer = may.get(id);
          if (answer === undefined) {
            const at = id === place.id ? place : this.#place.get(id);
            const list = at ? this.#governing(who, at.path) : null;
            const permission_id = at ? ask(at) : null;
            answer = at !== null && at !== undefined && list !== null && permission_id !== null && this.#holds(who, list, user, permission_id) === true && (also === undefined || also(at));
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

      const found: (Place & { updated_at: string })[] = [];
      const taken = new Set<Id>();
      let left = FIND_READS;
      let stopped = false;
      for (const tier of tiers) {
        // One more than is left: whether this tier goes on past what may be read.
        const read = tier(left + 1);
        if (read.length > left) {
          stopped = true;
          read.length = left;
        }
        left -= read.length;
        const these: (Place & { updated_at: string })[] = [];
        for (const { id } of read) {
          if (taken.has(id)) continue;
          taken.add(id);
          // What is looked at has no doc: only the atoms answered are read whole.
          const row = this.#seen.get(id);
          if (row && visible(row)) these.push(row);
        }
        // SC9: within a tier, the shorter name, then the one changed last, then by id.
        these.sort((a, b) => [...a.name].length - [...b.name].length || (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) || (a.id < b.id ? -1 : 1));
        found.push(...these);
        if (found.length > most || stopped) break;
      }
      const atoms = found.slice(0, most).map(place => toAtom(this.#get.get(place.id)!));
      return { atoms, more: found.length > most || stopped };
    });
  }

  /**
   * P5, P10, P11, P19. A page of the children of `parent_id` on which the user holds the
   * permission. A page can hold fewer atoms than were asked for, even none, and not be the
   * end; only a `next` of null says the list has ended.
   */
  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): PageAs {
    return this.#reading(() => {
      const user = text(user_id, "user_id");
      const parent = textOrNull(parent_id, "parent_id");
      const asking = this.#askingAs(user, permission, also);
      const list = listOf("childrenAs", parent ?? ROOTS, user, ...asking.names);
      const { after, limit } = asked(page);
      let cursor = after === null ? ROOTS : this.#marks.open(list, after);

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
      let left = LOOK_AT_MOST;
      for (;;) {
        const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
        const looked = this.#look.all(parent ?? ROOTS, cursor, step);
        left -= looked.length;

        const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
        for (const place of looked) {
          const verdict = asking.verdict(who, own.get(place.id) ?? inherited, place);
          // P14: enough asked for one answer. This child is for the next one: the list
          // goes on after the child before it.
          if (verdict === null) return this.#shown(seen, list, cursor, asking.also);
          if (verdict.holds) {
            // One more than the page holds: the list goes on after the last atom of the page.
            if (seen.length === limit) return this.#shown(seen, list, seen[limit - 1]!.place.name, asking.also);
            seen.push({ place, held: verdict.held, mark: place.name });
          }
          cursor = place.name;
        }

        if (looked.length < step) return this.#shown(seen, list, null, asking.also);
        // Enough looked at for one answer. The place to go on from may be a child the user
        // may not see; the mark is sealed, and says only that the list goes on.
        if (left <= 0) return this.#shown(seen, list, cursor, asking.also);
      }
    });
  }

  /**
   * P20. A page of the atom and what is below it on which the user holds the permission,
   * each after the one it is in. An atom that is not shown hides what is below it. One answer
   * looks at as many atoms as listing children does, and says where to go on.
   */
  subtreeAs(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): PageAs {
    return this.#reading(() => {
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
      let left = LOOK_AT_MOST;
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
    });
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

  /** ST13. Lets go of the store. Every operation after it fails with `store.closed`. */
  close(): void {
    if (this.#closed) return;
    if (this.#db.inTransaction) throw new AtomError("input.invalid", "close: not inside a transaction");
    this.#closed = true;
    this.#onCommit.clear();
    this.#db.close(true);
  }

  /** Something asked of the kernel. Its failures leave with a name. */
  #asking<T>(work: () => T): T {
    if (this.#closed) throw new AtomError("store.closed");
    try {
      return work();
    } catch (error) {
      throw nameOf(error);
    }
  }

  /**
   * What is asked of the store, answered from one state of it: the format first (ST12:
   * an Atom that is open stops when the store has been brought to another format), then
   * everything else, with nothing of another Atom in between.
   */
  #reading<T>(work: () => T): T {
    return this.#asking(() => {
      if (this.#db.inTransaction) return work();
      return this.#inOne(() => {
        this.#current();
        return work();
      }) as T;
    });
  }

  /** What an operation checks and what it writes, as one; inside another, as a part that holds or goes as a whole. */
  #writing<T>(work: () => T, tryNow = false): T {
    return this.#asking(() => {
      if (this.#readings > 0) throw new AtomError("input.invalid", "a write inside a reading");
      const inside = this.#db.inTransaction;
      const savedLen = inside ? this.#committedPaths.length : 0;
      if (!inside) this.#committedPaths = [];
      this.#writings++;
      let committed: string[] | null = null;
      try {
        let prevTimeout: number | null = null;
        if (tryNow && !inside) {
          const row = this.#db.query("PRAGMA busy_timeout").get() as Record<string, unknown> | null;
          prevTimeout = row ? Number(Object.values(row)[0]) : 5000;
          this.#db.run("PRAGMA busy_timeout = 0");
        }
        let done: T;
        try {
          done = this.#inOne.immediate(() => {
            if (!inside) this.#current();
            const result = work();
            if (!inside) this.#writeTexts();
            return result;
          }) as T;
        } finally {
          // Restore busy_timeout before `#onCommit` listeners run.
          if (prevTimeout !== null && !this.#closed) {
            try {
              this.#db.run(`PRAGMA busy_timeout = ${prevTimeout}`);
            } catch {
              // Store closed while unwinding.
            }
          }
        }
        if (!inside && this.#committedPaths.length > 0) committed = this.#committedPaths;
        return done;
      } catch (error) {
        // Restore committed paths on savepoint/transaction rollback so undone writes never notify.
        this.#committedPaths.length = savedLen;
        throw error;
      } finally {
        this.#writings--;
        if (!inside) {
          this.#texts.clear();
          this.#committedPaths = [];
        }
        if (committed !== null && this.#onCommit.size > 0) {
          for (const listener of this.#onCommit) {
            try {
              listener(committed);
            } catch {
              // Post-commit listeners must never turn a committed write into a failure.
            }
          }
        }
      }
    });
  }

  /**
   * C1, C2, C6. Writes what the record says of the operation this is called in, in its
   * transaction: it holds or goes with it. `row` is the atom as the operation left it (as
   * it last was, of one that was removed, with the time it went). The change that the
   * newest puts out of those the record remembers goes with it.
   */
  #changed(kind: Change["kind"], row: Row, by: string | null, more: { from?: { parent_id: string | null; path: string }; was?: { name: string; type: string }; atoms?: number } = {}): void {
    if (this.#onCommit.size > 0) {
      this.#committedPaths.push(row.path);
      if (more.from !== undefined) this.#committedPaths.push(more.from.path);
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
      by,
      more.from?.parent_id ?? null,
      more.from?.path ?? null,
      more.was?.name ?? null,
      more.was?.type ?? null,
      more.atoms ?? null,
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

  /** SC9: the keys of a name: folded whole (word 0), and folded from each start of a word in it (word 1). */
  #keysOf(name: string): [number, string][] {
    const key = fold(name);
    const keys: [number, string][] = [[0, key]];
    const chars = [...key];
    for (let i = 1; i < chars.length; i++) {
      if (WORD_BREAKS.has(chars[i - 1]!) && !WORD_BREAKS.has(chars[i]!)) keys.push([1, chars.slice(i).join("")]);
    }
    return keys;
  }

  /** SC12: the name of an atom into the index: its keys, and its row in the full-text table. */
  #index(id: Id, name: string): void {
    for (const [word, key] of this.#keysOf(name)) this.#nameKeyPut.run(word, key, id);
    // Its row in the full-text table is written when the outermost transaction ends: SQLite's
    // full-text table writes what it holds at every savepoint, which each operation is.
    this.#texts.add(id);
  }

  /** SC12: the name of an atom out of the index. */
  #unindex(id: Id, name: string): void {
    for (const [word, key] of this.#keysOf(name)) this.#nameKeyDrop.run(word, key, id);
    this.#texts.add(id);
  }

  /** SC12: the names of an atom and of everything below it out of the index, before they go. */
  #unindexBelow(path: string, lower: string, upper: string): void {
    for (const { id } of this.#textedBelow.iterate(path, lower, upper)) this.#texts.add(id);
    for (const atom of this.#subtreeNames.iterate(path, lower, upper)) for (const [word, key] of this.#keysOf(atom.name)) this.#nameKeyDrop.run(word, key, atom.id);
  }

  /**
   * SC12: the rows of the full-text table of the atoms marked, written as the store has them
   * now, at the end of the outermost transaction: what was undone inside it is not written.
   * This holds where every write is the kernel's own (`#writing`, `transaction`): a raw SQLite
   * transaction around the kernel's operations, which nothing in Atom opens, would leave them
   * for the next write.
   */
  #writeTexts(clear = true): void {
    for (const id of this.#texts) {
      const found = this.#nameRowOf.get(id);
      if (found) {
        this.#nameTextDrop.run(found.row);
        this.#nameRowDrop.run(id);
      }
      const atom = this.#nameOf.get(id);
      if (atom && this.#indexed(atom.path, atom.urn)) {
        // Folded as the kernel folds (SC9): the full-text table finds by that folding, its own on top changing nothing.
        const put = this.#nameTextPut.run(fold(atom.name)) as { lastInsertRowid: number | bigint };
        this.#nameRowPut.run(id, Number(put.lastInsertRowid));
      }
    }
    if (clear) this.#texts.clear();
  }

  /**
   * SC12, SC13. The index of names as the store keeps it, for the folders it keeps out: built
   * anew, holding the store, where it was never built (a store brought to format 4) or was
   * built for other folders than those said now.
   */
  #settleNames(said: readonly string[] | undefined): void {
    const stored = (): NameIndex | null => {
      const row = this.#db.prepare<{ value: string }, []>(STATEMENTS.nameIndex).get();
      return row ? (JSON.parse(row.value) as NameIndex) : null;
    };
    // The folders said, or the store's; and the folding of this Atom, which wrote and finds the keys.
    // A list kept as a list, as an earlier build kept it, is the folders.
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
        this.#db.prepare(STATEMENTS.setNameIndex).run(JSON.stringify(next));
        this.#db.run("delete from name_key");
        // The whole table at once: a row at a time, a million take seconds.
        this.#db.run("insert into name_text (name_text) values ('delete-all')");
        this.#db.run("delete from name_row");
        for (const row of this.#db.query<{ id: string; path: string; name: string; urn: string | null }, []>("select id, path, name, urn from atom").iterate()) {
          if (this.#indexed(row.path, row.urn)) this.#index(row.id, row.name);
        }
        this.#writeTexts();
      })
      .immediate();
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
  return {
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
}

/** R10: a time after `previous`, also when the clock has not moved since. */
function later(previous: string): string {
  const now = Date.now();
  const before = Date.parse(previous);
  return new Date(now > before ? now : before + 1).toISOString();
}

/** The kernel in the shape the contract is written against. */
export function asModel(kernel: Kernel): Model {
  return {
    create: async (atom, by) => kernel.create(atom, by),
    get: async id => kernel.get(id),
    child: async (parent_id, name) => kernel.child(parent_id, name),
    children: async (parent_id, page) => kernel.children(parent_id, page),
    subtree: async (id, page) => kernel.subtree(id, page),
    byUrn: async urn => kernel.byUrn(urn),
    update: async (id, change, by) => kernel.update(id, change, by),
    move: async (id, parent_id, by) => kernel.move(id, parent_id, by),
    remove: async (id, by) => kernel.remove(id, by),
    changes: async (after, limit) => kernel.changes(after, limit),
    can: async (user_id, permission, atom_id) => kernel.can(user_id, permission, atom_id),
    governing: async atom_id => kernel.governing(atom_id),
    listedBelow: async (atom_id, limit) => kernel.listedBelow(atom_id, limit),
    ofTypeAtLeast: async (type, n) => kernel.ofTypeAtLeast(type, n),
    childrenOfTypeAtLeast: async (parent_id, type, n) => kernel.childrenOfTypeAtLeast(parent_id, type, n),
    typesOfChildren: async (parent_id, limit) => kernel.typesOfChildren(parent_id, limit),
    namesOfChildren: async (parent_id, limit, after) => kernel.namesOfChildren(parent_id, limit, after),
    childrenAs: async (user_id, permission, parent_id, page, also) => kernel.childrenAs(user_id, permission, parent_id, page, also),
    subtreeAs: async (user_id, permission, id, page, also, closing) => kernel.subtreeAs(user_id, permission, id, page, also, closing),
    findAs: async (user_id, permission, text, limit, from) => kernel.findAs(user_id, permission, text, limit, undefined, from),
    close: async () => kernel.close(),
  };
}

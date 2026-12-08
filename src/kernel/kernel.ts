// The kernel: atoms, the hierarchy and permissions on a store in the same process.
//
// Its operations are synchronous. An operation that writes is one transaction, and an
// operation that asks more than one thing of the store reads all of it from one state, so
// nothing comes between what it checks and what it does, also when another Atom has the
// same store open (ST1). `asModel` gives the kernel the shape the contract is written against.

import type { Database, Statement } from "bun:sqlite";
import {
  AtomError,
  DEPTH_LIMIT,
  GRANT_LIMIT,
  GROUP_GRANTS_LIMIT,
  PAGE,
  PAGE_BYTES,
  PAGE_LIMIT,
  type Atom,
  type AtomChange,
  type Id,
  type JsonObject,
  type Model,
  type NewAtom,
  type Page,
  type PageRequest,
} from "../../contract/model";
import { nameOf, unopened } from "./failures";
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
interface Place {
  id: string;
  parent_id: string | null;
  path: string;
  name: string;
  type: string;
}

/** What the roots are children of, where the store needs a value. Also what every name comes after. */
const ROOTS = "";

/**
 * P11: how many children one call of `childrenAs` looks at before it answers with what it
 * has. A user who may see little of a large folder gets short pages, not a long wait.
 */
export const LOOK_AT_MOST = 10_000;

/**
 * P14: how many grants to groups one call of `childrenAs` asks at most. A folder whose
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
  place: "select id, parent_id, path, name, type from atom where id = ?",
  child: "select * from atom where coalesce(parent_id, '') = ? and name = ?",
  // H14: the children of ?1 whose names come after ?2, in the order of their names.
  children: "select * from atom where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  // The same, without their docs: for looking at children that may not be shown. P11.
  look: "select id, parent_id, path, name, type from atom where coalesce(parent_id, '') = ?1 and name > ?2 order by name limit ?3",
  // H16: the paths after ?1 and before ?2, in their order. Everything below an atom is such a range.
  range: "select * from atom where path > ?1 and path < ?2 order by path limit ?3",
  // The atoms whose ids are in the JSON array ?1.
  byIds: "select * from atom where id in (select value from json_each(?1))",
  byUrn: "select * from atom where urn = ?",
  placeByUrn: "select id, parent_id, path, name, type from atom where urn = ?",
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
  kid: "select id, type from atom where coalesce(parent_id, '') = ? and name = ?",
  has: "select 1 as yes from atom where coalesce(parent_id, '') = ? and name = ? and type = ?",
  setting: "select value from store where name = ?",
} as const;

export class Kernel {
  /** Where the copy of the store went, when opening it meant an upgrade. */
  readonly copy: string | null;
  readonly #db: Database;
  readonly #format: number;
  readonly #marks: Marks;
  readonly #inOne: ReturnType<Database["transaction"]>;
  #closed = false;

  readonly #formatNow: Statement<{ user_version: number }, []>;
  readonly #get: Statement<Row, [string]>;
  readonly #place: Statement<Place, [string]>;
  readonly #child: Statement<Row, [string, string]>;
  readonly #children: Statement<Row, [string, string, number]>;
  readonly #look: Statement<Place, [string, string, number]>;
  readonly #range: Statement<Row, [string, string, number]>;
  readonly #byIds: Statement<Row, [string]>;
  readonly #byUrn: Statement<Row, [string]>;
  readonly #placeByUrn: Statement<Place, [string]>;
  readonly #insert: Statement<unknown, [Row]>;
  readonly #write: Statement<unknown, [string, string, number, string, string | null, string | null, number, string, string | null, string]>;
  readonly #reparent: Statement<unknown, [string | null, number, string, string | null, string]>;
  readonly #repath: Statement<unknown, [string, number, string, string, string]>;
  readonly #count: Statement<{ n: number }, [string, string, string]>;
  readonly #deepest: Statement<{ n: number | null }, [string, string, string]>;
  readonly #delete: Statement<unknown, [string, string, string]>;
  readonly #listsOf: Statement<{ path: string }, [string, string, string, string]>;
  readonly #listsFor: Statement<{ id: string; name: string }, [string, string]>;
  readonly #grant: Statement<{ doc: string }, [string, string, string]>;
  readonly #grantsOfKind: Statement<{ name: string }, [string, string, number]>;
  readonly #nthOfKind: Statement<{ name: string }, [string, string, number]>;
  readonly #kid: Statement<{ id: string; type: string }, [string, string]>;
  readonly #has: Statement<{ yes: number }, [string, string, string]>;

  constructor(db: Database, format: number, copy: string | null = null) {
    this.#db = db;
    this.#format = format;
    this.copy = copy;
    this.#inOne = db.transaction((work: () => unknown) => work());

    this.#formatNow = db.prepare(STATEMENTS.format);
    this.#get = db.prepare(STATEMENTS.get);
    this.#place = db.prepare(STATEMENTS.place);
    this.#child = db.prepare(STATEMENTS.child);
    this.#children = db.prepare(STATEMENTS.children);
    this.#look = db.prepare(STATEMENTS.look);
    this.#range = db.prepare(STATEMENTS.range);
    this.#byIds = db.prepare(STATEMENTS.byIds);
    this.#byUrn = db.prepare(STATEMENTS.byUrn);
    this.#placeByUrn = db.prepare(STATEMENTS.placeByUrn);
    this.#insert = db.prepare(STATEMENTS.insert);
    this.#write = db.prepare(STATEMENTS.write);
    this.#reparent = db.prepare(STATEMENTS.reparent);
    this.#repath = db.prepare(STATEMENTS.repath);
    this.#count = db.prepare(STATEMENTS.count);
    this.#deepest = db.prepare(STATEMENTS.deepest);
    this.#delete = db.prepare(STATEMENTS.delete);
    this.#listsOf = db.prepare(STATEMENTS.listsOf);
    this.#listsFor = db.prepare(STATEMENTS.listsFor);
    this.#grant = db.prepare(STATEMENTS.grant);
    this.#grantsOfKind = db.prepare(STATEMENTS.grantsOfKind);
    this.#nthOfKind = db.prepare(STATEMENTS.nthOfKind);
    this.#kid = db.prepare(STATEMENTS.kid);
    this.#has = db.prepare(STATEMENTS.has);

    const key = db.prepare<{ value: string }, [string]>(STATEMENTS.setting).get("mark_key");
    if (!key) throw new AtomError("store.failed", "the store has no key for its marks");
    this.#marks = new Marks(key.value);
  }

  /** Opens the store in `file`, or a store in memory when no file is given. */
  static open(file = ":memory:", options?: StoreOptions): Kernel {
    const { db, format, copy } = openStore(file, options);
    try {
      return new Kernel(db, format, copy);
    } catch (error) {
      db.close(true);
      throw unopened(error, file);
    }
  }

  /**
   * Runs several operations as one: either all of them hold or none. One inside another
   * is whole in itself: when it fails and the outer one goes on, nothing of it stays.
   */
  transaction<T>(work: () => T): T {
    // What the work itself throws is the caller's, and leaves as it came. The failures
    // of the operations inside it have their names already.
    let theirs: { error: unknown } | null = null;
    try {
      return this.#writing(() => {
        try {
          return work();
        } catch (error) {
          if (!(error instanceof AtomError)) theirs = { error };
          throw error;
        }
      });
    } catch (error) {
      // What comes out here is their error, as it came or with a name put on it on the
      // way; or, when undoing the transaction failed too, the failure of the store, which
      // is the one to show.
      const own = theirs as { error: unknown } | null;
      if (own !== null && (error === own.error || (error instanceof AtomError && error.cause === own.error))) throw own.error;
      throw error;
    }
  }

  create(atom: NewAtom, by?: Id): Atom {
    return this.#writing(() => {
      if (typeof atom !== "object" || atom === null) throw new AtomError("input.invalid", "an atom to create: an object");
      const parent_id = textOrNull(atom.parent_id, "parent_id");
      const said = readDoc(atom.doc);
      const config = readConfig(atom.config);
      const urn = readUrn(atom.urn);
      const maker = textOrNothing(by, "by");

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
      const maker = textOrNothing(by, "by");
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
      return toAtom(updated);
    });
  }

  move(id: Id, parent_id: Id | null, by?: Id): Atom {
    return this.#writing(() => {
      const to = textOrNull(parent_id, "parent_id");
      const maker = textOrNothing(by, "by");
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
      this.#repath.run(path, row.path.length + 1, row.path, lower, upper);
      const revision = row.revision + 1;
      const updated_at = later(row.updated_at);
      const updated_by = maker ?? row.updated_by;
      this.#reparent.run(to, revision, updated_at, updated_by, id);
      return toAtom({ ...row, parent_id: to, path, revision, updated_at, updated_by });
    });
  }

  remove(id: Id): number {
    return this.#writing(() => {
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
          this.#delete.run(list.path, range.lower, range.upper);
        }
      }

      this.#delete.run(row.path, lower, upper);
      return removed;
    });
  }

  can(user_id: Id, permission: string, atom_id: Id): boolean {
    return this.#reading(() => {
      const user = text(user_id, "user_id");
      const id = text(atom_id, "atom_id");
      const permission_id = this.#permission(permission);
      const atom = this.#place.get(id);
      if (!atom) return false;
      const who = this.#who();
      if (!who) return false;
      const list = this.#governing(who, atom.path);
      return list !== null && this.#holds(who, list, user, permission_id) === true;
    });
  }

  /**
   * P5, P10, P11. A page of the children of `parent_id` on which the user holds the
   * permission. A page can hold fewer atoms than were asked for, even none, and not be the
   * end; only a `next` of null says the list has ended.
   */
  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest): Page {
    return this.#reading(() => {
      const user = text(user_id, "user_id");
      const parent = textOrNull(parent_id, "parent_id");
      const permission_id = this.#permission(permission);
      const list = listOf("childrenAs", parent ?? ROOTS, user, permission_id);
      const { after, limit } = asked(page);
      let cursor = after === null ? ROOTS : this.#marks.open(list, after);

      const who = this.#who();
      if (!who) return { atoms: [], next: null };

      // P4: a child is governed by its own grant list when it has one, and else by what governs its parent.
      let inherited: Id | null = null;
      if (parent !== null) {
        const above = this.#place.get(parent);
        if (!above) return { atoms: [], next: null };
        inherited = this.#governing(who, above.path);
      }

      const verdicts = new Map<Id, boolean>();
      const asking: Asking = { left: ASK_AT_MOST };
      /** Whether the list gives the user the permission; nothing when this answer may not ask so much any more. */
      const permitted = (grants: Id): boolean | null => {
        const known = verdicts.get(grants);
        if (known !== undefined) return known;
        const verdict = this.#holds(who, grants, user, permission_id, asking);
        if (verdict !== null) verdicts.set(grants, verdict);
        return verdict;
      };

      const seen: Place[] = [];
      let left = LOOK_AT_MOST;
      for (;;) {
        const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
        const looked = this.#look.all(parent ?? ROOTS, cursor, step);
        left -= looked.length;

        const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
        for (const place of looked) {
          const grants = own.get(place.id) ?? inherited;
          const verdict = grants === null ? false : permitted(grants);
          // P14: enough asked for one answer. This child is for the next one: the list
          // goes on after the child before it.
          if (verdict === null) return this.#shown(seen, list, cursor);
          if (verdict) {
            // One more than the page holds: the list goes on after the last atom of the page.
            if (seen.length === limit) return this.#shown(seen, list, seen[limit - 1]!.name);
            seen.push(place);
          }
          cursor = place.name;
        }

        if (looked.length < step) return this.#shown(seen, list, null);
        // Enough looked at for one answer. The place to go on from may be a child the user
        // may not see; the mark is sealed, and says only that the list goes on.
        if (left <= 0) return this.#shown(seen, list, cursor);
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
  #writing<T>(work: () => T): T {
    return this.#asking(() => {
      const inside = this.#db.inTransaction;
      return this.#inOne.immediate(() => {
        if (!inside) this.#current();
        return work();
      }) as T;
    });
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
  #shown(seen: Place[], list: string, after: string | null): Page {
    const atoms: Atom[] = [];
    let bytes = 0;
    for (let at = 0; at < seen.length; at += WHOLE_AT_A_TIME) {
      const some = seen.slice(at, at + WHOLE_AT_A_TIME);
      const whole = new Map(this.#byIds.all(JSON.stringify(some.map(place => place.id))).map(row => [row.id, row]));
      for (const place of some) {
        const row = whole.get(place.id)!;
        const size = sizeOf(row);
        if (atoms.length > 0 && bytes + size > PAGE_BYTES) {
          return { atoms, next: this.#marks.seal(list, seen[atoms.length - 1]!.name) };
        }
        atoms.push(toAtom(row));
        bytes += size;
      }
    }
    return { atoms, next: after === null ? null : this.#marks.seal(list, after) };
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
    remove: async id => kernel.remove(id),
    can: async (user_id, permission, atom_id) => kernel.can(user_id, permission, atom_id),
    childrenAs: async (user_id, permission, parent_id, page) => kernel.childrenAs(user_id, permission, parent_id, page),
    close: async () => kernel.close(),
  };
}

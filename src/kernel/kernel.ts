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
  PAGE,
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
import { nameOf } from "./failures";
import { Marks } from "./mark";
import { asked, below, isAtOrUnder, levelOf, newId, pathUnder, readConfig, readDoc, readUrn, SEPARATOR, text, textOrNothing, textOrNull } from "./rules";
import { formatOf, openStore, tooNew, type StoreOptions } from "./store";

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

interface Grant {
  type: string;
  role_id: unknown;
}

/** What the roots are children of, where the store needs a value. Also what every name comes after. */
const ROOTS = "";

/**
 * P11: how many children one call of `childrenAs` looks at before it answers with what it
 * has. A user who may see little of a large folder gets short pages, not a long wait.
 */
const LOOK_AT_MOST = 10_000;

const inSubtree = (n: number) => `(path = ?${n} or (path >= ?${n + 1} and path < ?${n + 2}))`;

/**
 * Every statement the kernel runs. Each is one search in an index: a test asks the store
 * for its plan of each and fails when one of them reads the whole table.
 */
export const STATEMENTS = {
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
  // P2, P3, P12. A permission is answered with these, step by step in #holds: the grant a
  // list has for a name, the memberships of a user, whether a parent has a child of a name
  // and a type. Each is one search, and none of them grows with the length of a grant list.
  // Written as one statement with joins, the same rule was planned by the store as a read
  // of the whole index: 1.6 ms a question instead of 36 µs, at 100,000 atoms.
  grant: "select type, json_extract(doc, '$.role_id') as role_id from atom where coalesce(parent_id, '') = ? and name = ?",
  memberships: "select parent_id from atom where name = ? and type = 'atom.group.member'",
  has: "select 1 as yes from atom where coalesce(parent_id, '') = ? and name = ? and type = ?",
  setting: "select value from store where name = ?",
} as const;

export class Kernel {
  /** Where the copy of the store went, when opening it meant an upgrade. */
  readonly copy: string | null;
  readonly #db: Database;
  readonly #file: string;
  readonly #format: number;
  readonly #marks: Marks;
  readonly #inOne: ReturnType<Database["transaction"]>;
  #closed = false;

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
  readonly #grant: Statement<Grant, [string, string]>;
  readonly #memberships: Statement<{ parent_id: string | null }, [string]>;
  readonly #has: Statement<{ yes: number }, [string, string, string]>;

  constructor(db: Database, file: string, format: number, copy: string | null = null) {
    this.#db = db;
    this.#file = file;
    this.#format = format;
    this.copy = copy;
    this.#inOne = db.transaction((work: () => unknown) => work());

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
    this.#memberships = db.prepare(STATEMENTS.memberships);
    this.#has = db.prepare(STATEMENTS.has);

    const key = db.prepare<{ value: string }, [string]>(STATEMENTS.setting).get("mark_key");
    if (!key) throw new AtomError("store.failed", `${file}: the store has no key for its marks`);
    this.#marks = new Marks(key.value);
  }

  /** Opens the store in `file`, or a store in memory when no file is given. */
  static open(file = ":memory:", options?: StoreOptions): Kernel {
    const { db, format, copy } = openStore(file, options);
    try {
      return new Kernel(db, file, format, copy);
    } catch (error) {
      db.close(true);
      throw nameOf(error, file);
    }
  }

  /** Runs several operations as one: either all of them hold or none. */
  transaction<T>(work: () => T): T {
    return this.#writing(work);
  }

  create(atom: NewAtom, by?: Id): Atom {
    return this.#writing(() => {
      if (typeof atom !== "object" || atom === null) throw new AtomError("input.invalid", "an atom to create: an object");
      const parent_id = textOrNull(atom.parent_id, "parent_id");
      const said = readDoc(atom.doc);
      const config = readConfig(atom.config);
      const urn = readUrn(atom.urn);
      const maker = textOrNothing(by, "by");

      let parentPath: string | null = null;
      if (parent_id !== null) {
        const parent = this.#place.get(parent_id);
        if (!parent) throw new AtomError("atom.parent_not_found", parent_id);
        if (levelOf(parent.path) >= DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);
        parentPath = parent.path;
      }
      if (this.#child.get(parent_id ?? ROOTS, said.name)) throw new AtomError("atom.name_taken", said.name);
      if (urn !== null && this.#placeByUrn.get(urn)) throw new AtomError("atom.urn_taken", urn);

      const id = newId();
      const now = new Date().toISOString();
      const row: Row = {
        id,
        parent_id,
        path: pathUnder(parentPath, id),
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
    return this.#asking(() => {
      const row = this.#get.get(text(id, "id"));
      return row ? toAtom(row) : null;
    });
  }

  child(parent_id: Id | null, name: string): Atom | null {
    return this.#asking(() => {
      const row = this.#child.get(textOrNull(parent_id, "parent_id") ?? ROOTS, text(name, "name"));
      return row ? toAtom(row) : null;
    });
  }

  /** H14. A page of the children of `parent_id`, in the order of their names. */
  children(parent_id: Id | null, page?: PageRequest): Page {
    return this.#asking(() => {
      const parent = textOrNull(parent_id, "parent_id") ?? ROOTS;
      const list = `children:${parent}`;
      const { after, limit } = asked(page);
      const from = after === null ? ROOTS : this.#marks.open(list, after);
      const rows = this.#children.all(parent, from, limit + 1);
      const more = rows.length > limit;
      const kept = more ? rows.slice(0, limit) : rows;
      return { atoms: kept.map(toAtom), next: more ? this.#marks.seal(list, kept[kept.length - 1]!.name) : null };
    });
  }

  /** H16. A page of the atom and everything below it: each atom after the one it is in. */
  subtree(id: Id, page?: PageRequest): Page {
    return this.#reading(() => {
      const list = `subtree:${text(id, "id")}`;
      const { after, limit } = asked(page);
      const from = after === null ? null : this.#marks.open(list, after);
      const top = this.#get.get(id);
      if (!top) return { atoms: [], next: null };

      // The atom itself opens the list; what is below it is the range that follows. A mark
      // holds the path an atom had when the page was read: when the subtree has been moved
      // since, the mark is outside the range, and the list ends.
      const { lower, upper } = below(top.path);
      const rows = from === null ? [top] : [];
      rows.push(...this.#range.all(from === null ? lower : from, upper, limit + 1 - rows.length));
      const more = rows.length > limit;
      const kept = more ? rows.slice(0, limit) : rows;
      return { atoms: kept.map(toAtom), next: more ? this.#marks.seal(list, kept[kept.length - 1]!.path) : null };
    });
  }

  /** R8, R11. */
  byUrn(urn: string): Atom | null {
    return this.#asking(() => {
      const row = this.#byUrn.get(text(urn, "urn"));
      return row ? toAtom(row) : null;
    });
  }

  update(id: Id, change: AtomChange, by?: Id): Atom {
    return this.#writing(() => {
      if (typeof change !== "object" || change === null) throw new AtomError("input.invalid", "a change: an object");
      const row = this.#existing(text(id, "id"));
      const maker = textOrNothing(by, "by");
      if (change.expecting !== undefined && change.expecting !== row.revision) throw new AtomError("atom.changed", id);

      const said = change.doc === undefined ? null : readDoc(change.doc);
      if (said && said.name !== row.name && this.#child.get(row.parent_id ?? ROOTS, said.name)) {
        throw new AtomError("atom.name_taken", said.name);
      }
      const config = change.config === undefined ? row.config : readConfig(change.config);
      const urn = change.urn === undefined ? row.urn : readUrn(change.urn);
      if (urn !== null && urn !== row.urn && this.#placeByUrn.get(urn)) throw new AtomError("atom.urn_taken", urn);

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
      const row = this.#existing(text(id, "id"));
      const to = textOrNull(parent_id, "parent_id");
      const maker = textOrNothing(by, "by");
      const { lower, upper } = below(row.path);

      let parentPath: string | null = null;
      if (to !== null) {
        const parent = this.#place.get(to);
        if (!parent) throw new AtomError("atom.parent_not_found", to);
        if (isAtOrUnder(parent.path, row.path)) throw new AtomError("atom.cycle", `${id} under ${to}`);
        parentPath = parent.path;
      }
      // H17: the deepest atom of what is moved, where it would come to lie.
      const below_it = (this.#deepest.get(row.path, lower, upper)!.n ?? 0) + 1 - levelOf(row.path);
      const level = (parentPath === null ? 0 : levelOf(parentPath)) + 1;
      if (level + below_it > DEPTH_LIMIT) throw new AtomError("atom.too_deep", `at most ${DEPTH_LIMIT} levels`);

      const sibling = this.#child.get(to ?? ROOTS, row.name);
      if (sibling && sibling.id !== id) throw new AtomError("atom.name_taken", row.name);

      const path = pathUnder(parentPath, id);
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
      const permission_id = this.#permission(permission);
      const atom = this.#place.get(text(atom_id, "atom_id"));
      if (!atom) return false;
      const who = this.#who();
      if (!who) return false;
      const list = this.#governing(who, atom.path);
      return list !== null && this.#holds(who, list, user, permission_id);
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
      const list = `childrenAs:${parent ?? ROOTS}:${user}:${permission_id}`;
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
      const permitted = (grants: Id): boolean => {
        let verdict = verdicts.get(grants);
        if (verdict === undefined) {
          verdict = this.#holds(who, grants, user, permission_id);
          verdicts.set(grants, verdict);
        }
        return verdict;
      };

      const seen: Place[] = [];
      // What is shown is read whole only now, in one search, and put back in the order it was seen in.
      const page_of = (next: string | null): Page => {
        const whole = new Map(this.#byIds.all(JSON.stringify(seen.map(place => place.id))).map(row => [row.id, row]));
        return { atoms: seen.map(place => toAtom(whole.get(place.id)!)), next };
      };

      let left = LOOK_AT_MOST;
      for (;;) {
        const step = Math.min(Math.max(limit + 1, PAGE), PAGE_LIMIT, left);
        const looked = this.#look.all(parent ?? ROOTS, cursor, step);
        left -= looked.length;

        const own = new Map(this.#listsFor.all(who.lists, JSON.stringify(looked.map(place => place.id))).map(found => [found.name, found.id]));
        for (const place of looked) {
          const grants = own.get(place.id) ?? inherited;
          if (grants !== null && permitted(grants)) {
            // One more than the page holds: the list goes on after the last atom of the page.
            if (seen.length === limit) return page_of(this.#marks.seal(list, seen[limit - 1]!.name));
            seen.push(place);
          }
          cursor = place.name;
        }

        if (looked.length < step) return page_of(null);
        // Enough looked at for one answer. The mark may stand for a child the user may not
        // see; it is sealed, and says only that the list goes on.
        if (left <= 0) return page_of(this.#marks.seal(list, cursor));
      }
    });
  }

  /** A setting of the store, for looking at. */
  pragma(name: "synchronous" | "fullfsync" | "journal_mode" | "user_version" | "busy_timeout"): unknown {
    const statement = PRAGMAS[name];
    if (!statement) throw new AtomError("input.invalid", "pragma: one of " + Object.keys(PRAGMAS).join(", "));
    return this.#asking(() => {
      const row = this.#db.query(statement).get() as Record<string, unknown> | null;
      return row ? Object.values(row)[0] : null;
    });
  }

  /** Lets go of the store. Every operation after it fails with `store.closed`. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close(true);
  }

  /** One question to the store. Its failures leave with a name. */
  #asking<T>(work: () => T): T {
    if (this.#closed) throw new AtomError("store.closed", this.#file);
    try {
      return work();
    } catch (error) {
      throw nameOf(error);
    }
  }

  /** Several questions, answered from one state of the store. */
  #reading<T>(work: () => T): T {
    return this.#asking(() => (this.#db.inTransaction ? work() : (this.#inOne(() => this.#current(work)) as T)));
  }

  /** What an operation checks and what it writes, as one. */
  #writing<T>(work: () => T): T {
    return this.#asking(() => (this.#db.inTransaction ? work() : (this.#inOne.immediate(() => this.#current(work)) as T)));
  }

  /** ST12: an Atom that is open stops when the store has been brought to another format. */
  #current<T>(work: () => T): T {
    const format = formatOf(this.#db);
    if (format !== this.#format) throw tooNew(this.#file, format, this.#format);
    return work();
  }

  #existing(id: Id): Row {
    const row = this.#get.get(id);
    if (!row) throw new AtomError("atom.not_found", id);
    return row;
  }

  /** P8. */
  #permission(name: string): Id {
    const folder = this.#placeByUrn.get("permissions");
    const permission = folder ? this.#child.get(folder.id, text(name, "permission")) : null;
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
   * member of, whose role holds the permission. It asks the list for the user and for
   * each group of the user, so its work grows with the groups of one user and not with
   * the length of the list.
   */
  #holds(who: Who, list: Id, user_id: Id, permission_id: Id): boolean {
    const direct = this.#grant.get(list, user_id);
    if (direct && direct.type === "atom.rbac.user" && this.#roleHolds(who, direct.role_id, permission_id)) return true;

    for (const membership of this.#memberships.iterate(user_id)) {
      const group = this.#groupOf(who, membership.parent_id);
      if (!group) continue;
      const grant = this.#grant.get(list, group);
      if (grant && grant.type === "atom.rbac.group" && this.#roleHolds(who, grant.role_id, permission_id)) return true;
    }
    return false;
  }

  /** P12: a role is an `atom.role` under `roles`. */
  #roleHolds(who: Who, role_id: unknown, permission_id: Id): boolean {
    if (typeof role_id !== "string" || who.roles === null) return false;
    const role = this.#place.get(role_id);
    if (!role || role.type !== "atom.role" || role.parent_id !== who.roles) return false;
    return this.#has.get(role_id, permission_id, "atom.role.permission") !== null;
  }

  /** P12: a group is an `atom.group` under `groups`; its members are in its member folder. */
  #groupOf(who: Who, folder_id: string | null): Id | null {
    if (folder_id === null || who.groups === null) return null;
    const folder = this.#place.get(folder_id);
    if (!folder || folder.type !== "atom.group.member.folder" || folder.parent_id === null) return null;
    const group = this.#place.get(folder.parent_id);
    if (!group || group.type !== "atom.group" || group.parent_id !== who.groups) return null;
    return group.id;
  }
}

interface Who {
  /** The folder of the grant lists. */
  lists: Id;
  roles: Id | null;
  groups: Id | null;
}

const PRAGMAS: Record<string, string> = {
  synchronous: "PRAGMA synchronous",
  fullfsync: "PRAGMA fullfsync",
  journal_mode: "PRAGMA journal_mode",
  user_version: "PRAGMA user_version",
  busy_timeout: "PRAGMA busy_timeout",
};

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

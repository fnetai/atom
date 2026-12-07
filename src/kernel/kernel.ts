// The kernel: atoms, the hierarchy and permissions on a store in the same process.
//
// Its operations are synchronous. One operation is one transaction on one thread, so
// nothing comes between what it checks and what it writes (ST1). `asModel` gives the same
// kernel the shape the contract is written against.

import type { Database, Statement } from "bun:sqlite";
import { AtomError, type Atom, type AtomChange, type Id, type JsonObject, type Model, type NewAtom } from "../../contract/model";
import { below, isAtOrUnder, newId, pathUnder, readDoc, SEPARATOR } from "./rules";
import { openStore, type Plan } from "./store";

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
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
};

interface ListRow {
  id: string;
  name: string;
}

const ROOTS = ""; // what the roots are children of, where the store needs a value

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
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
}

const inSubtree = (n: number) => `(path = ?${n} or (path >= ?${n + 1} and path < ?${n + 2}))`;

/**
 * Every statement the kernel runs. Each is one search in an index: a test asks the store
 * for its plan of each and fails when one of them reads the whole table.
 */
export const STATEMENTS = {
  get: "select * from atom where id = ?",
  child: "select * from atom where coalesce(parent_id, '') = ? and name = ?",
  children: "select * from atom where coalesce(parent_id, '') = ? order by name",
  subtree: `select * from atom where ${inSubtree(1)} order by path`,
  byUrn: "select * from atom where urn = ? limit 1",
  insert: `insert into atom (id, parent_id, path, name, type, system, doc, config, urn, created_at, updated_at, created_by, updated_by)
           values ($id, $parent_id, $path, $name, $type, $system, $doc, $config, $urn, $created_at, $updated_at, $created_by, $updated_by)`,
  write: "update atom set name = ?, type = ?, system = ?, doc = ?, config = ?, urn = ?, updated_at = ?, updated_by = ? where id = ?",
  reparent: "update atom set parent_id = ?, updated_at = ?, updated_by = ? where id = ?",
  // H7: the new path of the moved atom, then what followed the old one.
  repath: `update atom set path = ?1 || substr(path, ?2) where ${inSubtree(3)}`,
  count: `select count(*) as n from atom where ${inSubtree(1)}`,
  delete: `delete from atom where ${inSubtree(1)}`,
  // P9: the grant lists (children of the rbac folder ?1) of the atoms of a subtree.
  listsOf: `select path from atom where coalesce(parent_id, '') = ?1 and name in (select id from atom where ${inSubtree(2)})`,
  // The grant lists (children of the rbac folder ?1) of the atoms whose ids are in the JSON array ?2.
  listsOnPath: `select id, name from atom
                where coalesce(parent_id, '') = ?1 and type = 'atom.rbac' and name in (select value from json_each(?2))`,
  // The grant lists (children of the rbac folder ?1) of the children of ?2.
  listsOfChildren: `select id, name from atom
                    where coalesce(parent_id, '') = ?1 and type = 'atom.rbac'
                      and name in (select id from atom where coalesce(parent_id, '') = ?2)`,
  // The grants of a grant list, the member folders of a group, and whether a parent has a
  // child of a name and a type. A permission is answered with these, step by step in
  // #holds. Written as one statement with joins, the same rule was planned by the store
  // as a read of the whole index: 1.6 ms a question instead of 36 µs, at 100,000 atoms.
  grants: "select name, type, json_extract(doc, '$.role_id') as role_id from atom where coalesce(parent_id, '') = ?",
  memberFolders: "select id from atom where coalesce(parent_id, '') = ? and type = 'atom.group.member.folder'",
  has: "select 1 as yes from atom where coalesce(parent_id, '') = ? and name = ? and type = ?",
} as const;

export class Kernel {
  /** Where the copy of the store went, when opening it meant an upgrade. */
  readonly copy: string | null;
  readonly #db: Database;
  readonly #inOne: ReturnType<Database["transaction"]>;

  readonly #get: Statement<Row, [string]>;
  readonly #child: Statement<Row, [string, string]>;
  readonly #children: Statement<Row, [string]>;
  readonly #subtree: Statement<Row, [string, string, string]>;
  readonly #byUrn: Statement<Row, [string]>;
  readonly #insert: Statement<unknown, [Row]>;
  readonly #write: Statement<unknown, [string, string, number, string, string | null, string | null, string, string | null, string]>;
  readonly #reparent: Statement<unknown, [string | null, string, string | null, string]>;
  readonly #repath: Statement<unknown, [string, number, string, string, string]>;
  readonly #count: Statement<{ n: number }, [string, string, string]>;
  readonly #delete: Statement<unknown, [string, string, string]>;
  readonly #listsOf: Statement<{ path: string }, [string, string, string, string]>;
  readonly #listsOnPath: Statement<ListRow, [string, string]>;
  readonly #listsOfChildren: Statement<ListRow, [string, string]>;
  readonly #grants: Statement<{ name: string; type: string; role_id: unknown }, [string]>;
  readonly #memberFolders: Statement<{ id: string }, [string]>;
  readonly #has: Statement<{ yes: number }, [string, string, string]>;

  constructor(db: Database, copy: string | null = null) {
    this.#db = db;
    this.copy = copy;
    this.#inOne = db.transaction((work: () => unknown) => work());

    this.#get = db.prepare(STATEMENTS.get);
    this.#child = db.prepare(STATEMENTS.child);
    this.#children = db.prepare(STATEMENTS.children);
    this.#subtree = db.prepare(STATEMENTS.subtree);
    this.#byUrn = db.prepare(STATEMENTS.byUrn);
    this.#insert = db.prepare(STATEMENTS.insert);
    this.#write = db.prepare(STATEMENTS.write);
    this.#reparent = db.prepare(STATEMENTS.reparent);
    this.#repath = db.prepare(STATEMENTS.repath);
    this.#count = db.prepare(STATEMENTS.count);
    this.#delete = db.prepare(STATEMENTS.delete);
    this.#listsOf = db.prepare(STATEMENTS.listsOf);
    this.#listsOnPath = db.prepare(STATEMENTS.listsOnPath);
    this.#listsOfChildren = db.prepare(STATEMENTS.listsOfChildren);
    this.#grants = db.prepare(STATEMENTS.grants);
    this.#memberFolders = db.prepare(STATEMENTS.memberFolders);
    this.#has = db.prepare(STATEMENTS.has);
  }

  /** Opens the store in `file`, or a store in memory when no file is given. */
  static open(file = ":memory:", plan?: Plan): Kernel {
    const { db, copy } = openStore(file, plan);
    return new Kernel(db, copy);
  }

  /** Runs several operations as one: either all of them hold or none. */
  transaction<T>(work: () => T): T {
    return this.#inOne.immediate(work) as T;
  }

  create(atom: NewAtom, by?: Id): Atom {
    return this.transaction(() => {
      const named = readDoc(atom.doc);
      let parentPath: string | null = null;
      if (atom.parent_id !== null) {
        const parent = this.#get.get(atom.parent_id);
        if (!parent) throw new AtomError("atom.parent_not_found", atom.parent_id);
        parentPath = parent.path;
      }
      if (this.#child.get(atom.parent_id ?? ROOTS, named.name)) throw new AtomError("atom.name_taken", named.name);

      const id = newId();
      const now = new Date().toISOString();
      const row: Row = {
        id,
        parent_id: atom.parent_id,
        path: pathUnder(parentPath, id),
        name: named.name,
        type: named.type,
        system: named.system ? 1 : 0,
        doc: JSON.stringify(atom.doc),
        config: atom.config == null ? null : JSON.stringify(atom.config),
        urn: atom.urn ?? null,
        created_at: now,
        updated_at: now,
        created_by: by ?? null,
        updated_by: by ?? null,
      };
      this.#insert.run(row);
      return toAtom(row);
    });
  }

  get(id: Id): Atom | null {
    const row = this.#get.get(id);
    return row ? toAtom(row) : null;
  }

  child(parent_id: Id | null, name: string): Atom | null {
    const row = this.#child.get(parent_id ?? ROOTS, name);
    return row ? toAtom(row) : null;
  }

  children(parent_id: Id | null): Atom[] {
    return this.#children.all(parent_id ?? ROOTS).map(toAtom);
  }

  subtree(id: Id): Atom[] {
    const row = this.#get.get(id);
    if (!row) return [];
    const { lower, upper } = below(row.path);
    return this.#subtree.all(row.path, lower, upper).map(toAtom);
  }

  byUrn(urn: string): Atom | null {
    const row = this.#byUrn.get(urn);
    return row ? toAtom(row) : null;
  }

  update(id: Id, change: AtomChange, by?: Id): Atom {
    return this.transaction(() => {
      const row = this.#existing(id);
      const doc = change.doc === undefined ? row.doc : JSON.stringify(change.doc);
      const named = readDoc(JSON.parse(doc) as JsonObject);
      if (named.name !== row.name && this.#child.get(row.parent_id ?? ROOTS, named.name)) {
        throw new AtomError("atom.name_taken", named.name);
      }
      const config = change.config === undefined ? row.config : change.config === null ? null : JSON.stringify(change.config);
      const urn = change.urn === undefined ? row.urn : change.urn;
      const updated: Row = {
        ...row,
        name: named.name,
        type: named.type,
        system: named.system ? 1 : 0,
        doc,
        config,
        urn,
        updated_at: later(row.updated_at),
        updated_by: by ?? row.updated_by,
      };
      this.#write.run(updated.name, updated.type, updated.system, doc, config, urn, updated.updated_at, updated.updated_by, id);
      return toAtom(updated);
    });
  }

  move(id: Id, parent_id: Id | null, by?: Id): Atom {
    return this.transaction(() => {
      const row = this.#existing(id);
      let parentPath: string | null = null;
      if (parent_id !== null) {
        const parent = this.#get.get(parent_id);
        if (!parent) throw new AtomError("atom.parent_not_found", parent_id);
        if (isAtOrUnder(parent.path, row.path)) throw new AtomError("atom.cycle", `${id} under ${parent_id}`);
        parentPath = parent.path;
      }
      const sibling = this.#child.get(parent_id ?? ROOTS, row.name);
      if (sibling && sibling.id !== id) throw new AtomError("atom.name_taken", row.name);

      const path = pathUnder(parentPath, id);
      const { lower, upper } = below(row.path);
      this.#repath.run(path, row.path.length + 1, row.path, lower, upper);
      const updated_at = later(row.updated_at);
      const updated_by = by ?? row.updated_by;
      this.#reparent.run(parent_id, updated_at, updated_by, id);
      return toAtom({ ...row, parent_id, path, updated_at, updated_by });
    });
  }

  remove(id: Id): number {
    return this.transaction(() => {
      const row = this.#existing(id);
      const { lower, upper } = below(row.path);
      const removed = this.#count.get(row.path, lower, upper)!.n;

      // P9: the grant lists of what goes, go too.
      const lists = this.#byUrn.get("rbac");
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
    const permission_id = this.#permission(permission);
    const row = this.#get.get(atom_id);
    if (!row) return false;
    const list = this.#governing(row.path);
    return list !== null && this.#holds(list, user_id, permission_id);
  }

  childrenAs(user_id: Id, permission: string, parent_id: Id | null): Atom[] {
    const permission_id = this.#permission(permission);
    const lists = this.#byUrn.get("rbac");
    if (!lists) return [];

    // P4: a child is governed by its own grant list when it has one, and else by what governs its parent.
    let inherited: Id | null = null;
    if (parent_id !== null) {
      const parent = this.#get.get(parent_id);
      if (!parent) return [];
      inherited = this.#governing(parent.path);
    }
    const own = new Map(this.#listsOfChildren.all(lists.id, parent_id ?? ROOTS).map(list => [list.name, list.id]));

    const verdicts = new Map<Id, boolean>();
    const permitted = (list: Id): boolean => {
      let verdict = verdicts.get(list);
      if (verdict === undefined) {
        verdict = this.#holds(list, user_id, permission_id);
        verdicts.set(list, verdict);
      }
      return verdict;
    };

    const rows = this.#children.all(parent_id ?? ROOTS).filter(row => {
      const list = own.get(row.id) ?? inherited;
      return list !== null && permitted(list);
    });
    return rows.map(toAtom);
  }

  close(): void {
    this.#db.close();
  }

  #existing(id: Id): Row {
    const row = this.#get.get(id);
    if (!row) throw new AtomError("atom.not_found", id);
    return row;
  }

  /** P8. */
  #permission(name: string): Id {
    const folder = this.#byUrn.get("permissions");
    const permission = folder ? this.#child.get(folder.id, name) : null;
    if (!permission || permission.type !== "atom.permission") throw new AtomError("permission.unknown", name);
    return permission.id;
  }

  /**
   * P2, P3: whether the grant list has a grant, to the user or to a group the user is a
   * member of, whose role holds the permission.
   */
  #holds(list: Id, user_id: Id, permission_id: Id): boolean {
    for (const grant of this.#grants.all(list)) {
      const reaches =
        grant.type === "atom.rbac.user" ? grant.name === user_id : grant.type === "atom.rbac.group" && this.#isMember(grant.name, user_id);
      if (!reaches || typeof grant.role_id !== "string") continue;
      if (this.#has.get(grant.role_id, permission_id, "atom.role.permission")) return true;
    }
    return false;
  }

  #isMember(group_id: Id, user_id: Id): boolean {
    for (const folder of this.#memberFolders.all(group_id)) {
      if (this.#has.get(folder.id, user_id, "atom.group.member")) return true;
    }
    return false;
  }

  /** P1, P4: the grant list of the nearest atom on the path that has one. */
  #governing(path: string): Id | null {
    const lists = this.#byUrn.get("rbac");
    if (!lists) return null;
    const ids = path.split(SEPARATOR);
    let nearest: Id | null = null;
    let depth = -1;
    for (const list of this.#listsOnPath.all(lists.id, JSON.stringify(ids))) {
      const at = ids.lastIndexOf(list.name);
      if (at > depth) {
        depth = at;
        nearest = list.id;
      }
    }
    return nearest;
  }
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
    children: async parent_id => kernel.children(parent_id),
    subtree: async id => kernel.subtree(id),
    byUrn: async urn => kernel.byUrn(urn),
    update: async (id, change, by) => kernel.update(id, change, by),
    move: async (id, parent_id, by) => kernel.move(id, parent_id, by),
    remove: async id => kernel.remove(id),
    can: async (user_id, permission, atom_id) => kernel.can(user_id, permission, atom_id),
    childrenAs: async (user_id, permission, parent_id) => kernel.childrenAs(user_id, permission, parent_id),
    close: async () => kernel.close(),
  };
}

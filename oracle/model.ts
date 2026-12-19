// The old Atom as a Model: its PostgreSQL schema (fnetai/atom-db, queries/default), used
// the way its API (fnetai/atom-api) used it. It is here to answer one question: what did
// the old Atom do? Nothing in the new Atom is built on it.
//
// It adds nothing to the old behaviour except names for its failures, lists in pages (the
// old API gave a list whole and in no order), and one `distinct`: the old view returns an
// atom once for every role that gives the permission. The old Atom does not count the
// changes of an atom: `revision` is always 0 here.

import { SQL } from "bun";
import {
  AtomError,
  NAME_LIMIT,
  PAGE,
  PAGE_LIMIT,
  type Atom,
  type Asked,
  type AtomChange,
  type Id,
  type JsonObject,
  type Model,
  type NewAtom,
  type Page,
  type PageRequest,
} from "../contract/model";

interface Row {
  id: string;
  parent_id: string | null;
  path: string;
  name: string | null;
  type: string | null;
  system: boolean | null;
  doc: JsonObject;
  config: JsonObject | null;
  urn: string | null;
  created_at: Date;
  updated_at: Date;
  created_by?: string | null;
  updated_by?: string | null;
}

const UNIQUE = "23505";
const FOREIGN_KEY = "23503";


/** T14: how many a read of the types asks for: a whole number from 1 to 1,000, as the kernel asks. */
function counted(n: unknown, most = 1000): void {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > most) throw new AtomError("input.invalid", `a whole number from 1 to ${most}`);
}
export function openOracle(url: string): Model {
  const sql = new SQL(url);

  const toAtom = (row: Row): Atom => ({
    id: row.id,
    parent_id: row.parent_id,
    path: row.path.split("."),
    name: row.name ?? "",
    type: row.type ?? "",
    system: row.system === true,
    doc: row.doc,
    config: row.config,
    urn: row.urn,
    revision: 0,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    created_by: row.created_by ?? null,
    updated_by: row.updated_by ?? null,
  });

  const named = (error: unknown): never => {
    if (error instanceof SQL.PostgresError) {
      if (error.errno === UNIQUE) throw new AtomError("atom.name_taken", error.message);
      if (error.errno === FOREIGN_KEY) throw new AtomError("atom.parent_not_found", error.message);
    }
    throw error;
  };

  const get = async (id: Id): Promise<Atom | null> => {
    const rows: Row[] = await sql`select * from atom where id = ${id}`;
    return rows[0] ? toAtom(rows[0]) : null;
  };

  const existing = async (id: Id): Promise<Atom> => {
    const atom = await get(id);
    if (!atom) throw new AtomError("atom.not_found", id);
    return atom;
  };

  const permissionId = async (name: string): Promise<Id> => {
    const rows: { id: string }[] = await sql`
      select a.id from atom a
        join atom folder on folder.id = a.parent_id and folder.urn = 'permissions'
      where a.type = 'atom.permission' and a.name = ${name}`;
    if (!rows[0]) throw new AtomError("permission.unknown", name);
    return rows[0].id;
  };

  /** The interface of the-agents.md: the old Atom has no agents, so who asked is its user alone. */
  const userOf = (asked?: Asked): Id | undefined => (typeof asked === "object" && asked !== null ? asked.for : asked);

  return {
    async create(atom: NewAtom, asked?: Asked) {
      const by = userOf(asked);
      try {
        const rows: Row[] = await sql`
          insert into atom (id, parent_id, doc, config, urn, created_by, updated_by)
          values (newhashid(), ${atom.parent_id}, ${atom.doc}, ${atom.config ?? null}, ${atom.urn ?? null}, ${by ?? null}, ${by ?? null})
          returning *`;
        return toAtom(rows[0]!);
      } catch (error) {
        return named(error);
      }
    },

    get,

    async child(parent_id, name) {
      const rows: Row[] =
        parent_id === null
          ? await sql`select * from atom where parent_id is null and name = ${name}`
          : await sql`select * from atom where parent_id = ${parent_id} and name = ${name}`;
      return rows[0] ? toAtom(rows[0]) : null;
    },

    async children(parent_id, page) {
      const { after, limit } = asked(page);
      const rows: Row[] =
        parent_id === null
          ? await sql`select * from atom where parent_id is null and name collate "C" > ${after} order by name collate "C" limit ${limit + 1}`
          : await sql`select * from atom where parent_id = ${parent_id} and name collate "C" > ${after} order by name collate "C" limit ${limit + 1}`;
      return paged(rows.map(toAtom), limit, atom => atom.name);
    },

    async subtree(id, page) {
      const { after, limit } = asked(page);
      const rows: Row[] = await sql`
        select * from atom
        where path <@ (select path from atom where id = ${id}) and path::text collate "C" > ${after}
        order by path::text collate "C" limit ${limit + 1}`;
      return paged(rows.map(toAtom), limit, atom => atom.path.join("."));
    },

    async byUrn(urn) {
      const rows: Row[] = await sql`select * from atom where urn = ${urn} limit 1`;
      return rows[0] ? toAtom(rows[0]) : null;
    },

    async update(id, change: AtomChange, asked?: Asked) {
      const by = userOf(asked);
      const now = await existing(id);
      const doc = change.doc ?? now.doc;
      const config = change.config === undefined ? now.config : change.config;
      const urn = change.urn === undefined ? now.urn : change.urn;
      if (change.expecting !== undefined) throw new AtomError("atom.changed", "the old Atom does not count the changes of an atom");
      try {
        const rows: Row[] = await sql`
          update atom set doc = ${doc}, config = ${config}, urn = ${urn}, updated_by = ${by ?? now.updated_by}
          where id = ${id} returning *`;
        return toAtom(rows[0]!);
      } catch (error) {
        return named(error);
      }
    },

    async move(id, parent_id, asked?: Asked) {
      const by = userOf(asked);
      const now = await existing(id);
      try {
        await sql`update atom set parent_id = ${parent_id}, updated_by = ${by ?? now.updated_by} where id = ${id}`;
      } catch (error) {
        return named(error);
      }
      return existing(id);
    },

    async remove(id) {
      await existing(id);
      const counted: { n: number }[] = await sql`select count(*)::int as n from atom where path <@ (select path from atom where id = ${id})`;
      await sql`delete from atom where id = ${id}`;
      return counted[0]!.n;
    },

    async changes() {
      // C1 to C9 are rules of kind new.
      throw new Error("the old Atom keeps no record of changes (C1)");
    },

    async can(user_id, permission, atom_id) {
      const permission_id = await permissionId(permission);
      const rows: { permitted: boolean }[] = await sql`select hasAtomPermission(${user_id}, ${permission_id}, ${atom_id}) as permitted`;
      return rows[0]?.permitted === true;
    },

    async childrenAs(user_id, permission, parent_id, page, also) {
      // P19 is a rule of kind new: the old Atom answers one permission at a time.
      if (also !== undefined) throw new Error("the old Atom does not answer a second permission (P19)");
      const { after, limit } = asked(page);
      const permission_id = await permissionId(permission);
      const rows: Row[] =
        parent_id === null
          ? await sql`
              select * from (select distinct on (id) * from atom_with_rbac
                             where permission_id = ${permission_id} and user_id = ${user_id} and parent_id is null) seen
              where name collate "C" > ${after} order by name collate "C" limit ${limit + 1}`
          : await sql`
              select * from (select distinct on (id) * from atom_with_rbac
                             where permission_id = ${permission_id} and user_id = ${user_id} and parent_id = ${parent_id}) seen
              where name collate "C" > ${after} order by name collate "C" limit ${limit + 1}`;
      return paged(rows.map(toAtom), limit, atom => atom.name);
    },

    async governing() {
      // P21 is a rule of kind new.
      throw new Error("the old Atom does not say what governs an atom (P21)");
    },

    async listedBelow() {
      // P22 is a rule of kind new.
      throw new Error("the old Atom does not list the atoms with a grant list below one (P22)");
    },

    async ofTypeAtLeast(type, n) {
      counted(n, 100_000);
      const rows = await sql`select 1 from atom where type = ${type} limit 1 offset ${n - 1}`;
      return rows.length > 0;
    },

    async childrenOfTypeAtLeast(parent_id, type, n) {
      counted(n, 100_000);
      const rows =
        parent_id === null
          ? await sql`select 1 from atom where parent_id is null and type = ${type} limit 1 offset ${n - 1}`
          : await sql`select 1 from atom where parent_id = ${parent_id} and type = ${type} limit 1 offset ${n - 1}`;
      return rows.length > 0;
    },

    async typesOfChildren(parent_id, limit) {
      counted(limit);
      const rows: { type: string }[] =
        parent_id === null
          ? await sql`select distinct type collate "C" as type from atom where parent_id is null order by 1 limit ${limit}`
          : await sql`select distinct type collate "C" as type from atom where parent_id = ${parent_id} order by 1 limit ${limit}`;
      // The old Atom allows an atom without a type; it is read as the empty text, as elsewhere here.
      return rows.map(row => row.type ?? "");
    },

    async namesOfChildren(parent_id, limit, after) {
      counted(limit);
      if (after !== undefined && (typeof after !== "string" || after === "" || !after.isWellFormed() || Buffer.byteLength(after) > NAME_LIMIT)) {
        throw new AtomError("input.invalid", "after: text a name could be");
      }
      const from = after ?? "";
      const rows: { name: string }[] =
        parent_id === null
          ? await sql`select name from atom where parent_id is null and name collate "C" > ${from} order by name collate "C" limit ${limit}`
          : await sql`select name from atom where parent_id = ${parent_id} and name collate "C" > ${from} order by name collate "C" limit ${limit}`;
      return rows.map(row => row.name);
    },

    async subtreeAs() {
      // P20 is a rule of kind new: the old Atom has no such question.
      throw new Error("the old Atom does not list a subtree as a user (P20)");
    },

    async findAs() {
      // SC8 to SC11 are rules of kind new: the old Atom has no search by name of this kind.
      throw new Error("the old Atom does not find atoms by their names as a user (SC8)");
    },

    async close() {
      await sql.close();
    },
  };
}

function asked(page: PageRequest | undefined): { after: string; limit: number } {
  const limit = page?.limit ?? PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT) throw new AtomError("page.invalid", `limit ${String(page?.limit)}`);
  return { after: page?.after ?? "", limit };
}

function paged(atoms: Atom[], limit: number, mark: (atom: Atom) => string): Page {
  const more = atoms.length > limit;
  const kept = more ? atoms.slice(0, limit) : atoms;
  return { atoms: kept, next: more ? mark(kept[kept.length - 1]!) : null };
}

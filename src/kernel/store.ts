// The store in a file (or in memory): one table of atoms. See
// .justai/expert/contract/the-store-and-its-upgrades.md for the rules it keeps (ST1 to ST9).

import { Database } from "bun:sqlite";
import { AtomError } from "../../contract/model";

/** The format of the store this Atom writes. ST4. */
export const FORMAT = 1;

/**
 * ST5. The steps from one format to the next, by the format they lead to. A step is never
 * changed after a release; a new format is a new entry.
 */
const STEPS: Record<number, string[]> = {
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
};

/**
 * ST3. What is derived from the atoms. It is made at every start when it is missing, and
 * an index whose name is no longer here is dropped: changing this list is not a migration.
 * Every name starts with `atom_ix_`.
 */
const DERIVED: Record<string, string> = {
  // H2, H13: one name among the children of one parent; the roots count as children of ''.
  // Also what lists the children of a parent in the order of their names.
  atom_ix_sibling: `create unique index atom_ix_sibling on atom (coalesce(parent_id, ''), name)`,
  // H6, H7, H12: an atom and everything below it is a range of paths.
  atom_ix_path: `create unique index atom_ix_path on atom (path)`,
  // R8.
  atom_ix_urn: `create index atom_ix_urn on atom (urn) where urn is not null`,
};

/** What a store is brought to when it is opened. The tests open a store with a later plan. */
export interface Plan {
  format: number;
  steps: Record<number, string[]>;
}

export const PLAN: Plan = { format: FORMAT, steps: STEPS };

export interface Opened {
  db: Database;
  /** Where the copy went, when opening meant an upgrade of a store in a file. ST6. */
  copy: string | null;
}

/** Opens the store at `file`, or one in memory for `:memory:`, and brings it to the format of the plan. */
export function openStore(file: string, plan: Plan = PLAN): Opened {
  const inMemory = file === ":memory:";
  const db = new Database(file, { strict: true });
  let copy: string | null = null;

  try {
    if (!inMemory) db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");

    const format = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (format > plan.format) {
      throw new AtomError("store.too_new", `The store ${file} has format ${format}; this Atom reads up to ${plan.format}`);
    }

    if (format < plan.format) {
      if (format > 0 && !inMemory) {
        copy = `${file}.format-${format}.copy`;
        db.run("VACUUM INTO ?", [copy]);
      }
      db.transaction(() => {
        for (let next = format + 1; next <= plan.format; next++) {
          for (const step of plan.steps[next] ?? []) db.run(step);
        }
        db.run(`PRAGMA user_version = ${plan.format}`);
      }).immediate();
    }

    const present = (db.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%'").all() as { name: string }[]).map(
      row => row.name,
    );
    db.transaction(() => {
      for (const name of present) if (!(name in DERIVED)) db.run(`drop index ${name}`);
      for (const [name, sql] of Object.entries(DERIVED)) if (!present.includes(name)) db.run(sql);
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }

  return { db, copy };
}

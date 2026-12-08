// The store in a file (or in memory). See
// .justai/expert/contract/the-store-and-its-upgrades.md for the rules it keeps.

import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AtomError } from "../../contract/model";
import { nameOf } from "./failures";
import { newKey } from "./mark";

/** The format of the store this Atom writes. ST4. */
export const FORMAT = 2;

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
};

/**
 * ST3. What is derived from the atoms: made when a store is opened and it is missing.
 * Changing this list is not a migration. Every name starts with `atom_ix_`; an index that
 * changes gets a new name, and its old name goes to RETIRED.
 */
const DERIVED: Record<string, string> = {
  // H2, H13: one name among the children of one parent; the roots count as children of ''.
  // Also what lists the children of a parent in the order of their names. H14.
  atom_ix_sibling: `create unique index atom_ix_sibling on atom (coalesce(parent_id, ''), name)`,
  // H6, H7, H12, H16: an atom and everything below it is a range of paths.
  atom_ix_path: `create unique index atom_ix_path on atom (path)`,
  // R8, R11: a urn names one atom.
  atom_ix_urn_one: `create unique index atom_ix_urn_one on atom (urn) where urn is not null`,
  // P3, P13: the children of one parent that are of one type, such as the grants to groups in a grant list.
  atom_ix_kind: `create index atom_ix_kind on atom (coalesce(parent_id, ''), type, name)`,
};

/**
 * ST3. Indexes that an earlier Atom made and this one has no use for. They are dropped.
 * An index that is in neither list is left alone: it is of an Atom this one does not know,
 * which may have the store open.
 */
const RETIRED = ["atom_ix_urn"];

/** What a store is brought to when it is opened. The tests open a store with a later plan. */
export interface Plan {
  format: number;
  steps: Record<number, string[]>;
}

export const PLAN: Plan = { format: FORMAT, steps: STEPS };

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
  const plan = options.plan ?? PLAN;
  const wait = waitOf(options.wait);
  const inMemory = file === ":memory:";

  // ST4: a store that is refused is looked at and left alone.
  if (!inMemory) {
    const found = peek(file);
    if (found !== null && found > plan.format) throw tooNew(found, plan.format);
  }

  let db: Database;
  try {
    db = new Database(file, { strict: true });
  } catch (error) {
    throw nameOf(error, file);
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

    const copy = upgrade(db, file, plan, wait, inMemory);
    settle(db);
    return { db, format: plan.format, copy };
  } catch (error) {
    db.close(true);
    throw nameOf(error, file);
  }
}

/** ST12: the format of the store as it is now. */
export function formatOf(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

export function tooNew(found: number, read: number): AtomError {
  return new AtomError("store.too_new", `the store has format ${found}; this Atom reads up to ${read}`);
}

/**
 * ST4. The format of the store in a file, read without the right to write, so that a
 * store that turns out to be too new was not touched. Nothing when it cannot be read this
 * way (no file yet, or a file that can only be read by one who may write).
 */
function peek(file: string): number | null {
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch {
    return null;
  }
  try {
    return formatOf(db);
  } catch {
    return null;
  } finally {
    db.close(true);
  }
}

/**
 * ST5, ST6. Brings the store to the format of the plan, in one transaction: the store is
 * taken first, so that no other Atom can write; then the format is read again, a copy of
 * the store as it is written, and the steps run. Either all of it holds or the store is
 * as it was. Atoms that open an older store at the same moment wait here for the first,
 * and then find nothing left to do.
 */
function upgrade(db: Database, file: string, plan: Plan, wait: number, inMemory: boolean): string | null {
  if (formatOf(db) === plan.format) return null;

  return db
    .transaction((): string | null => {
      const format = formatOf(db);
      if (format > plan.format) throw tooNew(format, plan.format);
      if (format === plan.format) return null;

      const copy = format > 0 && !inMemory ? copyOf(file, format, wait) : null;
      for (let next = format + 1; next <= plan.format; next++) {
        for (const step of plan.steps[next] ?? []) db.run(step);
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
 */
function copyOf(file: string, format: number, wait: number): string {
  const copy = `${file}.format-${format}.copy`;
  // Whoever holds the store is the only one writing a copy: what is left of others was left by an Atom that died.
  const folder = dirname(file);
  for (const name of readdirSync(folder)) {
    if (name.startsWith(`${basename(file)}.format-`) && (name.endsWith(".part") || name.endsWith(".part-journal"))) {
      rmSync(join(folder, name), { force: true });
    }
  }

  const part = `${copy}.${Bun.randomUUIDv7()}.part`;
  try {
    const reader = new Database(file);
    try {
      reader.run(`PRAGMA busy_timeout = ${wait}`);
      reader.run("VACUUM INTO ?", [part]);
    } finally {
      reader.close(true);
    }
    synced(part);
    renameSync(part, copy);
    synced(folder);
  } finally {
    rmSync(part, { force: true });
    rmSync(`${part}-journal`, { force: true });
  }
  return copy;
}

/**
 * ST3. What the store needs beside its atoms and can make itself: the derived indexes,
 * and the key of its marks. Looked at first, and made with the store held, where it is
 * looked at again: another Atom may have made it in between.
 */
function settle(db: Database): void {
  const missing = () => {
    const present = (db.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%'").all() as { name: string }[]).map(
      row => row.name,
    );
    return {
      make: Object.keys(DERIVED).filter(name => !present.includes(name)),
      drop: RETIRED.filter(name => present.includes(name)),
      key: db.query("select 1 from store where name = 'mark_key'").get() === null,
    };
  };

  const looked = missing();
  if (looked.make.length === 0 && looked.drop.length === 0 && !looked.key) return;
  db.transaction(() => {
    const now = missing();
    for (const name of now.drop) db.run(`drop index ${name}`);
    for (const name of now.make) db.run(DERIVED[name]!);
    // P11: the key the marks of pages are sealed with. Every Atom on this store reads the same marks.
    if (now.key) db.run("insert into store (name, value) values ('mark_key', ?)", [newKey()]);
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

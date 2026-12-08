// The store in a file (or in memory). See
// .justai/expert/contract/the-store-and-its-upgrades.md for the rules it keeps.

import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { AtomError } from "../../contract/model";
import { nameOf } from "./failures";

/** The format of the store this Atom writes. ST4. */
export const FORMAT = 2;

/**
 * ST5. The steps from one format to the next, by the format they lead to. A step is never
 * changed once it is on `main`; a new format is a new entry.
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
  2: [
    // R12: an atom counts its changes. What was there has been written once, as far as anyone can say.
    `alter table atom add column revision integer not null default 1`,
    // R11: a urn names one atom. Format 1 let several atoms carry one urn and found the
    // one made first; that one keeps it, and the others, which could not be found by it, lose it.
    `update atom set urn = null
     where urn is not null and rowid not in (select min(rowid) from atom where urn is not null group by urn)`,
    // What the store has to know about itself. Not atoms: nothing here is anybody's content.
    `create table store (name text primary key, value text not null) strict`,
    // The key the marks of pages are sealed with (P11). Every Atom on this store reads the same marks.
    `insert into store (name, value) values ('mark_key', lower(hex(randomblob(32))))`,
  ],
};

/**
 * ST3. What is derived from the atoms. It is made at every start when it is missing, and
 * an index whose name is no longer here is dropped: changing this list is not a migration.
 * Every name starts with `atom_ix_`; a changed index gets a new name.
 */
const DERIVED: Record<string, string> = {
  // H2, H13: one name among the children of one parent; the roots count as children of ''.
  // Also what lists the children of a parent in the order of their names. H14.
  atom_ix_sibling: `create unique index atom_ix_sibling on atom (coalesce(parent_id, ''), name)`,
  // H6, H7, H12, H16: an atom and everything below it is a range of paths.
  atom_ix_path: `create unique index atom_ix_path on atom (path)`,
  // R8, R11: a urn names one atom.
  atom_ix_urn_one: `create unique index atom_ix_urn_one on atom (urn) where urn is not null`,
  // P3: the groups a user is a member of, without reading the grants of a list.
  atom_ix_member: `create index atom_ix_member on atom (name) where type = 'atom.group.member'`,
};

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
   * can be lost; the store stays whole. About two and a half times as fast for writes.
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
/** How often an upgrade starts over because another Atom changed the store while the copy was written. */
const ATTEMPTS = 5;

/** Opens the store at `file`, or one in memory for `:memory:`, and brings it to the format of the plan. */
export function openStore(file: string, options: StoreOptions = {}): Opened {
  const plan = options.plan ?? PLAN;
  const wait = waitOf(options.wait);
  const inMemory = file === ":memory:";

  let db: Database;
  try {
    db = new Database(file, { strict: true });
  } catch (error) {
    throw nameOf(error, file);
  }

  try {
    db.run(`PRAGMA busy_timeout = ${wait}`);

    // ST4: looked at before anything is set, so that a store that is refused is left as it is.
    const found = formatOf(db);
    if (found > plan.format) throw tooNew(file, found, plan.format);

    if (!inMemory) patiently(() => db.run("PRAGMA journal_mode = WAL"), wait);
    if (options.durability === "normal") {
      db.run("PRAGMA synchronous = NORMAL");
    } else {
      db.run("PRAGMA synchronous = FULL");
      // Where the system keeps writes back after a sync (macOS), ask it not to.
      db.run("PRAGMA fullfsync = ON");
    }

    const copy = upgrade(db, file, plan, inMemory);
    derive(db);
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

export function tooNew(file: string, found: number, read: number): AtomError {
  return new AtomError("store.too_new", `${file}: the store has format ${found}; this Atom reads up to ${read}`);
}

/**
 * ST5, ST6. Brings the store to the format of the plan: a copy first, then every step in
 * one transaction. The format is read again inside that transaction, where no other Atom
 * can write: when another one has upgraded or changed the store since the copy was
 * written, this one starts over.
 */
function upgrade(db: Database, file: string, plan: Plan, inMemory: boolean): string | null {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const format = formatOf(db);
    if (format > plan.format) throw tooNew(file, format, plan.format);
    if (format === plan.format) return null;

    const copy = format > 0 && !inMemory ? `${file}.format-${format}.copy` : null;
    // Written under a name of this attempt alone: several Atoms may be at this at once,
    // and only the one that upgrades puts its copy in place.
    const part = copy ? `${copy}.${Bun.randomUUIDv7()}.part` : null;
    const seen = changesOf(db);

    let done = false;
    try {
      if (part) {
        db.run("VACUUM INTO ?", [part]);
        synced(part);
      }
      done = db
        .transaction((): boolean => {
          if (formatOf(db) !== format || changesOf(db) !== seen) return false;
          if (part && copy) {
            renameSync(part, copy);
            synced(dirname(copy));
          }
          for (let next = format + 1; next <= plan.format; next++) {
            for (const step of plan.steps[next] ?? []) db.run(step);
          }
          db.run(`PRAGMA user_version = ${plan.format}`);
          return true;
        })
        .immediate();
    } finally {
      // The copy is in place by its own name when the upgrade began; what is left under
      // the name of this attempt is of no use to anyone.
      if (part) rmSync(part, { force: true });
    }

    if (done) return copy;
  }

  throw new AtomError("store.busy", `${file}: other Atoms kept changing the store while this one tried to upgrade it`);
}

/** ST3. Makes what is derived and missing, and drops what is no longer known, with the store held. */
function derive(db: Database): void {
  const listed = () =>
    (db.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%'").all() as { name: string }[]).map(row => row.name);
  const settled = (present: string[]) => present.length === Object.keys(DERIVED).length && present.every(name => name in DERIVED);

  if (settled(listed())) return;
  db.transaction(() => {
    // Read again: another Atom may have done it between the look and the lock.
    const present = listed();
    for (const name of present) if (!(name in DERIVED)) db.run(`drop index ${name}`);
    for (const [name, sql] of Object.entries(DERIVED)) if (!present.includes(name)) db.run(sql);
  }).immediate();
}

/** A number that changes whenever another connection has written to the store. */
function changesOf(db: Database): number {
  return (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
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

// The rules of the store. .justai/expert/contract/the-store-and-its-upgrades.md

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AtomError, CHANGES_KEPT, GROUP_GRANTS_LIMIT, PAGE_LIMIT, type ErrorCode, type Id } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { ASK_AT_MOST, asModel, Kernel, STATEMENTS, type ReadTx, type WriteTx } from "./kernel";
import { sqliteSearchSql } from "./search/sqlite";
import { LIGHT_ATOM_SQL_PG, LIGHT_ATOM_SQL_SQLITE } from "./format14";
import { FOLDING, SORTING } from "./fold";
import { Marks } from "./mark";
import { backfillSortKeysSqlite, FORMAT, NEEDS, openStore, PLAN, STEPS, type Plan } from "./store";
import { compareNames, sortKey } from "../shared/sort-key";

const folder = mkdtempSync(join(tmpdir(), "atom-store-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let count = 0;
const newFile = () => join(folder, `store-${++count}.sqlite`);
const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));
const contend = Bun.fileURLToPath(new URL("./testing/contend.ts", import.meta.url));

/** A store with one atom in it, closed. */
async function storeWithAnAtom(): Promise<{ file: string; id: string }> {
  const file = newFile();
  const kernel = await Kernel.open(file);
  const { id } = await kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } });
  await kernel.close();
  return { file, id };
}

function formatOf(file: string): number {
  // Not read-only: a store that was closed in write-ahead mode cannot always be opened that way.
  const db = new Database(file);
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  db.close(true);
  return user_version;
}

function columnsOf(file: string): string[] {
  const db = new Database(file);
  const names = (db.query("select name from pragma_table_info('atom')").all() as { name: string }[]).map(row => row.name);
  db.close(true);
  return names;
}

function indexesOf(file: string): string[] {
  const db = new Database(file);
  const names = (db.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%' order by name").all() as { name: string }[]).map(
    row => row.name,
  );
  db.close(true);
  return names;
}

async function codeOf(work: () => unknown): Promise<ErrorCode | "nothing"> {
  try {
    await work();
  } catch (error) {
    if (error instanceof AtomError) return error.code;
    throw error;
  }
  return "nothing";
}

/** Another Atom on the same store, as a process of its own. Answers what it printed. */
async function another<T>(file: string, ...args: string[]): Promise<T> {
  return started<T>(file, args, {});
}

async function started<T>(file: string, args: string[], env: Record<string, string>): Promise<T> {
  const process = Bun.spawn([Bun.argv[0]!, contend, file, ...args], { stdout: "pipe", stderr: "pipe", env: { ...Bun.env, ...env } });
  const [out, err, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`contend ${args.join(" ")} ended with ${code}: ${err}`);
  return JSON.parse(out) as T;
}

interface Timed {
  began: number;
  ended: number;
  /** When it had its turns, for one that goes on for a while. */
  turned?: number | null;
}

/**
 * Several Atoms on the same store that begin at one moment, each a process of its own.
 * A test of what happens at the same time says nothing unless it did happen at the same
 * time: this fails when they did not all meet. Those that write again and again rest a
 * millisecond after each write, so that each of them gets its turns however slow the
 * machine is; one that a pause of the machine kept from them goes on past its time, and the
 * others with it, until all have had them, and each had them while all were still going. What a
 * test then asks is that each had its turns (TURNS), not how many more.
 */
async function together<T extends Timed[]>(file: string, ...each: string[][]): Promise<T> {
  const at = String(Date.now() + 1500);
  const met = mkdtempSync(join(tmpdir(), "atom-met-"));
  try {
    const env = { ATOM_CONTEND_AT: at, ATOM_CONTEND_REST: "1", ATOM_CONTEND_TURNS: String(TURNS), ATOM_CONTEND_MET: met, ATOM_CONTEND_OF: String(each.length) };
    const results = (await Promise.all(each.map(args => started<Timed>(file, args, env)))) as T;
    expect(Math.min(...results.map(one => one.ended))).toBeGreaterThan(Math.max(...results.map(one => one.began)));
    // Those that go on for a while had their turns while every other was still going.
    const turned = results.map(one => one.turned).filter(at => at !== undefined);
    if (turned.length > 0) {
      expect(turned.every(at => typeof at === "number")).toBe(true);
      expect(Math.max(...(turned as number[]))).toBeLessThanOrEqual(Math.min(...results.map(one => one.ended)));
    }
    return results;
  } finally {
    rmSync(met, { recursive: true, force: true });
  }
}

/**
 * How many times each Atom of a test of things at once has to have done its part, at
 * least: enough that what the test looks for had its chances, few enough for a slow machine.
 */
const TURNS = 10;

async function until(holds: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 15_000; !holds(); await Bun.sleep(5)) {
    if (Date.now() > end) throw new Error(`waited in vain for ${what}`);
  }
}

const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);

/** The keys of marks a store file holds: one for a store, none for a copy. */
function keysIn(file: string): string[] {
  const db = new Database(file);
  const keys = (db.query("select value from store where name = 'mark_key'").all() as { value: string }[]).map(row => row.value);
  db.close(true);
  return keys;
}

const fixture = Bun.fileURLToPath(new URL("./fixtures/format-1.sqlite", import.meta.url));

/** A row as the Atom of format 1 wrote it, put into a store of that format by hand. */
interface Written {
  id: string;
  parent_id?: string | null;
  path?: string;
  name: string;
  type: string;
  doc?: string;
  config?: string;
  urn?: string;
}

function written(db: Database, row: Written): void {
  const doc = row.doc ?? JSON.stringify({ name: row.name, type: row.type });
  const path = row.path ?? (row.parent_id ? `${row.parent_id}/${row.id}` : row.id);
  db.run(
    `insert into atom (id, parent_id, path, name, type, system, doc, config, urn, created_at, updated_at, created_by, updated_by)
     values (?, ?, ?, ?, ?, 0, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', null, null)`,
    [row.id, row.parent_id ?? null, path, row.name, row.type, doc, row.config ?? null, row.urn ?? null],
  );
}

/** A doc, as JSON, that is exactly so many bytes. */
function docOf(fields: Record<string, string>, bytes: number): string {
  const empty = Buffer.byteLength(JSON.stringify({ ...fields, fill: "" }), "utf8");
  return JSON.stringify({ ...fields, fill: "x".repeat(bytes - empty) });
}

/** Atoms one below the other, by hand: the last of them is at the level asked for. Answers its id. */
function chain(db: Database, levels: number): string {
  let parent: string | null = null;
  let path = "";
  db.transaction(() => {
    for (let level = 1; level <= levels; level++) {
      const id = `zz-level-${level}`;
      path = parent === null ? id : `${path}/${id}`;
      written(db, { id, parent_id: parent, path, name: id, type: "atom.folder" });
      parent = id;
    }
  })();
  return parent!;
}

/** Every atom lies under its parent: its path is the path of its parent and its own id. */
function astray(file: string): number {
  const db = new Database(file);
  const { n } = db
    .query(
      `select count(*) as n from atom child left join atom parent on parent.id = child.parent_id
       where child.path <> case when child.parent_id is null then child.id else parent.path || '/' || child.id end
          or (child.parent_id is not null and parent.id is null)`,
    )
    .get() as { n: number };
  db.close(true);
  return n;
}

const next: Plan = {
  format: PLAN.format + 1,
  steps: { ...PLAN.steps, [PLAN.format + 1]: ["alter table atom add column note text"] },
};

/** A plan whose first step holds and whose second does not. */
const broken: Plan = {
  format: PLAN.format + 1,
  steps: { ...PLAN.steps, [PLAN.format + 1]: ["alter table atom add column note text", "this is not SQL"] },
};

describe("kernel: store", () => {
  test("an atom is there after the store is closed and opened again", async () => {
    const { file, id } = await storeWithAnAtom();
    const kernel = await Kernel.open(file);
    expect((await kernel.get(id))?.name).toBe("kept");
    expect(kernel.copy).toBeNull();
    await kernel.close();
  });

  test("several operations in one transaction hold together or not at all, and so does one inside another", async () => {
    const kernel = await Kernel.open();
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    await expect(
      kernel.transaction(async tx => {
        await tx.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
        await tx.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      }),
    ).rejects.toThrow("atom.name_taken");
    expect((await kernel.children(root.id)).atoms).toEqual([]);

    // the one inside fails after its first half; the one outside goes on: nothing of the inner one stays
    await kernel.transaction(async tx => {
      await tx.create({ parent_id: root.id, doc: { name: "outer-a", type: "atom" } });
      expect(
        await codeOf(() =>
          tx.transaction(async inner => {
            await inner.create({ parent_id: root.id, doc: { name: "inner-a", type: "atom" } });
            await inner.create({ parent_id: root.id, doc: { name: "outer-a", type: "atom" } });
          }),
        ),
      ).toBe("atom.name_taken");
      await tx.create({ parent_id: root.id, doc: { name: "outer-b", type: "atom" } });
    });
    expect((await kernel.children(root.id)).atoms.map(atom => atom.name)).toEqual(["outer-a", "outer-b"]);
    await kernel.close();
  });

  test("ST18 several reads in one reading are answered from one state of the store, and hold no other Atom from writing; a write inside is refused", async () => {
    const { file, id } = await storeWithAnAtom();
    const reader = await Kernel.open(file);
    const writer = await Kernel.open(file, { wait: 0 });
    const names = await reader.reading(async tx => {
      const before = (await tx.get(id))!.name;
      // Another Atom writes in between, and is not kept waiting.
      await writer.update(id, { doc: { name: "changed", type: "atom" } });
      return [before, (await tx.get(id))!.name];
    });
    expect(names).toEqual(["kept", "kept"]);
    expect((await reader.get(id))!.name).toBe("changed");

    // For reads only: a write inside is refused by name, also inside a transaction inside it,
    // and what fails in it leaves with its name, or as it came.
    expect(await codeOf(() => reader.reading(async () => reader.update(id, { config: null })))).toBe("input.invalid");
    expect(await codeOf(() => reader.reading(async () => reader.transaction(async tx => tx.remove(id))))).toBe("input.invalid");
    expect(await reader.get(id)).not.toBeNull();
    expect(await codeOf(() => reader.reading(async tx => tx.children(null, { limit: 0 })))).toBe("page.invalid");
    const mine = new Error("mine");
    await expect(
      reader.reading(async () => {
        throw mine;
      }),
    ).rejects.toThrow(mine);
    // A write after a reading is a write again.
    expect((await reader.update(id, { config: null })).id).toBe(id);
    await writer.close();
    await reader.close();
  });

  test("no statement of the kernel reads the whole table", async () => {
    const { file } = await storeWithAnAtom();
    const db = new Database(file);
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      if (sql.startsWith("PRAGMA")) continue;
      const plan = (db.query(`explain query plan ${sql}`).all() as { detail: string }[]).map(step => step.detail);
      // SC12: the full-text table is read by its own index, which the plan shows as a scan of it:
      // by a row's number (`=`) or by MATCH (`M`), never by LIKE or whole.
      const reads = plan.filter(step => step.startsWith("SCAN") && !step.includes("json_each") && !/VIRTUAL TABLE INDEX \d+:(=|M)/.test(step));
      expect({ statement: name, reads }).toEqual({ statement: name, reads: [] });
    }
    // P15: a grant is found by its type, in the index, so that the doc that is read is a grant's
    const grant = (db.query(`explain query plan ${STATEMENTS.grant}`).all() as { detail: string }[]).map(step => step.detail);
    expect(grant).toHaveLength(1);
    expect(grant[0]).toContain("atom_ix_kind (<expr>=? AND type=? AND name=?)");
    // T14: the atoms of a type, and the next type among a parent's children, are found in an index.
    const plan = (sql: string) => (db.query(`explain query plan ${sql}`).all() as { detail: string }[]).map(step => step.detail).join(" ");
    expect(plan(STATEMENTS.nthOfType)).toContain("USING COVERING INDEX atom_ix_type_id (type=?)");
    // A search of the index: covering on SQLite 3.54; older SQLite 3.43 reads the row of the one type it finds.
    expect(plan(STATEMENTS.nextChildType)).toMatch(/^SEARCH atom USING (COVERING )?INDEX atom_ix_kind \(<expr>=\? AND type>\?\)$/);
    // One search each: nothing sorted on the way (a sort reads every child above the type asked).
    for (const sql of [STATEMENTS.nthOfType, STATEMENTS.nextChildType]) expect(plan(sql)).not.toContain("TEMP B-TREE");
    // H20: the names of a parent's children come from the index of names alone, in its order: no doc is read, nothing sorted.
    // Covering on SQLite 3.54; older SQLite 3.43 plans an index on an expression as a search that reads the row.
    expect(plan(STATEMENTS.names)).toMatch(/^SEARCH atom USING (COVERING )?INDEX atom_ix_sibling \(<expr>=\? AND name>\?\)$/);
    expect(plan(STATEMENTS.names)).not.toContain("TEMP B-TREE");
    // H14 (#309): ordered children/lookByOrder statements use `atom_ix_order` with no TEMP B-TREE.
    for (const sql of [STATEMENTS.children, STATEMENTS.childrenFrom, STATEMENTS.lookByOrder, STATEMENTS.lookByOrderFrom]) {
      expect(plan(sql)).toContain("USING INDEX atom_ix_order (<expr>=? AND (sort_key,name)>(?,?))");
      expect(plan(sql)).not.toContain("TEMP B-TREE");
    }
    for (const sql of [STATEMENTS.childrenFrom, STATEMENTS.lookByOrderFrom]) {
      expect(plan(sql)).toContain("SCALAR SUBQUERY");
      expect(plan(sql)).toContain("USING INDEX atom_ix_sibling");
    }
    // C6, C7: what the record forgets and what a reader is given are found by the number, which is the key of the table.
    expect(plan(STATEMENTS.changesAfter)).toContain("USING INTEGER PRIMARY KEY (rowid>?)");
    expect(plan(STATEMENTS.changesAfter)).not.toContain("TEMP B-TREE");
    expect(plan(STATEMENTS.forget)).toContain("USING INTEGER PRIMARY KEY (rowid<?)");
    // C7: the oldest and the newest are each one search of the key: no change is read for them
    for (const sql of [STATEMENTS.firstChange, STATEMENTS.lastChange]) expect(plan(sql)).toBe("SEARCH change");
    // SR5, SR7, SR11: keyset-paged search queries read in index order without TEMP B-TREE; sweep and type scans use their indexes without TEMP B-TREE.
    const eq = sqliteSearchSql.nameKey(2, "alpha", true);
    const bg = sqliteSearchSql.nameKey(2, "alpha", false);
    const wd = sqliteSearchSql.nameKey(3, "alpha", false, "");
    const hl = sqliteSearchSql.holds(false, "alpha");
    const tx = sqliteSearchSql.text('"alpha"');
    const nr = sqliteSearchSql.near("lpha");
    for (const sql of [
      sqliteSearchSql.tierPage(eq, false, false),
      sqliteSearchSql.tierPage(bg, false, false),
      sqliteSearchSql.tierPage(bg, false, true),
      sqliteSearchSql.tierPage(wd, false, false),
      sqliteSearchSql.tierPage(hl, false, false),
      sqliteSearchSql.tierPage(hl, false, true),
      sqliteSearchSql.tierPage(tx, false, false),
      sqliteSearchSql.tierPage(tx, false, true),
      sqliteSearchSql.tierPage(nr, false, false),
      sqliteSearchSql.tierPage(eq, false, false, true),
      sqliteSearchSql.tierPage(bg, false, true, true),
      sqliteSearchSql.tierPage(wd, false, false, true),
      sqliteSearchSql.tierPage(hl, false, true, true),
      sqliteSearchSql.tierPage(tx, false, true, true),
      sqliteSearchSql.tierPage(nr, false, false, true),
      STATEMENTS.sweepSlice,
      STATEMENTS.typeChildren,
      STATEMENTS.typeSearchList,
    ]) {
      expect(plan(sql)).not.toContain("TEMP B-TREE");
    }
    expect(plan(sqliteSearchSql.tierPage(tx, false, false))).toContain("USING COVERING INDEX atom_ix_text_row");
    expect(plan(sqliteSearchSql.tierPage(tx, false, true))).toContain("USING COVERING INDEX atom_ix_text_row");
    expect(plan(sqliteSearchSql.tierPage(tx, false, true, true))).toContain("USING COVERING INDEX atom_ix_text_row");
    expect(plan(STATEMENTS.sweepSlice)).toContain("USING INDEX atom_ix_type_at");
    // CL6 (ST8): exportBatch keyset-paginates strictly by path index with no TEMP B-TREE.
    expect(plan(STATEMENTS.exportBatch)).toContain("USING INDEX atom_ix_path");
    expect(plan(STATEMENTS.exportBatch)).not.toContain("TEMP B-TREE");
    // AG9, AG10: subtree summary statements use covering path index and reverse PK scan with no TEMP B-TREE.
    expect(plan(STATEMENTS.subtreeBelow)).toContain("USING COVERING INDEX atom_ix_path");
    expect(plan(STATEMENTS.subtreeBelow)).not.toContain("TEMP B-TREE");
    expect(plan(STATEMENTS.subtreeNewestChange)).toContain("USING INTEGER PRIMARY KEY (rowid<?)");
    expect(plan(STATEMENTS.subtreeNewestChange)).not.toContain("TEMP B-TREE");
    // GR1–GR3 (Format 18): edge, pending, wake, bin_link, name_key, placesByUrn, and childrenByExactNames use indexes with zero full-table SCANs.
    for (const sql of [
      `select from_id, kind, anchor_key, to_id, weight from atom_edge where from_id = ?1 and kind = ?2`,
      `select from_id, anchor_key from atom_edge where to_id = ?1 and kind = 'link'`,
      `select from_id, key from atom_link_pending where from_id = ?1`,
      `delete from link_wake where atom_id = ?1`,
      `select bin_id, from_id, key, to_id from bin_link where bin_id = ?1`,
      `select nk.key, a.id from name_key nk join atom a on a.id = nk.id where nk.word = 0 and nk.key = ?1 order by nk.id asc limit ?2`,
      `select id, parent_id, path, name, type, system, urn from atom where urn in (select value from json_each(?1))`,
      `select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name = ?2`,
      `select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 order by name asc limit ?2`,
    ]) {
      const steps = (db.query(`explain query plan ${sql}`).all() as { detail: string }[]).map(step => step.detail);
      expect(steps.filter(s => s.startsWith("SCAN") && !s.includes("json_each"))).toEqual([]);
    }
    expect(plan(`select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 order by name asc limit ?2`)).toContain("atom_ix_sibling");
    expect(plan(`select id, parent_id, path, name, type, system, urn from atom where urn in (select value from json_each(?1))`)).toContain("atom_ix_urn_one");
    expect(plan(`select id, parent_id, path, name, type, system from atom where coalesce(parent_id, '') = ?1 and name = ?2`)).toContain("atom_ix_sibling");
    expect(plan(`select from_id, anchor_key from atom_edge where to_id = ?1 and kind = 'link'`)).toContain("atom_edge_ix_to");
    expect(plan(`delete from link_wake where atom_id = ?1`)).toContain("link_wake_ix_atom");
    // GR1 (ST8): exportLinksBatch keyset-paginates strictly via covering index atom_edge_ix_link_one with no TEMP B-TREE.
    expect(plan(STATEMENTS.exportLinksBatch)).toContain("USING COVERING INDEX atom_edge_ix_link_one");
    expect(plan(STATEMENTS.exportLinksBatch)).not.toContain("TEMP B-TREE");
    expect(plan(STATEMENTS.exportLinksBatch)).not.toMatch(/^SCAN/m);
    // GR2 (d3b): link_wake and atom_link_pending queries use indexes with zero full-table SCANs.
    const pendingSql = `select p.from_id, coalesce(length(cast(a.doc as blob)), 0) as doc_bytes from atom_link_pending p indexed by atom_link_pending_ix_key left join atom a on a.id = p.from_id where p.key = ?1 and p.from_id > ?2 order by p.from_id asc limit ?3`;
    expect(plan(pendingSql)).toContain("atom_link_pending_ix_key");
    expect(plan(pendingSql)).toContain("sqlite_autoindex_atom_1");
    expect(plan(pendingSql)).not.toContain("SCAN");
    expect(plan(pendingSql)).not.toContain("TEMP B-TREE");
    expect(plan(`select key, after_from_id from link_wake where atom_id = ?1 and key > ?2 order by key asc limit 1`)).toContain("link_wake_ix_atom");
    expect(plan(`select key, after_from_id from link_wake where atom_id = ?1 and key > ?2 and key not in (select value from json_each(?3)) order by key asc limit 1`)).toContain("link_wake_ix_atom");
    expect(plan(`select 1 as one from link_wake where atom_id = ?1 limit 1`)).toContain("link_wake_ix_atom");
    expect(plan(`select 1 as one from link_wake where atom_id = ?1 and key not in (select value from json_each(?2)) limit 1`)).toContain("link_wake_ix_atom");
    // GR2–GR3 (d4): sweep, daily round, bin_link partial index, and name_key pre-filter use indexes with zero SCAN/TEMP B-TREE.
    const sweepSql = `select id, coalesce(length(cast(doc as blob)), 0) as doc_bytes from atom where id > ?1 order by id asc limit ?2`;
    expect(plan(sweepSql)).not.toContain("SCAN");
    expect(plan(sweepSql)).not.toContain("TEMP B-TREE");
    const dailySql = `select p.from_id, p.key, coalesce(length(cast(a.doc as blob)), 0) as doc_bytes from atom_link_pending p left join atom a on a.id = p.from_id where (p.from_id, p.key) > (?1, ?2) and not exists (select 1 from bin_link b where b.from_id = p.from_id and b.key = p.key and b.to_id <> '') order by p.from_id asc, p.key asc limit ?3`;
    expect(plan(dailySql)).toContain("atom_ix_bin_link_from_key");
    expect(plan(dailySql)).not.toContain("SCAN");
    expect(plan(dailySql)).not.toContain("TEMP B-TREE");
    const existsSql = `select q.value as norm_key from json_each(?1) q where exists (select 1 from name_key nk where nk.word = 0 and nk.key = q.value limit 1)`;
    expect(plan(existsSql)).toContain("SEARCH nk USING PRIMARY KEY (word=? AND key=?)");
    expect(plan(existsSql)).not.toContain("SCAN name_key");
    expect(plan(existsSql)).not.toContain("SCAN nk");
    expect(plan(existsSql)).not.toContain("TEMP B-TREE");
    db.close(true);
  });

  test("P14 one grant list is never more than an answer may ask, so every answer gets on", () => {
    // A list is asked whole or not at all. Were a list longer than what one answer may
    // ask, the answer that came to it would never get past it.
    expect(GROUP_GRANTS_LIMIT).toBeLessThanOrEqual(ASK_AT_MOST);
  });

  test("ST16 what an upgrade asks of a store reads the table once for each question, however many lists there are", () => {
    const file = newFile();
    copyFileSync(fixture, file);
    const db = new Database(file);
    for (const need of NEEDS) {
      const plan = (db.query(`explain query plan ${need.find}`).all() as { detail: string }[]).map(step => step.detail);
      // one read of the table, and nothing that is asked again for every row it finds
      expect({ need: need.what, scans: plan.filter(step => step.startsWith("SCAN")).length, again: plan.filter(step => step.includes("CORRELATED")) }).toEqual({
        need: need.what,
        scans: 1,
        again: [],
      });
    }
    db.close(true);
  });

  test("a mark given by one Atom is read by another on the same store, and by none on another store", async () => {
    const file = newFile();
    const one = await Kernel.open(file);
    const two = await Kernel.open(file);
    const elsewhere = await Kernel.open();
    for (const kernel of [one, elsewhere]) {
      for (const name of ["a", "b", "c"]) await kernel.create({ parent_id: null, doc: { name, type: "atom" } });
    }

    const mark = (await one.children(null, { limit: 1 })).next!;
    expect((await two.children(null, { limit: 1, after: mark })).atoms.map(atom => atom.name)).toEqual(["b"]);
    expect(await codeOf(() => elsewhere.children(null, { limit: 1, after: mark }))).toBe("page.invalid");
    for (const kernel of [one, two, elsewhere]) await kernel.close();
  });

  test("ST1 two Atoms on one store keep the rules between them", async () => {
    const file = newFile();
    const one = await Kernel.open(file);
    const two = await Kernel.open(file);
    const root = await one.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });

    await one.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn: "the-one" });
    await expect(two.create({ parent_id: root.id, doc: { name: "a", type: "atom" } })).rejects.toThrow("atom.name_taken");
    await expect(two.create({ parent_id: root.id, doc: { name: "b", type: "atom" }, urn: "the-one" })).rejects.toThrow("atom.urn_taken");
    await two.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
    expect((await one.children(root.id)).atoms.map(atom => atom.name)).toEqual(["a", "b"]);

    await one.close();
    await two.close();
  });

  test("ST1 a question about a permission is answered from one state of the store, while another Atom writes", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    await loadSnapshot(asModel(kernel), await readSnapshot(seedFile));
    const at = async (urn: string) => (await kernel.byUrn(urn))!.id;

    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const leaf = await kernel.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
    const user = await kernel.create({ parent_id: await at("users"), doc: { name: "user@example.com", type: "atom.user" } });
    const roleA = await kernel.create({ parent_id: await at("roles"), doc: { name: "role-a", type: "atom.role" } });
    const roleB = await kernel.create({ parent_id: await at("roles"), doc: { name: "role-b", type: "atom.role" } });
    // The grant names role A; the permission is held by role B. The other Atom moves both
    // at once, again and again: in no state of the store does the user's role hold it.
    const held = await kernel.create({ parent_id: roleB.id, doc: { name: await at("permission/atom.list"), type: "atom.role.permission" } });
    const list = await kernel.create({ parent_id: await at("rbac"), doc: { name: root.id, type: "atom.rbac" } });
    const grant = await kernel.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: roleA.id } });
    await kernel.close();

    const [writer, reader] = await together<[Timed & { swaps: number }, Timed & { asked: number; yes: number; listed: number }]>(
      file,
      ["swap", grant.id, roleA.id, roleB.id, held.id, "600"],
      ["ask", user.id, "atom.list", leaf.id, root.id, "600"],
    );
    expect(writer.swaps).toBeGreaterThanOrEqual(TURNS);
    expect(reader.asked).toBeGreaterThanOrEqual(TURNS);
    expect({ yes: reader.yes, listed: reader.listed }).toEqual({ yes: 0, listed: 0 });
  }, 20_000);

  test("ST1 what is below an atom is read from one state of the store, while another Atom moves that atom", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const here = await kernel.create({ parent_id: null, doc: { name: "here", type: "atom.folder" } });
    const there = await kernel.create({ parent_id: null, doc: { name: "there", type: "atom.folder" } });
    const top = await kernel.create({ parent_id: here.id, doc: { name: "top", type: "atom.folder" } });
    const below = 300;
    for (let i = 0; i < below; i++) await kernel.create({ parent_id: top.id, doc: { name: `below-${i}`, type: "atom" } });
    await kernel.close();

    // Reading a subtree is two questions: where the atom lies, and what lies below that
    // place. The other Atom moves the atom all the time. Asked of two states of the store,
    // the second question finds nothing where the atom no longer is.
    const [writer, reader] = await together<[Timed & { moves: number }, Timed & { read: number; torn: number }]>(
      file,
      ["shuttle", top.id, here.id, there.id, "600"],
      ["census", top.id, String(below + 1), "600"],
    );
    expect(writer.moves).toBeGreaterThanOrEqual(TURNS);
    expect(reader.read).toBeGreaterThanOrEqual(TURNS);
    expect(reader.torn).toBe(0);
  }, 20_000);

  test("ST2 the atoms are in one table with the fields of the record, and what repeats the doc says what the doc says", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder", system: true } });
    const a = await kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom", colour: "red", size: 3 } });
    const b = await kernel.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
    await kernel.update(a.id, { doc: { name: "renamed", type: "atom.note", colour: "blue" } });
    await kernel.move(a.id, b.id);
    await kernel.close();

    const db = new Database(file);
    const tables = (db.query("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map(row => row.name);
    const columns = (db.query("select name from pragma_table_info('atom')").all() as { name: string }[]).map(row => row.name).sort();
    // nothing of a doc is a column: a doc with other fields adds none
    const unlike = db
      .query(
        `select count(*) as n from atom
         where name is not json_extract(doc, '$.name') or type is not json_extract(doc, '$.type')
            or system is not coalesce(json_extract(doc, '$.system'), 0)`,
      )
      .get() as { n: number };
    db.close(true);

    // C9: beside the atoms, the record of what changed; and the little the store knows of itself;
    // SC12, SR1, SR2, SR5: name keys, deletion keys, full-text tables and per-type search fingerprints;
    // AG13: operational per-agent trail and approximate daily read counts (beside atoms, apart from `change`);
    // #297 (Format 14): operational Bin (`bin`, `bin_atom`, `bin_grant`), `draft`, and `opened` tables;
    // GR1–GR3 (Format 17): `atom_edge`, `atom_link_pending`, `link_wake`, `bin_link`.
    expect(tables).toEqual([
      "agent_reads",
      "agent_trail",
      "atom",
      "atom_edge",
      "atom_link_pending",
      "atom_tag",
      "atom_text",
      "atom_text_config",
      "atom_text_data",
      "atom_text_docsize",
      "atom_text_idx",
      "atom_text_row",
      "atom_vec",
      "bin",
      "bin_atom",
      "bin_grant",
      "bin_link",
      "change",
      "draft",
      "link_wake",
      "name_del",
      "name_key",
      "name_row",
      "name_text",
      "name_text_config",
      "name_text_data",
      "name_text_docsize",
      "name_text_idx",
      "opened",
      "sqlite_sequence",
      "store",
      "type_search",
      "vec_queue",
      "vec_state",
    ]);
    expect(columns).toEqual(
      ["config", "created_at", "created_by", "created_via", "doc", "id", "name", "parent_id", "path", "revision", "sort_key", "system", "text_by", "text_via", "type", "updated_at", "updated_by", "updated_via", "urn"].sort(),
    );
    expect(unlike.n).toBe(0);
    expect(astray(file)).toBe(0);
  });

  test("ST3 what is derived is made again when it is missing; what an earlier Atom made and this one has no use for is dropped; what it does not know is left", async () => {
    const { file, id } = await storeWithAnAtom();
    const db = new Database(file);
    db.run("drop index atom_ix_sibling");
    db.run("create index atom_ix_urn on atom (urn)"); // what format 1 made
    db.run("create index atom_ix_of_a_newer_atom on atom (type)"); // what a later Atom may make
    db.close(true);

    const kernel = await Kernel.open(file);
    await expect(kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } })).rejects.toThrow("atom.name_taken");
    expect((await kernel.get(id))?.name).toBe("kept");
    await kernel.close();
    expect(indexesOf(file)).toEqual([
      "atom_ix_bin_link_from_key",
      "atom_ix_kind",
      "atom_ix_name_row",
      "atom_ix_of_a_newer_atom",
      "atom_ix_order",
      "atom_ix_path",
      "atom_ix_sibling",
      "atom_ix_text_row",
      "atom_ix_type_at",
      "atom_ix_type_id",
      "atom_ix_urn_one",
    ]);
  });

  test("ST4 a store that is newer than this Atom is refused by name and left as it is", async () => {
    // In the journal mode this Atom would not set, closed: the file is the same to the byte afterwards.
    const closed = newFile();
    let db = new Database(closed);
    db.run("create table atom (id text primary key)");
    db.run(`PRAGMA user_version = ${FORMAT + 5}`);
    db.close(true);
    const before = readFileSync(closed);
    expect(await codeOf(() => Kernel.open(closed))).toBe("store.too_new");
    expect(readFileSync(closed).equals(before)).toBe(true);
    expect(existsSync(`${closed}-wal`)).toBe(false);

    // In write-ahead mode, with the newer Atom still at it and its last writes not yet in the file itself.
    const open = newFile();
    db = new Database(open);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA wal_autocheckpoint = 0");
    db.run("create table atom (id text primary key)");
    db.run("insert into atom values ('written-last')");
    db.run(`PRAGMA user_version = ${FORMAT + 5}`);
    const main = readFileSync(open);
    const wal = readFileSync(`${open}-wal`);
    expect(wal.length).toBeGreaterThan(0);
    expect(await codeOf(() => Kernel.open(open))).toBe("store.too_new");
    expect(readFileSync(open).equals(main)).toBe(true);
    expect(readFileSync(`${open}-wal`).equals(wal)).toBe(true);
    expect((db.query("select id from atom").all() as { id: string }[]).map(row => row.id)).toEqual(["written-last"]);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close(true);

    // The file of that store alone, as one copies or restores it: refused, the same to
    // the byte, and nothing was made beside it.
    const alone = newFile();
    copyFileSync(open, alone);
    expect(await codeOf(() => Kernel.open(alone))).toBe("store.too_new");
    expect(readFileSync(alone).equals(readFileSync(open))).toBe(true);
    expect(readdirSync(folder).filter(name => name.startsWith(basename(alone)))).toEqual([basename(alone)]);
  });

  test("ST4 a newer store whose Atom died with its last writes still in the log is refused and left as it is", async () => {
    const file = newFile();
    const flag = `${file}.written`;
    const newer = Bun.spawn([Bun.argv[0]!, contend, file, "newer", String(FORMAT + 5), flag], { stdout: "ignore", stderr: "ignore" });
    await until(() => existsSync(flag), "the newer Atom to write");
    newer.kill("SIGKILL");
    await newer.exited;

    // Nobody has the store open now. An Atom that opened it with the right to write would
    // fold the log into the file when it let go again.
    const main = readFileSync(file);
    const wal = readFileSync(`${file}-wal`);
    expect(wal.length).toBeGreaterThan(0);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await codeOf(() => Kernel.open(file))).toBe("store.too_new");
      expect(readFileSync(file).equals(main)).toBe(true);
      expect(readFileSync(`${file}-wal`).equals(wal)).toBe(true);
    }
    // and what the one that died had written is there for an Atom that can read it
    const db = new Database(file);
    expect((db.query("select id from atom").all() as { id: string }[]).map(row => row.id)).toEqual(["written-last"]);
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT + 5);
    db.close(true);
  }, 20_000);

  test("ST4 a store whose format cannot be looked at is not opened another way to find out", async () => {
    // A newer Atom that keeps no log holds its store for itself alone.
    const file = newFile();
    const flag = `${file}.held`;
    const release = `${file}.release`;
    const holder = another<{ held: boolean }>(file, "newer-held", String(FORMAT + 5), flag, release);
    await until(() => existsSync(flag), "the newer Atom to hold its store");
    const before = readFileSync(file);
    expect(await codeOf(() => Kernel.open(file, { wait: 0 }))).toBe("store.busy");
    expect(readFileSync(file).equals(before)).toBe(true);
    writeFileSync(release, "go");
    await holder;
    expect(await codeOf(() => Kernel.open(file))).toBe("store.too_new");

    // What is not a store at all is refused by name, and left as it is.
    const other = newFile();
    writeFileSync(other, "this is not a store of Atom, it is some text. ".repeat(20));
    const text = readFileSync(other);
    expect(await codeOf(() => Kernel.open(other))).toBe("store.failed");
    expect(readFileSync(other).equals(text)).toBe(true);
    expect(await codeOf(() => Kernel.open(folder))).toBe("store.failed");
    expect(await codeOf(() => Kernel.open(join(folder, "no-such-folder", "store.sqlite")))).toBe("store.failed");
  }, 20_000);

  test("ST5 a newer Atom brings an older store to its format when it opens it, and keeps what was in it", async () => {
    const { file, id } = await storeWithAnAtom();
    const kernel = await Kernel.open(file, { plan: next });
    expect((await kernel.get(id))?.name).toBe("kept");
    await kernel.close();
    expect(formatOf(file)).toBe(next.format);
    expect(columnsOf(file)).toContain("note");
  });

  test("ST5 an upgrade that fails half way leaves the store as it was, and can be tried again", async () => {
    const { file, id } = await storeWithAnAtom();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
      expect(formatOf(file)).toBe(PLAN.format);
      // the step that held is undone with the one that did not
      expect(columnsOf(file)).not.toContain("note");
    }

    const kernel = await Kernel.open(file, { plan: next });
    expect((await kernel.get(id))?.name).toBe("kept");
    await kernel.close();
    expect(formatOf(file)).toBe(next.format);
  });

  test("ST5 several Atoms that open an older store at the same moment upgrade it once", async () => {
    let metRounds = 0;
    for (let attempt = 0; attempt < 5 && metRounds < 3; attempt++) {
      const { file, id } = await storeWithAnAtom();
      type Opened = Timed & { opened: boolean; copy: string | null };
      const met = mkdtempSync(join(tmpdir(), "atom-met-"));
      let opened: Opened[];
      try {
        const env = { ATOM_CONTEND_MET: met, ATOM_CONTEND_OF: "4" };
        opened = await Promise.all([0, 1, 2, 3].map(() => started<Opened>(file, ["upgrade"], env)));
      } finally {
        rmSync(met, { recursive: true, force: true });
      }
      expect(opened.every(one => one.opened)).toBe(true);
      // one of them upgraded, and it is the one that says where the copy is
      expect(opened.filter(one => one.copy !== null)).toHaveLength(1);

      const db = new Database(file);
      const { revision } = db.query("select revision from atom where id = ?").get(id) as { revision: number };
      db.close(true);
      // the step of the plan adds 100: once
      expect(revision).toBe(101);
      expect(formatOf(file)).toBe(PLAN.format + 1);
      expect(formatOf(`${file}.format-${PLAN.format}.copy`)).toBe(PLAN.format);

      if (Math.min(...opened.map(one => one.ended)) > Math.max(...opened.map(one => one.began))) {
        metRounds++;
      }
    }
    expect(metRounds).toBeGreaterThan(0);
  }, 30_000);

  test("ST5 a newer Atom upgrades a store that an older one is writing to, one operation after the other", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    await kernel.close();

    // The writer goes on until it is told that the store is newer than it; it says when it has begun.
    const writing = `${file}.writing`;
    const writer = started<{ made: number; stopped: string | null }>(file, ["fill", root.id, "20000", writing], { ATOM_CONTEND_REST: "1" });
    await until(() => existsSync(writing), "the older Atom to write");
    const upgraded = await another<{ opened: boolean; copy: string | null }>(file, "upgrade");
    expect(upgraded.opened).toBe(true);
    expect(upgraded.copy).toBe(`${file}.format-${PLAN.format}.copy`);

    // ST12: the one that was writing is told that the store is newer than it, and stops
    const wrote = await writer;
    expect(wrote.stopped).toBe("store.too_new");
    expect(wrote.made).toBeGreaterThan(0);
    expect(formatOf(file)).toBe(PLAN.format + 1);
    // ST6: the copy is the store as it was at the upgrade: every atom the writer had made, at its first revision
    const copy = new Database(upgraded.copy!);
    const inCopy = copy.query("select count(*) as n, min(revision) as low, max(revision) as high from atom").get() as { n: number; low: number; high: number };
    copy.close(true);
    const store = new Database(file);
    const inStore = store.query("select count(*) as n, min(revision) as low from atom").get() as { n: number; low: number };
    store.close(true);
    expect(inCopy).toEqual({ n: inStore.n, low: 1, high: 1 });
    expect(inStore.low).toBe(101);
  }, 30_000);

  test("ST5 an upgrade that cannot write its copy fails by name and leaves the store as it was", async () => {
    const { file, id } = await storeWithAnAtom();
    // where the copy would go, there is a folder with something in it
    const copy = `${file}.format-${PLAN.format}.copy`;
    mkdirSync(copy);
    writeFileSync(join(copy, "in-the-way"), "");

    expect(await codeOf(() => Kernel.open(file, { plan: next }))).toBe("store.failed");
    expect(formatOf(file)).toBe(PLAN.format);
    expect(columnsOf(file)).not.toContain("note");
    expect(readdirSync(folder).filter(name => name.startsWith(basename(file)) && name.includes(".part"))).toEqual([]);
    const kernel = await Kernel.open(file);
    expect((await kernel.get(id))?.name).toBe("kept");
    await kernel.close();
  });

  test("ST12 an Atom that reads without pause while another upgrades the store never reads what is of the newer format", async () => {
    for (let round = 0; round < 4; round++) {
      const { file, id } = await storeWithAnAtom();
      const reading = `${file}.reading`;
      const reader = another<{ read: number; ahead: number; stopped: string | null }>(file, "watch", id, reading);
      await until(() => existsSync(reading), "the older Atom to read");
      await another(file, "upgrade");
      const read = await reader;
      // The step of the newer format adds 100 to every revision. The older Atom either
      // read the atom as it was, or was told that the store is newer than it.
      expect({ ahead: read.ahead, stopped: read.stopped }).toEqual({ ahead: 0, stopped: "store.too_new" });
      expect(read.read).toBeGreaterThan(0);
    }
  }, 60_000);

  test("several Atoms that open a store that is not there yet all open it", async () => {
    for (let round = 0; round < 3; round++) {
      const file = newFile();
      const opened = await Promise.all([1, 2, 3, 4].map(() => another<{ opened: boolean }>(file, "open")));
      expect(opened.every(one => one.opened)).toBe(true);
      expect(formatOf(file)).toBe(PLAN.format);
    }
  }, 30_000);

  test("ST6 before an upgrade there is a copy of the store as it was, and a newer copy replaces an older one", async () => {
    const { file, id } = await storeWithAnAtom();
    const copy = `${file}.format-${PLAN.format}.copy`;

    // a first attempt fails; its copy is of the store with one atom
    expect(await codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
    const early = await Kernel.open(copy);
    expect((await early.children(null)).atoms.map(atom => atom.name)).toEqual(["kept"]);
    await early.close();

    // the store goes on being used, by the Atom of its format
    const still = await Kernel.open(file);
    await still.create({ parent_id: null, doc: { name: "written-between", type: "atom" } });
    await still.close();
    // and an Atom that died while it wrote a copy has left a part of one behind
    const left = `${copy}.0192-left-by-one-that-died.part`;
    mkdirSync(left);
    writeFileSync(join(left, "copy"), "half a copy");
    writeFileSync(join(left, "copy-journal"), "and its journal");
    // and one of an Atom that wrote its copy as a file beside the store
    writeFileSync(`${copy}.0191-older.part`, "half a copy");
    writeFileSync(`${copy}.0191-older.part-journal`, "and its journal");
    // Beside the store lies what is not this store's: the folder in which a copy of
    // another store is being written, one whose own name begins as this store's copies do.
    const others = `${copy}.format-${PLAN.format}.copy.0193-of-another.part`;
    mkdirSync(others);
    writeFileSync(join(others, "copy"), "a copy of another store, being written");

    // the upgrade that holds copies the store as it is now
    const kernel = await Kernel.open(file, { plan: next });
    expect(kernel.copy).toBe(copy);
    await kernel.close();
    expect(formatOf(copy)).toBe(PLAN.format);
    const late = await Kernel.open(copy);
    expect((await late.children(null)).atoms.map(atom => atom.name)).toEqual(["kept", "written-between"]);
    expect((await late.get(id))?.name).toBe("kept");
    await late.close();
    // nothing of an attempt of this store is left beside it, and what is another store's is as it was
    expect(readdirSync(folder).filter(name => name.startsWith(basename(file)) && name.includes(".part"))).toEqual([basename(others)]);
    expect(readFileSync(join(others, "copy"), "utf8")).toBe("a copy of another store, being written");
    rmSync(others, { recursive: true });
  });

  test("ST7 a store of format 1, written by the Atom of that time, opens and is what it was", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-1.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(1);

    const kernel = await Kernel.open(file);
    expect(kernel.pragma("user_version")).toBe(FORMAT);
    expect(kernel.copy).toBe(`${file}.format-1.copy`);
    expect(formatOf(kernel.copy!)).toBe(1);

    // what was in it
    const notes = (await kernel.child(null, "notes"))!;
    expect((await kernel.children(notes.id)).atoms.map(atom => atom.name)).toEqual(["first", "inner", "second"]);
    const first = (await kernel.child(notes.id, "first"))!;
    expect(first.doc).toEqual({ name: "first", type: "atom", text: "changed once" });
    expect((await kernel.child((await kernel.child(notes.id, "inner"))!.id, "leaf"))!.config).toEqual({ k: 1 });
    let atoms = 0;
    for (const top of (await kernel.children(null)).atoms) {
      for (let after: string | undefined; ; ) {
        const page = await kernel.subtree(top.id, { after, limit: 1000 });
        atoms += page.atoms.length;
        // R12: what was there has been written once, as far as anyone can say
        expect(page.atoms.every(atom => atom.revision === 1)).toBe(true);
        if (page.next === null) break;
        after = page.next;
      }
    }
    expect(atoms).toBe(121);

    // R11: format 1 let two atoms carry one urn; the one that was found by it keeps it
    expect((await kernel.byUrn("note/first"))?.id).toBe(first.id);
    expect((await kernel.child(notes.id, "second"))!.urn).toBeNull();

    // the seed in it still says who may do what, and the store can be written to
    const root = (await kernel.byUrn("user/root"))!;
    expect(await kernel.can(root.id, "atom.get", (await kernel.byUrn("types"))!.id)).toBe(true);
    expect(await kernel.can((await kernel.byUrn("user/guest"))!.id, "atom.get", (await kernel.byUrn("types"))!.id)).toBe(false);
    expect((await kernel.update(first.id, { doc: { ...first.doc, text: "changed twice" }, expecting: 1 })).revision).toBe(2);
    await kernel.close();
    // what format 1 made and this Atom has no use for is gone
    expect(indexesOf(file)).toEqual([
      "atom_ix_bin_link_from_key",
      "atom_ix_kind",
      "atom_ix_name_row",
      "atom_ix_order",
      "atom_ix_path",
      "atom_ix_sibling",
      "atom_ix_text_row",
      "atom_ix_type_at",
      "atom_ix_type_id",
      "atom_ix_urn_one",
    ]);
  });

  test("SR10 ST7 a store of format 7 is brought to format 8 with its copy, building accent/near/word indexes and passing over ref search; an Atom of format 7 stops", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-7.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(7);

    // Format-7 fixture opened by format-8 kernel, while a simulated format-7 reader already holds a connection open (ST12).
    const olderPlan: Plan = { format: 7, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 7)) };
    const openOlder = new Database(file);
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-7.copy`);
    expect(formatOf(upgraded.copy!)).toBe(7);

    // ST12: the already-open format-7 connection now sees user_version 8 (beyond format 7) and any format-7 Atom stops with store.too_new
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: olderPlan }))).toBe("store.too_new");

    const admin = (await upgraded.byUrn("user/root"))!;
    const notes = (await upgraded.child(null, "notes"))!;
    const lists = (await upgraded.byUrn("rbac"))!;
    const list = (await upgraded.child(lists.id, notes.id)) ?? (await upgraded.create({ parent_id: lists.id, doc: { name: notes.id, type: "atom.rbac" } }));
    const role = (await upgraded.byUrn("role/owner"))!;
    await upgraded.create({ parent_id: list.id, doc: { name: admin.id, type: "atom.rbac.user", role_id: role.id } });

    // SR1: accented names in format-7 fixture are found without accents
    expect((await upgraded.findAs(admin.id, "atom.get", "agac")).atoms.map(a => a.name)).toEqual(["Ağaç çizimleri"]);
    expect((await upgraded.findAs(admin.id, "atom.get", "cafe")).atoms.map(a => [a.name, a.found])).toEqual([
      ["Café Résumé", "name"],
      ["Field Notes", "text"],
    ]);
    // SR2, SR6: deletion keys built on upgrade; with no exact text hit for `cafee`, `near` name comes before SR17 text forms.
    expect((await upgraded.findAs(admin.id, "atom.get", "cafee", undefined, undefined, undefined, "names")).atoms.map(a => [a.name, a.found])).toEqual([["Café Résumé", "near"]]);
    expect((await upgraded.findAs(admin.id, "atom.get", "cafee")).atoms.map(a => [a.name, a.found])).toEqual([
      ["Café Résumé", "near"],
      ["Field Notes", "text"],
    ]);
    // SR5: text indexed from `body` (`search: true`), while `author` (`ref: true, search: true`) was passed over
    expect((await upgraded.findAs(admin.id, "atom.get", "harbor")).atoms.map(a => [a.name, a.found])).toEqual([["Field Notes", "text"]]);
    const first = (await upgraded.byUrn("note/first"))!;
    expect((await upgraded.findAs(admin.id, "atom.get", first.id)).atoms).toEqual([]);
    // Secret folder excluded
    expect((await upgraded.findAs(admin.id, "atom.get", "0123456789")).atoms).toEqual([]);
    await upgraded.close();
  });

  test("AG12 ST7 a store of format 9 is brought to format 10 with its copy: atoms and changes gain who an agent wrote for, empty for what was there; an Atom of format 9 stops", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-9.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(9);
    const olderPlan: Plan = { format: 9, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 9)) };
    const openOlder = new Database(file);
    const before = openOlder.query("select count(*) as atoms, (select count(*) from change) as changes, (select max(number) from change) as last from atom").get() as { atoms: number; changes: number; last: number };

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-9.copy`);
    expect(formatOf(upgraded.copy!)).toBe(9);
    // ST12: an Atom of format 9 that has the store open sees a format it does not know, and one that opens it stops
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: olderPlan }))).toBe("store.too_new");

    // what was there was written by no agent: every atom and every change as it was, with nothing beside its user
    const notes = (await upgraded.child(null, "notes"))!;
    const first = (await upgraded.byUrn("note/first"))!;
    expect([notes.created_by, "created_via" in notes, "updated_via" in notes, first.revision]).toEqual([(await upgraded.byUrn("user/root"))!.id, false, false, 2]);
    const record = await upgraded.changes(before.last - 3, 3);
    expect(record.last).toBe(before.last);
    for (const change of record.changes) expect(["for" in change, "allowed_by" in change]).toEqual([false, false]);

    // and what an agent writes from now on is kept whole
    const owner = (await upgraded.byUrn("user/root"))!.id;
    const made = await upgraded.create({ parent_id: notes.id, doc: { name: "by an agent", type: "atom" } }, { agent: "an-agent", for: owner });
    expect([made.created_by, made.created_via]).toEqual([owner, "an-agent"]);
    const [change] = (await upgraded.changes(before.last)).changes;
    expect([change!.by, change!.for]).toEqual(["an-agent", owner]);
    await upgraded.close();

    const db = new Database(file);
    const columns = (table: string) => (db.query(`select name from pragma_table_info('${table}')`).all() as { name: string }[]).map(row => row.name);
    expect(columns("atom").slice(-5)).toEqual(["created_via", "updated_via", "sort_key", "text_by", "text_via"]);
    expect(columns("change").slice(-2)).toEqual(["for_user", "allowed_by"]);
    const counted = db.query("select count(*) as atoms, (select count(*) from change) as changes from atom").get() as { atoms: number; changes: number };
    expect(counted).toEqual({ atoms: before.atoms + 1, changes: before.changes + 1 });
    // format 10 adds columns and no index: AG13 makes a derived one when it reads by `by`
    expect((db.query("select name from sqlite_master where type = 'index' and tbl_name = 'change'").all() as { name: string }[]).map(row => row.name)).toEqual([]);
    db.close(true);
    expect(astray(file)).toBe(0);
  });

  test("AG13 ST7 a store of format 10 is brought to format 11 with its copy: gains agent_trail and agent_reads; an Atom of format 10 stops", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-10.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(10);
    const olderPlan: Plan = { format: 10, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 10)) };
    const openOlder = new Database(file);
    const before = openOlder.query("select count(*) as atoms, (select count(*) from change) as changes from atom").get() as { atoms: number; changes: number };

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-10.copy`);
    expect(formatOf(upgraded.copy!)).toBe(10);
    // ST12: an Atom of format 10 sees a newer format and stops with store.too_new
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: olderPlan }))).toBe("store.too_new");

    // Existing format-10 agent-created atom stays intact
    const notes = (await upgraded.child(null, "notes"))!;
    const byAgent = (await upgraded.child(notes.id, "by-agent"))!;
    expect(byAgent.created_via).toBe("fixture-agent");

    // `agent_trail` records atomically, rolls back with savepoints, enforces cap (`agent.trail_full`), and expires strictly >30d rows
    const owner = (await upgraded.byUrn("user/root"))!.id;
    const t0 = Date.parse("2026-12-20T00:00:00Z");
    const seq1 = await upgraded.recordAgentTrail({
      ownerId: owner,
      agentId: "ag-1",
      atomId: byAgent.id,
      kind: "updated",
      atMs: t0,
      at: new Date(t0).toISOString(),
      allowedBy: null,
      revision: 2,
      name: "by-agent",
      type: "atom",
      parentId: notes.id,
      fromParent: null,
      atoms: null,
      wasDoc: JSON.stringify({ name: "by-agent", type: "atom" }),
      wasConfig: null,
      wasUrn: null,
    });
    expect(seq1).toBeGreaterThan(0);
    expect(await upgraded.countAgentTrailRevisions("ag-1", byAgent.id, 1, 2)).toBe(1);
    expect((await upgraded.agentTrailUsage(owner, t0)).count).toBe(1);

    // Cap enforcement (`maxCount: 1` refuses 2nd write with `agent.trail_full` and writes nothing)
    expect(
      await codeOf(() =>
        upgraded.recordAgentTrail(
          {
            ownerId: owner,
            agentId: "ag-1",
            atomId: byAgent.id,
            kind: "updated",
            atMs: t0 + 1000,
            at: new Date(t0 + 1000).toISOString(),
            allowedBy: null,
            revision: 3,
            name: "by-agent",
            type: "atom",
            parentId: notes.id,
            fromParent: null,
            atoms: null,
            wasDoc: JSON.stringify({ name: "by-agent", type: "atom" }),
            wasConfig: null,
            wasUrn: null,
          },
          { maxCount: 1 },
        ),
      ),
    ).toBe("agent.trail_full");

    // `agent_reads` skips nonexistent agent IDs and emits zero `C1` changes
    await upgraded.addAgentReads([{ agentId: "not-a-real-agent", ownerId: owner, day: "2026-12-20", count: 5 }], "2026-11-20");
    expect(await upgraded.listAgentReads("not-a-real-agent", "2026-11-20")).toEqual([]);
    await upgraded.close();

    const db = new Database(file);
    const counted = db.query("select count(*) as atoms, (select count(*) from change) as changes from atom").get() as { atoms: number; changes: number };
    expect(counted).toEqual(before);
    db.close(true);
    expect(astray(file)).toBe(0);
  });

  test("FL9 ST7 a store of format 11 is brought to format 12 with its copy: preserves agent_trail and stops an Atom of format 11", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-11.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(11);
    const olderPlan: Plan = { format: 11, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 11)) };
    const openOlder = new Database(file);
    const before = openOlder.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(before.trail).toBe(1);

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-11.copy`);
    expect(formatOf(upgraded.copy!)).toBe(11);
    // ST12: an Atom of format 11 sees a newer format and stops with store.too_new
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: olderPlan }))).toBe("store.too_new");

    // Existing format-11 atoms and agent_trail stay intact
    expect(await upgraded.byUrn("type/user.prefs")).not.toBeNull();
    const owner = (await upgraded.byUrn("user/root"))!.id;
    expect((await upgraded.agentTrailUsage(owner, Date.parse("2026-12-21T00:00:00Z"))).count).toBe(1);
    await upgraded.close();

    const db = new Database(file);
    const counted = db.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(counted).toEqual(before);
    db.close(true);
    expect(astray(file)).toBe(0);
  });

  test("FL10 ST7 a store of format 12 is brought to format 13 with its copy: preserves atom.file* and agent_trail and stops an Atom of format 12", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-12.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(12);
    const olderPlan: Plan = { format: 12, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 12)) };
    const openOlder = new Database(file);
    const before = openOlder.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(before.trail).toBe(1);

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-12.copy`);
    expect(formatOf(upgraded.copy!)).toBe(12);
    // ST12: an Atom of format 12 sees a newer format and stops with store.too_new
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: olderPlan }))).toBe("store.too_new");

    // Existing format-12 atoms (including atom.file.markdown) and agent_trail stay intact
    expect(await upgraded.byUrn("type/atom.file.markdown")).not.toBeNull();
    const notes = (await upgraded.child(null, "notes"))!;
    expect((await upgraded.child(notes.id, "sample.md"))?.type).toBe("atom.file.markdown");
    const owner = (await upgraded.byUrn("user/root"))!.id;
    expect((await upgraded.agentTrailUsage(owner, Date.parse("2026-12-21T00:00:00Z"))).count).toBe(1);
    await upgraded.close();

    const db = new Database(file);
    const counted = db.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(counted).toEqual(before);
    db.close(true);
    expect(astray(file)).toBe(0);
  });

  test("#297 ST7 a store of format 13 is brought to format 15 in one start with one copy: adds draft/base, opened, bin tables, preserves atoms/trail, and stops format 13 and 14", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-13.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(13);
    const plan13: Plan = { format: 13, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 13)) };
    const plan14: Plan = { format: 14, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 14)) };
    const openOlder = new Database(file);
    const before = openOlder.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(before.trail).toBe(1);

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    // One upgrade from 13 to 15 makes ONE copy (`format-13.copy`), never an intermediate `format-14.copy`.
    expect(upgraded.copy).toBe(`${file}.format-13.copy`);
    expect(existsSync(`${file}.format-13.copy`)).toBe(true);
    expect(existsSync(`${file}.format-14.copy`)).toBe(false);
    expect(formatOf(upgraded.copy!)).toBe(13);
    expect((openOlder.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FORMAT);
    openOlder.close(true);
    expect(await codeOf(() => Kernel.open(file, { plan: plan13 }))).toBe("store.too_new");
    expect(await codeOf(() => Kernel.open(file, { plan: plan14 }))).toBe("store.too_new");

    // Existing format-13 atoms (`registry/avioos`, `atom.file.markdown`) and `agent_trail` stay intact.
    expect(await upgraded.byUrn("registry/avioos")).not.toBeNull();
    expect(await upgraded.byUrn("type/atom.file.markdown")).not.toBeNull();
    const owner = (await upgraded.byUrn("user/root"))!.id;
    expect((await upgraded.agentTrailUsage(owner, Date.parse("2026-12-22T00:00:00Z"))).count).toBe(1);

    // Format 14+15 operational tables (`draft` with `base`, `opened`, `bin`) work immediately after one-step upgrade.
    const notes = (await upgraded.child(null, "notes"))!;
    const sampleSha = "a".repeat(64);
    await upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: notes.revision, base: sampleSha, text: "draft text", at: Date.now() });
    const savedDraft = await upgraded.getDraft(owner, notes.id);
    expect(savedDraft?.text).toBe("draft text");
    expect(savedDraft?.base).toBe(sampleSha);
    expect((await upgraded.listDraftMetas(owner))[0]?.base).toBe(sampleSha);
    // Updating existing draft can switch `base` (including to `null` for types without a text hash).
    await upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: notes.revision + 1, base: null, text: "draft text 2", at: Date.now() + 1 });
    expect((await upgraded.getDraft(owner, notes.id))?.base).toBeNull();
    // CL2 parity: raw NUL in draft text and invalid `base` (empty, NUL, lone surrogate, > 128 B) are refused with input.invalid on both SQLite and PostgreSQL.
    expect(await codeOf(() => upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: 1, base: null, text: "bad\u0000text", at: Date.now() }))).toBe("input.invalid");
    expect(await codeOf(() => upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: 1, base: "", text: "ok", at: Date.now() }))).toBe("input.invalid");
    expect(await codeOf(() => upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: 1, base: "abc\u0000def", text: "ok", at: Date.now() }))).toBe("input.invalid");
    expect(await codeOf(() => upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: 1, base: "\ud800", text: "ok", at: Date.now() }))).toBe("input.invalid");
    expect(await codeOf(() => upgraded.putDraft({ userId: owner, atomId: notes.id, app: "@avioos/editor", revision: 1, base: "x".repeat(129), text: "ok", at: Date.now() }))).toBe("input.invalid");
    await upgraded.recordOpened([{ userId: owner, atomId: notes.id, at: Date.now() }]);
    expect((await upgraded.listOpened(owner)).map(o => o.atomId)).toEqual([notes.id]);
    await upgraded.close();
    // ST13 parity: recordOpened refuses on a closed kernel.
    expect(await codeOf(() => upgraded.recordOpened([{ userId: owner, atomId: notes.id, at: Date.now() }]))).toBe("store.closed");

    const db = new Database(file);
    const counted = db.query("select count(*) as atoms, (select count(*) from change) as changes, (select count(*) from agent_trail) as trail from atom").get() as {
      atoms: number;
      changes: number;
      trail: number;
    };
    expect(counted).toEqual(before);
    db.close(true);
    expect(astray(file)).toBe(0);
  });

  test("#297 ST7 a store of format 14 is brought to format 15 with its copy: adds nullable draft.base, preserves existing format-14 drafts as base=null, and stops format 14", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-14.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(14);
    const plan14: Plan = { format: 14, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 14)) };

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-14.copy`);
    expect(formatOf(upgraded.copy!)).toBe(14);
    expect(await codeOf(() => Kernel.open(file, { plan: plan14 }))).toBe("store.too_new");

    // Pre-existing format-14 draft row stays intact with `base: null` (unknown base).
    const owner = (await upgraded.byUrn("user/root"))!.id;
    const notes = (await upgraded.child(null, "notes"))!;
    const sampleMd = (await upgraded.child(notes.id, "sample.md"))!;
    const existing = await upgraded.getDraft(owner, sampleMd.id);
    expect(existing).not.toBeNull();
    expect(existing!.text).toBe("unsaved format-14 draft");
    expect(existing!.base).toBeNull();
    expect((await upgraded.listDraftMetas(owner))[0]?.base).toBeNull();
    expect((await upgraded.listOpened(owner)).map(o => o.atomId)).toEqual([sampleMd.id]);

    // Updating the upgraded draft records a non-null `base` hash cleanly.
    const sha = "d".repeat(64);
    await upgraded.putDraft({ userId: owner, atomId: sampleMd.id, app: "@avioos/editor", revision: sampleMd.revision, base: sha, text: "updated after upgrade", at: Date.now() });
    expect((await upgraded.getDraft(owner, sampleMd.id))?.base).toBe(sha);
    await upgraded.close();
    expect(astray(file)).toBe(0);
  });

  test("#309 ST7 format 15 -> 16 upgrade fills sort_key in the same tx, keeps draft.base, adds atom_ix_order, and stops format 15", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-15.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(15);
    const plan15: Plan = { format: 15, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 15)) };

    const upgraded = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upgraded.pragma("user_version")).toBe(FORMAT);
    expect(upgraded.copy).toBe(`${file}.format-15.copy`);
    expect(formatOf(upgraded.copy!)).toBe(15);
    expect(await codeOf(() => Kernel.open(file, { plan: plan15 }))).toBe("store.too_new");

    const owner = (await upgraded.byUrn("user/root"))!.id;
    const notes = (await upgraded.child(null, "notes"))!;
    const sampleMd = (await upgraded.child(notes.id, "sample.md"))!;
    expect((await upgraded.getDraft(owner, sampleMd.id))?.base).toBe("sha256-format15-base");
    await upgraded.close();

    const db = new Database(file);
    try {
      const sorting = db.query("select value from store where name = 'sorting'").get() as { value: string } | null;
      expect(sorting?.value).toBe(SORTING);
      const ix = db.query("select sql from sqlite_master where type = 'index' and name = 'atom_ix_order'").get() as { sql: string } | null;
      expect(ix?.sql).toBe("CREATE INDEX atom_ix_order on atom (coalesce(parent_id, ''), sort_key, name)");
      const rows = db.query("select id, name, sort_key from atom").all() as { id: string; name: string; sort_key: string }[];
      expect(rows.length).toBeGreaterThanOrEqual(207);
      for (const r of rows) expect(r.sort_key).toBe(sortKey(r.name));
    } finally {
      db.close(true);
    }
    expect(astray(file)).toBe(0);
  });

  test("#309 PLAN.after[16] fills sort_key before #settleSorting runs, backfill batches at 50 and skips unchanged rows", () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-15.sqlite", import.meta.url)), file);
    const { db, copy } = openStore(file);
    try {
      expect(copy).toBe(`${file}.format-15.copy`);
      expect((db.query("select value from store where name = 'sorting'").get() as { value: string } | null)?.value).toBe(SORTING);
      const rows = db.query("select id, name, sort_key from atom").all() as { id: string; name: string; sort_key: string }[];
      expect(rows.length).toBeGreaterThanOrEqual(207);
      for (const r of rows) expect(r.sort_key).toBe(sortKey(r.name));

      // Multi-batch backfill (207 rows at batchSize = 50 -> 5 batches).
      db.run("update atom set sort_key = 'BROKEN'");
      db.run("update store set value = 'old-sorting-0000' where name = 'sorting'");
      const beforeAll = (db.query("select total_changes() as n").get() as { n: number }).n;
      backfillSortKeysSqlite(db, 50);
      const afterAll = (db.query("select total_changes() as n").get() as { n: number }).n;
      expect(afterAll - beforeAll).toBe(rows.length + 1); // every atom row + store['sorting']
      const fixed = db.query("select name, sort_key from atom").all() as { name: string; sort_key: string }[];
      for (const r of fixed) expect(r.sort_key).toBe(sortKey(r.name));

      // Re-running skips every unchanged atom row (only writes store['sorting']).
      const beforeNoop = (db.query("select total_changes() as n").get() as { n: number }).n;
      backfillSortKeysSqlite(db, 50);
      const afterNoop = (db.query("select total_changes() as n").get() as { n: number }).n;
      expect(afterNoop - beforeNoop).toBe(1);
    } finally {
      db.close(true);
    }
  });

  test("#309 ST19 two-kernel SQLite: stale SORTING write clears mark without refusing and next open rebuilds", async () => {
    const file = newFile();
    const kA = await Kernel.open(file);
    const kB = await Kernel.open(file);
    try {
      await kA.create({ parent_id: null, doc: { name: "before", type: "atom" } });
      // Simulate kB having opened with another SORTING and rebuilt every row.
      const db = new Database(file);
      try {
        db.run("update store set value = 'other-sorting-00' where name = 'sorting'");
        db.run("update atom set sort_key = 'OTHER_KEY'");
      } finally {
        db.close(true);
      }

      // kA (still open) writes: succeeds, deletes store['sorting'], writes kA's key for the new row.
      const added = await kA.create({ parent_id: null, doc: { name: "file 2", type: "atom" } });
      const mid = new Database(file);
      try {
        const mark = mid.query("select value from store where name = 'sorting'").get() as { value: string } | null;
        expect(mark).toBeNull();
        const addedRow = mid.query("select name, sort_key from atom where id = ?").get(added.id) as { name: string; sort_key: string };
        expect(addedRow.sort_key).toBe(sortKey(addedRow.name));
        const otherRow = mid.query("select sort_key from atom where name = 'before'").get() as { sort_key: string };
        expect(otherRow.sort_key).toBe("OTHER_KEY");
      } finally {
        mid.close(true);
      }

      // Nested rollback restores sortingChecked so a subsequent outer create still clears the foreign mark.
      const db2 = new Database(file);
      try {
        db2.run("insert or replace into store (name, value) values ('sorting', 'other-sorting-00')");
      } finally {
        db2.close(true);
      }
      await kA.transaction(async tx => {
        try {
          await tx.transaction(async inner => {
            await inner.create({ parent_id: null, doc: { name: "rolled-back-309", type: "atom" } });
            throw new Error("force rollback");
          });
        } catch {
          // expected rollback
        }
        await tx.create({ parent_id: null, doc: { name: "outer-after-rb", type: "atom" } });
      });
      const mid2 = new Database(file);
      try {
        expect(mid2.query("select value from store where name = 'sorting'").get()).toBeNull();
      } finally {
        mid2.close(true);
      }
    } finally {
      await kB.close();
      await kA.close();
    }

    // Reopening sees the cleared mark, rebuilds every row, and stamps SORTING.
    const kC = await Kernel.open(file);
    await kC.close();
    const check = new Database(file);
    try {
      const mark = check.query("select value from store where name = 'sorting'").get() as { value: string } | null;
      expect(mark?.value).toBe(SORTING);
      const rows = check.query("select name, sort_key from atom").all() as { name: string; sort_key: string }[];
      for (const r of rows) expect(r.sort_key).toBe(sortKey(r.name));
    } finally {
      check.close(true);
    }
  });

  test("#309 ST19 wrong SORTING mark and corrupted sort_keys are rebuilt before answering", async () => {
    const file = newFile();
    const k1 = await Kernel.open(file);
    const a = await k1.create({ parent_id: null, doc: { name: "file 2", type: "atom" } });
    const b = await k1.create({ parent_id: null, doc: { name: "file 10", type: "atom" } });
    const c = await k1.create({ parent_id: null, doc: { name: "Café", type: "atom" } });
    await k1.close();

    const db = new Database(file);
    db.run("update store set value = 'wrong-sorting-00' where name = 'sorting'");
    db.run("update atom set sort_key = 'BROKEN'");
    db.close(true);

    const k2 = await Kernel.open(file);
    await k2.close();

    const check = new Database(file);
    try {
      expect((check.query("select value from store where name = 'sorting'").get() as { value: string }).value).toBe(SORTING);
      const rows = check.query("select id, name, sort_key from atom").all() as { id: string; name: string; sort_key: string }[];
      expect(rows.map(r => r.id).sort()).toEqual([a.id, b.id, c.id].sort());
      for (const r of rows) expect(r.sort_key).toBe(sortKey(r.name));
    } finally {
      check.close(true);
    }
  });

  test("#309 ST5/ST19 SIGKILL mid-fill leaves format 15 intact and reopening completes format 16", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-15.sqlite", import.meta.url)), file);
    const storeMod = Bun.fileURLToPath(new URL("./store.ts", import.meta.url));
    const script = `
      import { openStore, STEPS } from ${JSON.stringify(storeMod)};
      openStore(${JSON.stringify(file)}, {
        plan: {
          format: 16,
          steps: STEPS,
          after: {
            16: (db) => {
              const rows = db.query("select rowid, name from atom order by rowid limit 100").all();
              const upd = db.prepare("update atom set sort_key = ? where rowid = ?");
              for (const r of rows) upd.run("PARTIAL", r.rowid);
              process.kill(process.pid, "SIGKILL");
            },
          },
        },
      });
    `;
    const child = Bun.spawn([Bun.argv[0]!, "-e", script], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(formatOf(file)).toBe(15);

    const recovered = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(recovered.pragma("user_version")).toBe(FORMAT);
    await recovered.close();

    const db = new Database(file);
    try {
      expect((db.query("select value from store where name = 'sorting'").get() as { value: string }).value).toBe(SORTING);
      const rows = db.query("select name, sort_key from atom").all() as { name: string; sort_key: string }[];
      for (const r of rows) expect(r.sort_key).toBe(sortKey(r.name));
    } finally {
      db.close(true);
    }
  });

  test("#309 every write path keeps sort_key exact and no kernel read exposes sort_key", async () => {
    const file = newFile();
    const k = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    await loadSnapshot(asModel(k), await readSnapshot(seedFile));
    const rootUser = (await k.byUrn("user/root"))!.id;
    const f1 = await k.create({ parent_id: null, doc: { name: "Work", type: "atom.folder" } }, rootUser);
    const a2 = await k.create({ parent_id: f1.id, doc: { name: "file 2", type: "atom" } }, rootUser);
    const a10 = await k.create({ parent_id: f1.id, doc: { name: "file 10", type: "atom" } }, rootUser);
    await k.update(a10.id, { doc: { name: "Café 10", type: "atom" } }, rootUser);

    // Move to Bin + restore via insertBulkSubtree
    const srcFolder = await k.create({ parent_id: f1.id, doc: { name: "ToBin", type: "atom.folder" } }, rootUser);
    const srcLeaf = await k.create({ parent_id: srcFolder.id, doc: { name: "Draft 02", type: "atom" } }, rootUser);
    const stats = (await k.subtreeBinStats(srcFolder.id, 100, 1024 * 1024))!;
    await k.moveToBin({
      atomId: srcFolder.id,
      binId: "bin000000001",
      ownerId: rootUser,
      by: rootUser,
      byVia: null,
      byAllowedBy: null,
      fromParent: f1.id,
      name: "ToBin",
      rootId: srcFolder.id,
      rootType: "atom.folder",
      at: Date.now(),
      atoms: stats.atoms,
      bytes: stats.bytes,
      grants: [],
      shareCount: 0,
    });
    const nowIso = new Date().toISOString();
    await k.insertBulkSubtree({
      rootId: "restored0001",
      deleteBinId: "bin000000001",
      atoms: [
        {
          id: "restored0001",
          parent_id: f1.id,
          path: `${f1.id}/restored0001`,
          name: "Restored 2",
          type: "atom.folder",
          system: false,
          doc: { name: "Restored 2", type: "atom.folder" },
          docText: JSON.stringify({ name: "Restored 2", type: "atom.folder" }),
          config: null,
          configText: null,
          urn: null,
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: rootUser,
          updated_by: rootUser,
          created_via: null,
          updated_via: null,
          text_by: null,
          text_via: null,
        },
        {
          id: "restored0002",
          parent_id: "restored0001",
          path: `${f1.id}/restored0001/restored0002`,
          name: "Copied 10",
          type: "atom",
          system: false,
          doc: { name: "Copied 10", type: "atom" },
          docText: JSON.stringify({ name: "Copied 10", type: "atom" }),
          config: null,
          configText: null,
          urn: null,
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: rootUser,
          updated_by: rootUser,
          created_via: null,
          updated_via: null,
          text_by: null,
          text_via: null,
        },
      ],
      grants: [],
    });
    expect(srcLeaf.id.length).toBeGreaterThan(0);

    // Import snapshot path on a fresh empty store
    const impFile = newFile();
    const imp = await Kernel.open(impFile, { unindexed: ["sessions", "vault", "agents", "held"] });
    async function* rows() {
      yield {
        id: "imp000000001",
        parent_id: null,
        path: "imp000000001",
        name: "Imported 9",
        type: "atom",
        system: 0,
        doc: JSON.stringify({ name: "Imported 9", type: "atom" }),
        config: null,
        urn: null,
        revision: 1,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: rootUser,
        updated_by: rootUser,
      };
    }
    await imp.importSnapshot({ seed_revision: null, unindexed: [], rows: rows() });
    await imp.close();

    // Verify no kernel read exposes `sort_key`.
    const g = await k.get(a2.id);
    const gm = await k.getMany([a2.id, a10.id]);
    const ch = await k.child(f1.id, "file 2");
    const children = await k.children(f1.id);
    const childrenAs = await k.childrenAs(rootUser, "atom.get", f1.id);
    const childrenLight = await k.childrenAsLight(rootUser, "atom.get", f1.id);
    const sub = await k.subtree(f1.id);
    const urnAtom = await k.byUrn("user/root");
    for (const obj of [g, ...gm, ch, ...children.atoms, ...childrenAs.atoms, ...childrenLight.atoms, ...sub.atoms, urnAtom]) {
      expect(obj).not.toBeNull();
      expect("sort_key" in obj!).toBe(false);
    }
    await k.close();

    for (const f of [file, impFile]) {
      const db = new Database(f);
      try {
        const all = db.query("select name, sort_key from atom").all() as { name: string; sort_key: string }[];
        for (const r of all) expect(r.sort_key).toBe(sortKey(r.name));
      } finally {
        db.close(true);
      }
    }
  });

  test("#309 source guard: only the single writer method writes atom.name or atom.sort_key", () => {
    const updateWritesNameOrKey = (src: string): RegExpMatchArray[] =>
      [...src.matchAll(/UPDATE\s+atom\b[\s\S]*?\bSET\b((?:(?!\bWHERE\b|;|`|\n\s*\n)[\s\S])*)/gi)].filter(m =>
        /\b(?:name|sort_key)\s*=/i.test(m[1]!),
      );

    const sqliteSrc = readFileSync(Bun.fileURLToPath(new URL("./kernel.ts", import.meta.url)), "utf8");
    expect([...sqliteSrc.matchAll(/this\.#insert\.run\(/g)]).toHaveLength(1);
    expect([...sqliteSrc.matchAll(/this\.#write\.run\(/g)]).toHaveLength(1);
    expect([...sqliteSrc.matchAll(/#writeAtomRow\(/g)].length).toBeGreaterThanOrEqual(6);
    expect([...sqliteSrc.matchAll(/INSERT\s+INTO\s+atom\s*\(/gi)]).toHaveLength(1); // STATEMENTS.insert only
    const sqliteUpdates = updateWritesNameOrKey(sqliteSrc);
    expect(sqliteUpdates).toHaveLength(1); // STATEMENTS.write only
    expect(sqliteUpdates[0]![0]).toContain("sort_key = ?");

    const pgSrc = readFileSync(Bun.fileURLToPath(new URL("./postgres.ts", import.meta.url)), "utf8");
    const pgInserts = [...pgSrc.matchAll(/INSERT\s+INTO\s+atom\s*\(/gi)];
    expect(pgInserts).toHaveLength(3); // all 3 live inside #writeAtomPg
    const writerStart = pgSrc.indexOf("async #writeAtomPg(");
    const writerEnd = pgSrc.indexOf("async #settleSortingPg(", writerStart);
    expect(writerStart).toBeGreaterThan(-1);
    expect(writerEnd).toBeGreaterThan(writerStart);
    for (const m of pgInserts) {
      expect(m.index!).toBeGreaterThan(writerStart);
      expect(m.index!).toBeLessThan(writerEnd);
    }
    const bfStart = pgSrc.indexOf("export async function backfillSortKeysPg(");
    const bfEnd = pgSrc.indexOf("function waitOfPg(", bfStart);
    const pgUpdates = updateWritesNameOrKey(pgSrc);
    expect(pgUpdates).toHaveLength(2); // #writeAtomPg + backfillSortKeysPg
    expect(
      pgUpdates.every(m => (m.index! > writerStart && m.index! < writerEnd) || (m.index! > bfStart && m.index! < bfEnd)),
    ).toBe(true);

    const searchDir = Bun.fileURLToPath(new URL("./search", import.meta.url));
    for (const name of readdirSync(searchDir)) {
      if (!name.endsWith(".ts")) continue;
      const src = readFileSync(join(searchDir, name), "utf8");
      expect([...src.matchAll(/INSERT\s+INTO\s+atom\s*\(/gi)]).toHaveLength(0);
      expect(updateWritesNameOrKey(src)).toHaveLength(0);
    }
  });

  test("#309 H14 Commit 2 (SQLite): ordering, empty-key chars, 63x U+1D160 mark, v1 marks -> page 1, stale row, and renamed/deleted cursor", async () => {
    const file = newFile();
    const k = await Kernel.open(file);
    await loadSnapshot(asModel(k), await readSnapshot(seedFile));
    const rootUser = (await k.byUrn("user/root"))!.id;
    const folder = await k.create({ parent_id: (await k.byUrn("userdir/root"))!.id, doc: { name: "OrderBox", type: "atom.folder" } }, rootUser);

    // Collect legal BMP characters whose sortKey is empty (all combining marks stripped by fold/stripFolded).
    const emptyChars: string[] = [];
    for (let cp = 0x20; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      if (sortKey(c) === "") emptyChars.push(c);
    }
    expect(emptyChars.length).toBeGreaterThanOrEqual(50);

    const tricky = [
      "Work",
      "drafts",
      "file 10",
      "file 2",
      "file 02",
      "café",
      "cafe",
      "I",
      "İ",
      "i",
      "ı",
      "\uffff",
      "\u{10000}",
      "\u{1D160}".repeat(63),
      ...emptyChars,
    ];
    for (const name of tricky) {
      await k.create({ parent_id: folder.id, doc: { name, type: "atom" } }, rootUser);
    }
    const expected = tricky.toSorted(compareNames);

    // Full pagination at limit 1 for children, childrenAs, and childrenAsLight (also proves 63x U+1D160 seals cleanly!).
    const walk = async (
      fn: (page: { limit: number; after?: string }) => Promise<{ atoms: { name: string }[]; next: string | null }>,
      limit: number,
    ): Promise<string[]> => {
      const out: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < tricky.length + 10; i++) {
        const p = await fn(after === undefined ? { limit } : { limit, after });
        out.push(...p.atoms.map(a => a.name));
        if (p.next === null) return out;
        after = p.next;
      }
      throw new Error("pagination did not terminate");
    };

    expect(await walk(p => k.children(folder.id, p), 1)).toEqual(expected);
    expect(await walk(p => k.childrenAs(rootUser, "atom.list", folder.id, p), 1)).toEqual(expected);
    expect(await walk(p => k.childrenAsLight(rootUser, "atom.list", folder.id, p), 1)).toEqual(expected);

    // Legacy v1 marks -> page 1 (not middle, not page.invalid); wrong parent/user/permission -> page.invalid.
    await k.close();
    const markKey = keysIn(file)[0]!;
    const marks = new Marks(markKey);
    const k2 = await Kernel.open(file);
    const midName = expected[Math.floor(expected.length / 2)]!;
    const v1Children = marks.seal(JSON.stringify(["children", folder.id]), midName);
    const v1As = marks.seal(JSON.stringify(["childrenAs", folder.id, rootUser, "atom.list"]), midName);
    const v1Light = marks.seal(JSON.stringify(["childrenAsLight", folder.id, rootUser, "atom.list"]), midName);
    expect((await k2.children(folder.id, { limit: 2, after: v1Children })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
    expect((await k2.childrenAs(rootUser, "atom.list", folder.id, { limit: 2, after: v1As })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
    expect((await k2.childrenAsLight(rootUser, "atom.list", folder.id, { limit: 2, after: v1Light })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
    const v1WrongParent = marks.seal(JSON.stringify(["children", "wrong-parent"]), midName);
    expect(await codeOf(() => k2.children(folder.id, { limit: 2, after: v1WrongParent }))).toBe("page.invalid");
    const v1WrongUser = marks.seal(JSON.stringify(["childrenAs", folder.id, "other-user", "atom.list"]), midName);
    expect(await codeOf(() => k2.childrenAs(rootUser, "atom.list", folder.id, { limit: 2, after: v1WrongUser }))).toBe("page.invalid");
    const v1WrongPerm = marks.seal(JSON.stringify(["childrenAsLight", folder.id, rootUser, "atom.get"]), midName);
    expect(await codeOf(() => k2.childrenAsLight(rootUser, "atom.list", folder.id, { limit: 2, after: v1WrongPerm }))).toBe("page.invalid");
    await k2.close();

    // Stale sort_key at a page boundary: every row appears exactly once and pagination terminates.
    const staleFile = newFile();
    const ks = await Kernel.open(staleFile);
    await loadSnapshot(asModel(ks), await readSnapshot(seedFile));
    const sUser = (await ks.byUrn("user/root"))!.id;
    const sFolder = await ks.create({ parent_id: (await ks.byUrn("userdir/root"))!.id, doc: { name: "StaleBox", type: "atom.folder" } }, sUser);
    const sNames = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
    for (const n of sNames) await ks.create({ parent_id: sFolder.id, doc: { name: n, type: "atom" } }, sUser);
    await ks.close();

    const db = new Database(staleFile);
    // Give 'beta' a stale sort_key that places it after 'delta'.
    db.run("update atom set sort_key = 'delta_stale' where coalesce(parent_id, '') = ? and name = 'beta'", [sFolder.id]);
    db.close(true);

    const ks2 = await Kernel.open(staleFile);
    for (const limit of [1, 2]) {
      const seenC = await walk(p => ks2.children(sFolder.id, p), limit);
      const seenA = await walk(p => ks2.childrenAs(sUser, "atom.list", sFolder.id, p), limit);
      const seenL = await walk(p => ks2.childrenAsLight(sUser, "atom.list", sFolder.id, p), limit);
      expect(seenC).toHaveLength(sNames.length);
      expect(new Set(seenC)).toEqual(new Set(sNames));
      expect(seenA).toEqual(seenC);
      expect(seenL).toEqual(seenC);
    }

    // Last row of page 1 deleted or renamed between pages: continues via computed fallback with no repeat.
    const cleanFile = newFile();
    const kc = await Kernel.open(cleanFile);
    const cFolder = await kc.create({ parent_id: null, doc: { name: "MutBox", type: "atom.folder" } });
    const cAtoms: Record<string, string> = {};
    for (const n of ["file 1", "file 2", "file 3", "file 10", "file 20"]) {
      cAtoms[n] = (await kc.create({ parent_id: cFolder.id, doc: { name: n, type: "atom" } })).id;
    }
    const p1Del = await kc.children(cFolder.id, { limit: 2 });
    expect(p1Del.atoms.map(a => a.name)).toEqual(["file 1", "file 2"]);
    await kc.remove(cAtoms["file 2"]!);
    const p2Del = await kc.children(cFolder.id, { limit: 10, after: p1Del.next! });
    expect(p2Del.atoms.map(a => a.name)).toEqual(["file 3", "file 10", "file 20"]);

    const p1Ren = await kc.children(cFolder.id, { limit: 2 });
    expect(p1Ren.atoms.map(a => a.name)).toEqual(["file 1", "file 3"]);
    await kc.update(cAtoms["file 3"]!, { doc: { name: "file 30", type: "atom" } });
    const p2Ren = await kc.children(cFolder.id, { limit: 10, after: p1Ren.next! });
    expect(p2Ren.atoms.map(a => a.name)).toEqual(["file 10", "file 20", "file 30"]);
    await kc.close();
    await ks2.close();
  });

  test("#309 H14 tree (scanPlacesAs breadth) matches children order, truncates as a prefix, and works over multiple places", async () => {
    const file = newFile();
    const k = await Kernel.open(file);
    await loadSnapshot(asModel(k), await readSnapshot(seedFile));
    const rootUser = (await k.byUrn("user/root"))!.id;
    const home = (await k.byUrn("userdir/root"))!.id;
    const mixed = ["Work", "drafts", "file 10", "file 2", "file 02", "café", "cafe", "Bravo", "alpha", "I", "ı", "Zulu"];
    const box = await k.create({ parent_id: home, doc: { name: "TreeBox", type: "atom.folder" } }, rootUser);
    const placeA = await k.create({ parent_id: home, doc: { name: "PlaceA", type: "atom.folder" } }, rootUser);
    const placeB = await k.create({ parent_id: home, doc: { name: "PlaceB", type: "atom.folder" } }, rootUser);
    for (const name of mixed) {
      await k.create({ parent_id: box.id, doc: { name, type: "atom" } }, rootUser);
      await k.create({ parent_id: placeA.id, doc: { name, type: "atom" } }, rootUser);
      await k.create({ parent_id: placeB.id, doc: { name, type: "atom" } }, rootUser);
    }

    const expected = (await k.children(box.id, { limit: 100 })).atoms.map(a => a.name);
    expect(expected).toEqual(mixed.toSorted(compareNames));

    const tree = await k.scanPlacesAs(rootUser, box.id, { permission: "atom.list", order: "breadth" });
    expect(tree.truncated).toBe(false);
    expect(tree.places.map(p => p.name)).toEqual(expected);
    for (const p of tree.places) expect("sort_key" in (p as unknown as Record<string, unknown>)).toBe(false);

    const cut = await k.scanPlacesAs(rootUser, box.id, { permission: "atom.list", order: "breadth", limit: 5 });
    expect(cut.truncated).toBe(true);
    expect(cut.places.map(p => p.name)).toEqual(expected.slice(0, 5));

    const multi = await k.scanPlacesAs(rootUser, [placeA.id, placeB.id], { permission: "atom.list", order: "breadth" });
    expect(multi.truncated).toBe(false);
    expect(multi.places.map(p => p.name)).toEqual(["PlaceA", "PlaceB", ...expected, ...expected]);
    for (const p of multi.places) expect("sort_key" in (p as unknown as Record<string, unknown>)).toBe(false);

    const multiCut = await k.scanPlacesAs(rootUser, [placeA.id, placeB.id], { permission: "atom.list", order: "breadth", limit: 5 });
    expect(multiCut.truncated).toBe(true);
    expect(multiCut.places.map(p => p.name)).toEqual(["PlaceA", "PlaceB", ...expected.slice(0, 3)]);
    await k.close();
  });

  test("#297 childrenAsLight SQL statements never select doc or config", () => {
    for (const sql of [LIGHT_ATOM_SQL_SQLITE, LIGHT_ATOM_SQL_PG]) {
      const selectClause = sql.toLowerCase().split("from")[0]!;
      expect(selectClause).not.toMatch(/\bdoc\b/);
      expect(selectClause).not.toMatch(/\bconfig\b/);
      expect(selectClause).not.toContain("*");
    }
  });

  test("ST7 the steps of a format that is on main are what they were", () => {
    // The fingerprint of the steps of each format, taken when the format went to main.
    // A step is never edited: a change to what is stored is a new format, with a new line here
    // and a store of the format before in ./fixtures.
    const onMain: Record<number, string> = {
      1: "4dc7017af0c80be3c918fe10fb349b7b6185ee91b7387bc9d89059529ccb2d0d",
      2: "101f2b8e9619bae26de6faff2897c556f6f225312cf512453f4f6e4388e74aaa",
      3: "fdb31ce4008f077cc3212c550047de294c6549e38976b2a8f970a51996e070fc",
      4: "a92bc2d9e06fef207012f6344b9e18ed7caaffcdaa00226f6d458c650ff874b7",
      5: "b63858b655535355ed907719079e3f948cc9aed85e8b1d34893274522b7fdc20",
      6: "d5a887fe5bf332cb3e54ae1a5ead6c9f5a430dda7e158413949552ac387ca94b",
      7: "d5a887fe5bf332cb3e54ae1a5ead6c9f5a430dda7e158413949552ac387ca94b",
      8: "f5888c3269123236fbbdc1967ecde1d61c05774132c207abe219daee4934de64",
      9: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      10: "6d61af5805ce75f1dcc1683540bb10f52aa65747eb17cb123d9846dde453c07a",
      11: "7afc055251dae4e2a85bbf6c28f74005412e821e1ef93bbcc9712bbee64d0849",
      12: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      13: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      14: "0279d0e6373de9dbfacb2d98f1166a2bd470a7c44fe151367abc41ba046a6acd",
      15: "971d224907c5f3a02c1efad6895f4476c601ef3b490c40c329ceba1f8dc00d74",
      16: "289a8021eab9de4ca661a89be9e7e6a6166c86601f9ba8aae359d5683b0bf3b1",
      17: "47de2dfa2a7628ee8373862c1950658bc277d819eae7aa8d767b63d245394bb1",
      18: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      19: "39c921a6adba4c0f5ad763c66a85281c0557a5b885eb56e84c7e965c6583500f",
      20: "194c25ebaf40031342ffb5060645a66b68abb19e864ab4a2daf96fbe01e9258c",
    };
    const now = Object.fromEntries(Object.entries(STEPS).map(([format, steps]) => [format, createHash("sha256").update(JSON.stringify(steps)).digest("hex")]));
    expect(now).toEqual(onMain);
    // and a store of every format before this one is kept
    for (let format = 1; format < FORMAT; format++) {
      expect(existsSync(Bun.fileURLToPath(new URL(`./fixtures/format-${format}.sqlite`, import.meta.url)))).toBe(true);
    }
  });

  test("ST9 two Atoms that make the same atoms at the same moment: each is made once", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    await kernel.close();

    // One begins at the first name and the other at the last, at one moment.
    const total = 4000;
    type Made = Timed & { made: number[] };
    const [one, two] = await together<[Made, Made]>(file, ["names", root.id, String(total), "up"], ["names", root.id, String(total), "down"]);
    const all = [...one.made, ...two.made].sort((a, b) => a - b);
    expect(all).toEqual(Array.from({ length: total }, (_, i) => i));

    const db = new Database(file);
    expect((db.query("select count(*) as n from atom where parent_id = ?").get(root.id) as { n: number }).n).toBe(total);
    db.close(true);
  }, 20_000);

  test("ST9 two Atoms that move one subtree while a third makes atoms in it: the tree stays whole", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const a = await kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
    const b = await kernel.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
    const c = await kernel.create({ parent_id: root.id, doc: { name: "c", type: "atom.folder" } });
    const d = await kernel.create({ parent_id: root.id, doc: { name: "d", type: "atom.folder" } });
    const box = await kernel.create({ parent_id: a.id, doc: { name: "box", type: "atom.folder" } });
    await kernel.close();

    const [first, second, maker] = await together<[Timed & { moves: number }, Timed & { moves: number }, Timed & { made: number }]>(
      file,
      ["shuttle", box.id, a.id, b.id, "600"],
      ["shuttle", box.id, c.id, d.id, "600"],
      ["fill", box.id, "600"],
    );
    expect(Math.min(first.moves, second.moves, maker.made)).toBeGreaterThanOrEqual(TURNS);

    expect(astray(file)).toBe(0);
    const db = new Database(file);
    const below = db.query("select count(*) as n from atom where path like ?").get(`%/${box.id}/%`) as { n: number };
    db.close(true);
    expect(below.n).toBe(maker.made);
  }, 20_000);

  test("ST10 what an operation has answered is on the disk, unless the store is opened to be faster", async () => {
    const settings = async (durability?: "full" | "normal") => {
      const kernel = await Kernel.open(newFile(), { durability });
      const values = [kernel.pragma("synchronous"), kernel.pragma("fullfsync")];
      await kernel.close();
      return values;
    };
    expect(await settings()).toEqual([2, 1]); // FULL, and the system asked not to keep writes back
    expect(await settings("full")).toEqual([2, 1]);
    expect(await settings("normal")).toEqual([1, 0]); // NORMAL
  });

  test("ST11 an Atom that writes waits for another that is writing, and fails with store.busy when the wait is not enough; one that reads does not wait", async () => {
    const file = newFile();
    const setup = await Kernel.open(file);
    await loadSnapshot(asModel(setup), await readSnapshot(seedFile));
    const root = await setup.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const user = (await setup.byUrn("user/root"))!;
    await setup.close();

    // Another Atom holds the store in a transaction until it is told to let go.
    const [held, release, waiting] = [`${file}.held`, `${file}.release`, `${file}.waiting`];
    const holder = another<{ held: boolean }>(file, "hold", held, release);
    await until(() => existsSync(held), "the other Atom to hold the store");

    const impatient = await Kernel.open(file, { wait: 0 });
    expect(await codeOf(() => impatient.create({ parent_id: null, doc: { name: "impatient", type: "atom" } }))).toBe("store.busy");
    await impatient.close();

    // One that would wait five seconds to write reads at once, every way there is: these
    // answers come while the store is still held, for nobody has let it go.
    const reader = await Kernel.open(file);
    expect(reader.pragma("busy_timeout")).toBe(5000);
    expect((await reader.get(root.id))?.name).toBe("root");
    expect((await reader.child(null, "root"))?.id).toBe(root.id);
    expect((await reader.byUrn("user/root"))?.id).toBe(user.id);
    expect((await reader.children(root.id)).atoms).toEqual([]);
    expect((await reader.subtree(root.id)).atoms).toHaveLength(1);
    expect(await reader.can(user.id, "atom.get", root.id)).toBe(false);
    expect((await reader.childrenAs(user.id, "atom.list", root.id)).atoms).toEqual([]);
    await reader.close();

    // One that writes waits: it began before the store was let go, and ended after.
    const patient = another<Timed>(file, "make", "patient", waiting);
    await until(() => existsSync(waiting), "the patient Atom to begin");
    await Bun.sleep(150);
    const released = Date.now();
    writeFileSync(release, "go");
    const wrote = await patient;
    await holder;
    expect(wrote.began).toBeLessThan(released);
    expect(wrote.ended).toBeGreaterThanOrEqual(released);

    const after = await Kernel.open(file);
    expect(await after.child(null, "patient")).not.toBeNull();
    expect(await after.child(null, "impatient")).toBeNull();
    await after.close();
  }, 30_000);

  test("ST11 a wait is milliseconds, and Infinity is as long as it takes", async () => {
    const waitOf = async (wait: number) => {
      const kernel = await Kernel.open(newFile(), { wait });
      const value = kernel.pragma("busy_timeout");
      await kernel.close();
      return value;
    };
    expect(await waitOf(250)).toBe(250);
    expect(await waitOf(Infinity)).toBe(2 ** 31 - 1);
    expect(await codeOf(() => Kernel.open(newFile(), { wait: NaN }))).toBe("input.invalid");
    expect(await codeOf(() => Kernel.open(newFile(), { wait: -1 }))).toBe("input.invalid");
  });

  test("ST12 an Atom that is open stops, whatever it is asked, when another has brought the store to a newer format", async () => {
    const file = newFile();
    const open = await Kernel.open(file);
    await loadSnapshot(asModel(open), await readSnapshot(seedFile));
    const atom = await open.create({ parent_id: null, doc: { name: "kept", type: "atom" }, urn: "kept" });
    const user = (await open.byUrn("user/root"))!.id;
    await (await Kernel.open(file, { plan: next })).close();

    for (const work of [
      () => open.get(atom.id),
      () => open.child(null, "kept"),
      () => open.children(null),
      () => open.subtree(atom.id),
      () => open.byUrn("kept"),
      () => open.create({ parent_id: null, doc: { name: "late", type: "atom" } }),
      () => open.update(atom.id, { config: null }),
      () => open.move(atom.id, null),
      () => open.remove(atom.id),
      () => open.can(user, "atom.get", atom.id),
      () => open.childrenAs(user, "atom.get", null),
      () => open.transaction(() => 1),
      () => open.tryTransaction(() => 1),
      () => open.reading(() => 1),
    ]) {
      expect(await codeOf(work)).toBe("store.too_new");
    }
    await open.close();
    expect(await codeOf(() => Kernel.open(file))).toBe("store.too_new");
  });

  test("ST13 an Atom that was closed answers store.closed to everything, and cannot be closed in the middle of a transaction", async () => {
    const { file, id } = await storeWithAnAtom();
    const kernel = await Kernel.open(file);
    expect(await codeOf(() => kernel.transaction(async () => kernel.close()))).toBe("input.invalid");
    expect((await kernel.get(id))?.name).toBe("kept");

    await kernel.close();
    await kernel.close();
    const user = "someone";
    for (const work of [
      () => kernel.get(id),
      () => kernel.child(null, "kept"),
      () => kernel.children(null),
      () => kernel.subtree(id),
      () => kernel.byUrn("types"),
      () => kernel.create({ parent_id: null, doc: { name: "late", type: "atom" } }),
      () => kernel.update(id, { config: null }),
      () => kernel.move(id, null),
      () => kernel.remove(id),
      () => kernel.can(user, "atom.get", id),
      () => kernel.childrenAs(user, "atom.get", null),
      () => kernel.transaction(() => 1),
      () => kernel.tryTransaction(() => 1),
      () => kernel.reading(() => 1),
      () => kernel.pragma("synchronous"),
    ]) {
      expect(await codeOf(work)).toBe("store.closed");
    }
    // and it has let go of the file: nothing of the write-ahead log is needed to read the store
    expect(formatOf(file)).toBe(FORMAT);
  });

  test.skipIf(process.platform === "win32")(
    "ST14 while a copy is written it lies in a folder that only its owner can enter",
    async () => {
      // The owner of this store lets others read it. The folder the copy is written in is
      // there only while it is written: another process looks for it, and an upgrade
      // that fails after its copy is tried until that process has seen one.
      const { file } = await storeWithAnAtom();
      chmodSync(file, 0o644);
      const [watching, seen, stop] = [`${file}.watching`, `${file}.seen`, `${file}.stop`];
      const watcher = another<{ looks: number }>(file, "watch-copy", watching, seen, stop);
      await until(() => existsSync(watching), "the one that watches");
      // Forty copies at least, so that the one who watches sees many of them, at more
      // than one moment of their making; and more, until it has seen one at all.
      for (let attempt = 0; attempt < 500 && (attempt < 40 || !existsSync(seen)); attempt++) {
        expect(await codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
        await Bun.sleep(1);
      }
      writeFileSync(stop, "stop");
      await watcher;
      // Every mode it was ever seen with. A folder that is made open is seen so on every
      // system; one that is made open and closed the moment after is seen so where the
      // moment is long enough to be seen (on macOS it is, on Linux it has not been).
      expect(readFileSync(seen, "utf8")).toBe("700");
    },
    60_000,
  );

  test.skipIf(process.platform === "win32")(
    "ST14 a store that Atom makes, what lies beside it and every copy of it are for their owner alone; a store that was there keeps its mode, and its copy takes it",
    async () => {
      const file = newFile();
      const kernel = await Kernel.open(file);
      await kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } });
      expect([file, `${file}-wal`, `${file}-shm`].map(modeOf)).toEqual(["600", "600", "600"]);
      await kernel.close();
      const upgraded = await Kernel.open(file, { plan: next });
      expect(modeOf(upgraded.copy!)).toBe("600");
      await upgraded.close();
      expect(modeOf(file)).toBe("600");

      // The owner of a store has let a group read it: Atom leaves that as it is, and the copy is like the store.
      const shared = (await storeWithAnAtom()).file;
      chmodSync(shared, 0o640);
      const again = await Kernel.open(shared, { plan: next });
      expect([shared, again.copy!].map(modeOf)).toEqual(["640", "640"]);
      await again.close();

      // A file that is there and empty is a store that is about to be made: it keeps the mode it was given.
      const empty = newFile();
      writeFileSync(empty, "", { mode: 0o644 });
      chmodSync(empty, 0o644);
      await (await Kernel.open(empty)).close();
      expect(modeOf(empty)).toBe("644");
      expect(formatOf(empty)).toBe(FORMAT);
    },
  );

  test("ST15 a copy does not hold the key of the store's marks, whether the upgrade it was made for held or not", async () => {
    const file = newFile();
    const before = await Kernel.open(file);
    for (const name of ["a", "b", "c"]) await before.create({ parent_id: null, doc: { name, type: "atom" } });
    const mark = (await before.children(null, { limit: 1 })).next!;
    await before.close();
    const [key] = keysIn(file);
    // what a server keeps beside it, the fingerprint of the key of the installation, is not a secret, and stays in a copy
    const marked = await Kernel.open(file);
    await marked.setKeyFingerprint("the-fingerprint");
    await marked.close();
    const copy = `${file}.format-${PLAN.format}.copy`;
    // the key is text in the file of the store: a search of a file for it finds it when it is there
    expect(readFileSync(file).includes(Buffer.from(key!))).toBe(true);
    // On Linux this search finds the key when it was only left out of the copy and not
    // written over; Apple's SQLite writes over what is deleted in any case.
    const withoutIt = () => {
      expect(keysIn(copy)).toEqual([]);
      const kept = new Database(copy);
      expect((kept.query("select value from store where name = 'key_fingerprint'").get() as { value: string }).value).toBe("the-fingerprint");
      kept.close(true);
      expect(readFileSync(copy).includes(Buffer.from(key!))).toBe(false);
    };

    // an upgrade that fails leaves its copy behind; the store keeps its key
    expect(await codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
    withoutIt();
    expect(keysIn(file)).toEqual([key!]);

    // one that holds: the copy is without the key, and it is the store as it was in everything else
    const after = await Kernel.open(file, { plan: next });
    expect((await after.children(null, { limit: 1, after: mark })).atoms.map(atom => atom.name)).toEqual(["b"]);
    await after.close();
    withoutIt();

    // A copy that is put back as the store gets a key of its own: it gives marks, and a
    // mark of the store it was copied from is nothing to it.
    const back = await Kernel.open(copy);
    expect((await back.children(null)).atoms.map(atom => atom.name)).toEqual(["a", "b", "c"]);
    expect(await codeOf(() => back.children(null, { limit: 1, after: mark }))).toBe("page.invalid");
    const own = (await back.children(null, { limit: 1 })).next!;
    expect((await back.children(null, { limit: 1, after: own })).atoms.map(atom => atom.name)).toEqual(["b"]);
    await back.close();
    expect(keysIn(copy)).toHaveLength(1);
    expect(keysIn(copy)).not.toEqual([key!]);
  });

  test("ST16 a store that holds what this Atom's format does not allow is not upgraded: it is refused by name, and is as it was", async () => {
    const long = "n".repeat(256);
    const big = 1024 * 1024 + 1;
    // Each puts one thing into a store of format 1 that this Atom does not allow, one step over its limit.
    const nested = (levels: number) => `{"name":"odd","type":"atom","deep":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}}`;
    const breaks: [string, (db: Database) => string][] = [
      ["an id of 13 bytes", db => (written(db, { id: "zz-1-too-long", name: "odd", type: "atom" }), "zz-1-too-long")],
      ["an id with a slash in it", db => (written(db, { id: "zz-1/x", name: "odd", type: "atom" }), "zz-1/x")],
      ["an atom that does not lie where its path says", db => (written(db, { id: "zz-1", name: "odd", type: "atom", path: "zz-0/zz-1" }), "zz-1")],
      ["an atom whose parent is not there", db => (written(db, { id: "zz-1", parent_id: "zz-0", name: "odd", type: "atom" }), "zz-1")],
      ["a system mark that is not what the doc says", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: `{"name":"odd","type":"atom","system":true}` }), "zz-1")],
      ["a doc that says its name twice", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: `{"name":"odd","type":"atom","name":"other"}` }), "zz-1")],
      ["a doc without a type", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: `{"name":"odd"}` }), "zz-1")],
      ["a doc nested 65 levels", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: nested(65) }), "zz-1")],
      ["a config nested 65 levels", db => (written(db, { id: "zz-1", name: "odd", type: "atom", config: nested(65) }), "zz-1")],
      ["a name of 256 bytes", db => (written(db, { id: "zz-1", name: long, type: "atom" }), "zz-1")],
      ["a type of 256 bytes", db => (written(db, { id: "zz-1", name: "odd", type: long }), "zz-1")],
      ["a urn of 256 bytes", db => (written(db, { id: "zz-1", name: "odd", type: "atom", urn: long }), "zz-1")],
      ["a urn that is empty", db => (written(db, { id: "zz-1", name: "odd", type: "atom", urn: "" }), "zz-1")],
      ["a config that is a number", db => (written(db, { id: "zz-1", name: "odd", type: "atom", config: "5" }), "zz-1")],
      ["a config that is a list", db => (written(db, { id: "zz-1", name: "odd", type: "atom", config: "[1,2]" }), "zz-1")],
      ["a doc that is a list", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: "[1,2]" }), "zz-1")],
      ["a doc that is not JSON", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: "{name: odd" }), "zz-1")],
      [
        "a doc nested deeper than the store reads",
        db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: `{"name":"odd","type":"atom","deep":${"[".repeat(3000)}${"]".repeat(3000)}}` }), "zz-1"),
      ],
      ["a doc of a mebibyte and a byte", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: docOf({ name: "odd", type: "atom" }, big) }), "zz-1")],
      ["a config of a mebibyte and a byte", db => (written(db, { id: "zz-1", name: "odd", type: "atom", config: docOf({}, big) }), "zz-1")],
      ["an atom at level 65", db => chain(db, 65)],
      ["a name that is not what the doc says", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: JSON.stringify({ name: "other", type: "atom" }) }), "zz-1")],
      ["a type that is not what the doc says", db => (written(db, { id: "zz-1", name: "odd", type: "atom", doc: JSON.stringify({ name: "odd", type: "atom.rbac" }) }), "zz-1")],
      [
        "a grant list with a thousand and one grants to groups",
        db => {
          written(db, { id: "zz-1", name: "some-atom", type: "atom.rbac" });
          db.transaction(() => {
            for (let i = 0; i <= 1000; i++) written(db, { id: `zz-g${i}`, parent_id: "zz-1", name: `group-${i}`, type: "atom.rbac.group" });
          })();
          return "zz-1";
        },
      ],
      [
        "a grant to a user of 1,025 bytes",
        db => (written(db, { id: "zz-1", name: "someone", type: "atom.rbac.user", doc: docOf({ name: "someone", type: "atom.rbac.user", role_id: "r" }, 1025) }), "zz-1"),
      ],
      [
        "a grant to a group of 1,025 bytes",
        db => (written(db, { id: "zz-1", name: "some", type: "atom.rbac.group", doc: docOf({ name: "some", type: "atom.rbac.group", role_id: "r" }, 1025) }), "zz-1"),
      ],
    ];
    // What the failure says is in the way, for each of them.
    const says: Record<string, string> = {
      "an id of 13 bytes": "an id of more than 12 bytes, or with a slash in it",
      "an id with a slash in it": "an id of more than 12 bytes, or with a slash in it",
      "an atom that does not lie where its path says": "an atom whose path is not the path of its parent and its own id",
      "an atom whose parent is not there": "an atom whose path is not the path of its parent and its own id",
      "a system mark that is not what the doc says": "a name, a type or a system mark that is not what the doc says",
      "a doc that says its name twice": "a name, a type or a system mark that is not what the doc says",
      "a doc without a type": "does not take (atom.type_required)",
      "a doc nested 65 levels": "does not take (atom.too_large)",
      "a config nested 65 levels": "does not take (atom.too_large)",
      "a name of 256 bytes": "a name, a type or a urn of more than 255 bytes",
      "a type of 256 bytes": "a name, a type or a urn of more than 255 bytes",
      "a urn of 256 bytes": "a name, a type or a urn of more than 255 bytes",
      "a urn that is empty": "a urn that is empty",
      "a config that is a number": "does not take (input.invalid)",
      "a config that is a list": "does not take (input.invalid)",
      "a doc that is a list": "does not take (input.invalid)",
      "a doc that is not JSON": "does not take (not JSON)",
      "a doc nested deeper than the store reads": "does not take (atom.too_large)",
      "a doc of a mebibyte and a byte": "a doc or a config of more than 1048576 bytes",
      "a config of a mebibyte and a byte": "a doc or a config of more than 1048576 bytes",
      "an atom at level 65": "an atom below level 64",
      "a name that is not what the doc says": "a name, a type or a system mark that is not what the doc says",
      "a type that is not what the doc says": "a name, a type or a system mark that is not what the doc says",
      "a grant list with a thousand and one grants to groups": "a grant list with more than 1000 grants to groups",
      "a grant to a user of 1,025 bytes": "a grant of more than 1024 bytes",
      "a grant to a group of 1,025 bytes": "a grant of more than 1024 bytes",
    };
    for (const [what, put] of breaks) {
      const file = newFile();
      copyFileSync(fixture, file);
      const db = new Database(file);
      const inTheWay = put(db);
      db.close(true);
      // and an Atom that died while it wrote a copy has left the folder of it behind
      const left = `${file}.format-1.copy.0192-left.part`;
      mkdirSync(left);
      writeFileSync(join(left, "copy"), "half a copy");

      let failure: unknown;
      try {
        await Kernel.open(file);
      } catch (error) {
        failure = error;
      }
      expect([what, (failure as AtomError | undefined)?.code]).toEqual([what, "store.failed"]);
      // it says what is in the way, and which atom
      expect((failure as AtomError).about).toContain(says[what]!);
      expect([what, (failure as AtomError).about?.includes(`atom ${inTheWay})`)]).toEqual([what, true]);
      expect(formatOf(file)).toBe(1);
      expect(columnsOf(file)).not.toContain("revision");
      expect(existsSync(`${file}.format-1.copy`)).toBe(false);
      // what the one that died left is gone, also when the upgrade is refused
      expect(existsSync(left)).toBe(false);

      // with what was in the way gone, the store is upgraded
      const again = new Database(file);
      again.run("delete from atom where id like 'zz-%'");
      again.close(true);
      const kernel = await Kernel.open(file);
      expect(kernel.pragma("user_version")).toBe(FORMAT);
      await kernel.close();
    }

    // Exactly at each limit, all of it in one store, the store is upgraded.
    const file = newFile();
    copyFileSync(fixture, file);
    const db = new Database(file);
    const most = "n".repeat(255);
    written(db, { id: "zz-names", name: most, type: most, urn: most, doc: JSON.stringify({ name: most, type: most }) });
    written(db, { id: "zz-large", name: "large", type: "atom", doc: docOf({ name: "large", type: "atom" }, big - 1), config: docOf({}, big - 1) });
    written(db, { id: "zz-nested", name: "odd", type: "atom", doc: nested(64), config: nested(64) });
    const deepest = chain(db, 64);
    written(db, { id: "zz-list", name: "list", type: "atom.rbac" });
    db.transaction(() => {
      for (let i = 0; i < 1000; i++) written(db, { id: `zz-g${i}`, parent_id: "zz-list", name: `group-${i}`, type: "atom.rbac.group" });
    })();
    written(db, { id: "zz-grant", parent_id: "zz-list", name: "someone", type: "atom.rbac.user", doc: docOf({ name: "someone", type: "atom.rbac.user", role_id: "r" }, 1024) });
    db.close(true);

    const kernel = await Kernel.open(file);
    expect((await kernel.byUrn(most))?.id).toBe("zz-names");
    expect(Buffer.byteLength(JSON.stringify((await kernel.get("zz-large"))!.doc))).toBe(big - 1);
    expect(Buffer.byteLength(JSON.stringify((await kernel.get("zz-large"))!.config))).toBe(big - 1);
    expect((await kernel.get(deepest))?.path).toHaveLength(64);
    expect((await kernel.get("zz-nested"))?.name).toBe("odd");
    expect((await kernel.children("zz-list", { limit: 1000 })).atoms).toHaveLength(1000);
    expect((await kernel.child("zz-list", "someone"))?.id).toBe("zz-grant");
    await kernel.close();
  });

  test("ST17 what is given to open a store is a path, and its options an object", async () => {
    for (const file of ["", "with\u0000nul.sqlite", 7, null, {}]) expect(await codeOf(() => Kernel.open(file as never))).toBe("input.invalid");
    for (const options of [null, 5, "full", [], { durability: "fast" }, { durability: 1 }]) {
      expect(await codeOf(() => Kernel.open(":memory:", options as never))).toBe("input.invalid");
    }
    await (await Kernel.open(":memory:", {})).close();
    await (await Kernel.open(":memory:", { durability: "normal" })).close();
    await (await Kernel.open()).close();
    await (await Kernel.open(undefined)).close();
    await (await Kernel.open(":memory:", undefined)).close();
    // a path that the system cannot take is a failure of the store, by name
    expect(await codeOf(() => Kernel.open(join(folder, "n".repeat(5000))))).toBe("store.failed");
    expect(await codeOf(() => Kernel.open(join(folder, "n".repeat(300))))).toBe("store.failed");
  });

  test("P17 an atom that takes one of the urns of permissions where the seed does not put them is not kept, and can be put right", async () => {
    // A store without the seed: someone gives a folder of theirs the urn rbac.
    const kernel = await Kernel.open();
    const mine = await kernel.create({ parent_id: null, doc: { name: "mine", type: "atom.folder" } });
    const squatter = await kernel.create({ parent_id: mine.id, doc: { name: "lists", type: "atom.folder" }, urn: "rbac" });
    expect((await kernel.update(squatter.id, { urn: null })).urn).toBeNull();
    await kernel.update(squatter.id, { urn: "rbac" });
    expect(await kernel.remove(mine.id)).toBe(2);
    // and the seed then loads, and keeps its own
    await loadSnapshot(asModel(kernel), await readSnapshot(seedFile));
    const rbac = (await kernel.byUrn("rbac"))!;
    expect(await codeOf(() => kernel.update(rbac.id, { urn: null }))).toBe("atom.kept");
    await kernel.close();

    // An atom that carries the urn system and is not a root, with an rbac below it, is not
    // what the seed makes either.
    const other = await Kernel.open();
    const theirs = await other.create({ parent_id: null, doc: { name: "theirs", type: "atom.folder" } });
    const fake = await other.create({ parent_id: theirs.id, doc: { name: "system", type: "atom.folder" }, urn: "system" });
    await other.create({ parent_id: fake.id, doc: { name: "rbac", type: "atom.folder" }, urn: "rbac" });
    expect(await other.remove(theirs.id)).toBe(3);
    // nor is an atom with one of the four urns that does not lie directly under the root system
    const root = await other.create({ parent_id: null, doc: { name: "system", type: "atom.folder" }, urn: "system" });
    const elsewhere = await other.create({ parent_id: null, doc: { name: "elsewhere", type: "atom.folder" } });
    await other.create({ parent_id: elsewhere.id, doc: { name: "rbac", type: "atom.folder" }, urn: "rbac" });
    expect(await other.remove(elsewhere.id)).toBe(2);
    expect(await other.remove(root.id)).toBe(1);
    await other.close();
  });

  test("ST2 beside its atoms a store keeps the fingerprint of the key of the installation, when a server gives it one", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    expect(await kernel.keyFingerprint()).toBeNull();
    await kernel.setKeyFingerprint("first");
    await kernel.setKeyFingerprint("second");
    expect(await kernel.keyFingerprint()).toBe("second");
    await kernel.close();
    const again = await Kernel.open(file);
    expect(await again.keyFingerprint()).toBe("second");
    expect(await codeOf(() => again.setKeyFingerprint(""))).toBe("input.invalid");
    await again.close();
    // it is kept in the table of what the store knows of itself, beside the key of its marks
    const db = new Database(file);
    expect((db.query("select name from store order by name").all() as { name: string }[]).map(row => row.name)).toEqual(["key_fingerprint", "mark_key", "name_index", "sorting"]);
    db.close(true);
  });

  /** What the store holds of the record, by its numbers. */
  const numbersIn = (file: string): number[] => {
    const db = new Database(file);
    try {
      return (db.query("select number from change order by number").all() as { number: number }[]).map(row => row.number);
    } finally {
      db.close(true);
    }
  };
  const atomNamed = (kernel: WriteTx, name: string) => kernel.create({ parent_id: null, doc: { name, type: "atom" } });

  test("C1 a change holds or goes with the transaction its operation is part of, and one that went took no number", async () => {
    const kernel = await Kernel.open();
    const a = await atomNamed(kernel, "a");
    class Undone extends Error {}

    // a transaction that is undone leaves none
    await expect(
      kernel.transaction(async tx => {
        await atomNamed(tx, "undone");
        await tx.update(a.id, { config: { undone: true } });
        throw new Undone();
      }),
    ).rejects.toThrow(Undone);
    expect((await kernel.changes()).last).toBe(1);

    // a part that is undone leaves none, and what holds around it has its own
    await kernel.transaction(async tx => {
      await atomNamed(tx, "b");
      await expect(
        tx.transaction(async inner => {
          await atomNamed(inner, "undone");
          throw new Undone();
        }),
      ).rejects.toThrow(Undone);
      await tx.update(a.id, { config: { held: true } });
    });
    // C5: the numbers of what was undone were given again: each is one more than the one before
    expect((await kernel.changes()).changes.map(change => [change.number, change.kind, change.name])).toEqual([
      [1, "created", "a"],
      [2, "created", "b"],
      [3, "updated", "a"],
    ]);

    // what a store keeps beside its atoms is no atom, and writing it is no change
    await kernel.setKeyFingerprint("a-fingerprint");
    expect((await kernel.changes()).last).toBe(3);
    await kernel.close();
  });

  test("C3 a transaction says who the operations in it are by, where they say none", async () => {
    const kernel = await Kernel.open();
    const by = async () => (await kernel.changes()).changes.map(change => [change.name, change.kind, change.by]);

    const a = await kernel.transaction(async tx => {
      const made = await atomNamed(tx, "a");
      // one that says a user is by that one
      await tx.update(made.id, { config: { n: 1 } }, "another");
      // a transaction inside it is by the same, unless it says another; and after that one, by the same again
      await tx.transaction(async inner => inner.update(made.id, { config: { n: 2 } }));
      await tx.transaction(async inner => inner.update(made.id, { config: { n: 3 } }), "a-third");
      await tx.move(made.id, null);
      return made;
    }, "the-asker");
    // R10: and the atom names who wrote it, as its change does
    expect([a.created_by, (await kernel.get(a.id))!.updated_by]).toEqual(["the-asker", "the-asker"]);
    // after it, an operation that says none is by nobody; so is one in a transaction that says none
    await atomNamed(kernel, "b");
    await kernel.transaction(async tx => tx.remove(a.id));
    // one that was undone leaves nobody behind either
    await expect(
      kernel.transaction(async () => {
        throw new Error("undone");
      }, "the-undone"),
    ).rejects.toThrow("undone");
    await atomNamed(kernel, "c");
    await kernel.transaction(async tx => tx.remove((await tx.child(null, "c"))!.id), "the-asker");

    expect(await by()).toEqual([
      ["a", "created", "the-asker"],
      ["a", "updated", "another"],
      ["a", "updated", "the-asker"],
      ["a", "updated", "a-third"],
      ["a", "moved", "the-asker"],
      ["b", "created", null],
      ["a", "removed", null],
      ["c", "created", null],
      ["c", "removed", "the-asker"],
    ]);
    // who it is by is text, as the user of an operation is
    expect(await codeOf(() => kernel.transaction(() => undefined, "" as string))).toBe("input.invalid");
    expect(await codeOf(() => kernel.transaction(() => undefined, 7 as unknown as string))).toBe("input.invalid");
    await kernel.close();
  });

  test("C5 with several Atoms writing one store, the numbers follow one another and no change appears behind a reader", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    await kernel.close();

    type Wrote = Timed & { held: number };
    type Read = Timed & { read: number; astray: number; after: number };
    const [one, two, three, reader] = await together<[Wrote, Wrote, Wrote, Read]>(
      file,
      ["scribble", root.id, "600"],
      ["scribble", root.id, "600"],
      ["scribble", root.id, "600"],
      ["follow", "0", "600"],
    );
    // the reader was at it while they wrote, and was given each change after the one before it, none twice, none left out
    expect(reader.astray).toBe(0);
    expect(reader.read).toBeGreaterThan(1);

    // every change that held is there once, under the next number; what was undone took none
    const held = 1 + one.held + two.held + three.held;
    expect(numbersIn(file)).toEqual(Array.from({ length: held }, (_, n) => n + 1));
    const after = await Kernel.open(file);
    expect((await after.changes(held)).last).toBe(held);
    await after.close();
  });

  test("C6 the record keeps the last so many changes, and the numbers go on where it forgot", async () => {
    const file = newFile();
    const kept = 5;
    const kernel = await Kernel.open(file, { plan: { ...PLAN, kept } });
    for (let n = 1; n <= kept; n++) await atomNamed(kernel, `n-${n}`);
    expect(numbersIn(file)).toEqual([1, 2, 3, 4, 5]);
    // the change that puts one out of the last five takes it away, in its own transaction
    await atomNamed(kernel, "n-6");
    expect(numbersIn(file)).toEqual([2, 3, 4, 5, 6]);
    for (let n = 7; n <= 12; n++) await atomNamed(kernel, `n-${n}`);
    expect(numbersIn(file)).toEqual([8, 9, 10, 11, 12]);

    // C7: a reader whose number is the last that was forgotten missed nothing; one before it did, and is given none
    expect(await kernel.changes(7)).toMatchObject({ last: 12, missed: false });
    expect((await kernel.changes(7)).changes.map(change => change.number)).toEqual([8, 9, 10, 11, 12]);
    expect(await kernel.changes(6)).toEqual({ changes: [], first: 8, last: 12, missed: true });
    expect(await kernel.changes(0)).toEqual({ changes: [], first: 8, last: 12, missed: true });
    expect(await kernel.changes(12)).toEqual({ changes: [], first: 8, last: 12, missed: false });
    expect(await kernel.changes(13)).toEqual({ changes: [], first: 8, last: 12, missed: true });
    // C7: `first` is the oldest change kept, of the same state as the rest: one less is the number to read all that is kept from
    expect((await kernel.reading(async tx => tx.changes((await tx.changes(12)).first - 1))).changes.map(change => change.number)).toEqual([8, 9, 10, 11, 12]);

    // one that is undone forgets nothing
    await expect(
      kernel.transaction(async tx => {
        await atomNamed(tx, "undone");
        throw new Error("undone");
      }),
    ).rejects.toThrow("undone");
    expect(numbersIn(file)).toEqual([8, 9, 10, 11, 12]);
    await kernel.close();

    // C5: the numbers are the store's own, and stay when it is packed and opened again
    const db = new Database(file);
    db.run("VACUUM");
    db.close(true);
    expect(numbersIn(file)).toEqual([8, 9, 10, 11, 12]);
    const again = await Kernel.open(file, { plan: { ...PLAN, kept } });
    await atomNamed(again, "n-13");
    expect((await again.changes(12)).changes.map(change => [change.number, change.name])).toEqual([[13, "n-13"]]);
    await again.close();
    expect(numbersIn(file)).toEqual([9, 10, 11, 12, 13]);

    // C7: `missed` is said by what the record holds, whatever this Atom was told to keep: one that keeps more reads the same
    const other = await Kernel.open(file, { plan: { ...PLAN, kept: 50 } });
    expect(await other.changes(8)).toMatchObject({ first: 9, last: 13, missed: false });
    expect(await other.changes(7)).toEqual({ changes: [], first: 9, last: 13, missed: true });
    await other.close();

    // how many it keeps is a whole number, one or more
    expect(await codeOf(() => Kernel.open(newFile(), { plan: { ...PLAN, kept: 0 } }))).toBe("input.invalid");
    expect(await codeOf(() => Kernel.open(newFile(), { plan: { ...PLAN, kept: 1.5 } }))).toBe("input.invalid");
  });

  test("C6 the record of a store keeps a hundred thousand changes unless a test says fewer", async () => {
    expect(CHANGES_KEPT).toBe(100_000);
    const kernel = await Kernel.open();
    for (let n = 1; n <= 7; n++) await atomNamed(kernel, `n-${n}`);
    // nothing of so few is forgotten: a reader from the first is given all, and missed none
    expect(await kernel.changes(0, 1000)).toMatchObject({ last: 7, missed: false });
    expect((await kernel.changes(0, 1000)).changes).toHaveLength(7);
    await kernel.close();
  });

  test("C5 C7 a store that was put back as it was earlier gives again the numbers after the last it holds; a reader ahead of it is told that it missed", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    for (const name of ["a", "b", "c"]) await atomNamed(kernel, name);
    await kernel.close();
    const earlier = `${file}.earlier`;
    copyFileSync(file, earlier);

    const on = await Kernel.open(file);
    for (const name of ["d", "e"]) await atomNamed(on, name);
    expect((await on.changes(3)).changes.map(change => [change.number, change.name])).toEqual([[4, "d"], [5, "e"]]);
    await on.close();

    // put back: the store as it was after three changes
    for (const beside of ["-wal", "-shm"]) rmSync(`${file}${beside}`, { force: true });
    copyFileSync(earlier, file);
    const back = await Kernel.open(file);
    // a reader that had read up to 5 is ahead of this record
    expect(await back.changes(5)).toEqual({ changes: [], first: 1, last: 3, missed: true });
    await atomNamed(back, "f");
    await atomNamed(back, "g");
    // the numbers 4 and 5 are given again, to other changes; once the store has passed the reader's number, the reader is not told (C7)
    expect((await back.changes(3)).changes.map(change => [change.number, change.name])).toEqual([[4, "f"], [5, "g"]]);
    expect(await back.changes(5)).toEqual({ changes: [], first: 1, last: 5, missed: false });
    await back.close();
  });

  test("C7 changes is one of the reads of a reading, and is refused inside a transaction", async () => {
    const file = newFile();
    const reader = await Kernel.open(file);
    const writer = await Kernel.open(file);
    const a = await atomNamed(writer, "a");

    // in a reading, what changed and the atoms it names are read from one state
    await reader.reading(async tx => {
      const before = await tx.changes();
      await atomNamed(writer, "b");
      await writer.update(a.id, { config: { later: true } });
      expect(await tx.changes()).toEqual(before);
      expect((await tx.get(before.changes[0]!.id))!.revision).toBe(before.changes[0]!.revision);
    });
    expect((await reader.changes()).last).toBe(3);

    // inside a transaction it would tell of changes, and give numbers, that are not there when it is undone
    expect(await codeOf(() => writer.transaction(async () => writer.changes()))).toBe("input.invalid");
    expect(
      await codeOf(() =>
        writer.transaction(async tx => {
          await atomNamed(tx, "c");
          await tx.reading(async rtx => rtx.changes());
        }),
      ),
    ).toBe("input.invalid");
    // that refusal undid the transaction it was in; and outside one it is answered again
    expect((await writer.changes()).last).toBe(3);
    await reader.close();
    await writer.close();
    expect(await codeOf(() => writer.changes())).toBe("store.closed");
  });

  test("C9 a store of format 2, written by the Atom of that time, is brought to format 3 with an empty record", async () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-2.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(2);

    const kernel = await Kernel.open(file);
    expect(kernel.pragma("user_version")).toBe(FORMAT);
    // ST6: the copy is the store as it was: of format 2, and without a record
    expect(kernel.copy).toBe(`${file}.format-2.copy`);
    expect(formatOf(kernel.copy!)).toBe(2);
    const copy = new Database(kernel.copy!, { readonly: true });
    expect((copy.query("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map(row => row.name)).toEqual(["atom", "store"]);
    copy.close(true);

    // what was in it is there: the seed, and what was made, changed, moved and removed after it
    const notes = (await kernel.child(null, "notes"))!;
    expect((await kernel.children(notes.id)).atoms.map(atom => [atom.name, atom.revision])).toEqual([
      ["first", 2],
      ["leaf", 2],
    ]);
    expect((await kernel.child(notes.id, "first"))!.doc).toEqual({ name: "first", type: "atom", text: "changed once" });
    expect((await kernel.byUrn("note/first"))!.name).toBe("first");
    expect(await kernel.keyFingerprint()).toBe("a-fingerprint-of-no-key");
    const rootId = (await kernel.byUrn("user/root"))!.id;
    expect(await kernel.can(rootId, "atom.get", (await kernel.byUrn("types"))!.id)).toBe(true);

    // what happened before is not in the record: it is empty, and its first change is 1
    // C7: a record that has none yet: its first is the number after the newest
    expect(await kernel.changes()).toEqual({ changes: [], first: 1, last: 0, missed: false });
    const made = await kernel.create({ parent_id: notes.id, doc: { name: "after", type: "atom" } }, rootId);
    expect((await kernel.changes()).changes).toEqual([
      { number: 1, kind: "created", id: made.id, parent_id: notes.id, path: made.path, name: "after", type: "atom", revision: 1, at: made.created_at, by: rootId },
    ]);
    await kernel.close();
  });

  test("VT7 tryTransaction fails immediately on store.busy, restores busy_timeout before onCommit, and handles errors and nesting", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    try {
      expect(kernel.pragma("busy_timeout")).toBe(5000);

      // 1. Success with by = undefined records by: null and restores busy_timeout BEFORE onCommit runs.
      const observedTimeouts: unknown[] = [];
      const stop = kernel.onCommit(() => {
        observedTimeouts.push(kernel.pragma("busy_timeout"));
      });
      const created = await kernel.tryTransaction(async tx => tx.create({ parent_id: null, doc: { name: "try-ok", type: "atom" } }));
      stop();
      expect(observedTimeouts).toEqual([5000]);
      expect(kernel.pragma("busy_timeout")).toBe(5000);
      expect((await kernel.changes()).changes.at(-1)?.by).toBeNull();
      expect((await kernel.get(created.id))?.name).toBe("try-ok");

      // 2. Contended write lock fails immediately with store.busy and restores busy_timeout.
      const locker = new Database(file);
      locker.run("BEGIN IMMEDIATE");
      try {
        const started = Date.now();
        expect(await codeOf(() => kernel.tryTransaction(async tx => tx.create({ parent_id: null, doc: { name: "try-busy", type: "atom" } })))).toBe("store.busy");
        expect(Date.now() - started).toBeLessThan(1000);
      } finally {
        locker.run("ROLLBACK");
        locker.close(true);
      }
      expect(kernel.pragma("busy_timeout")).toBe(5000);

      // 3. Caller error rolls back, rethrows as-is, and restores busy_timeout.
      const boom = new Error("caller-boom");
      await expect(
        kernel.tryTransaction(async tx => {
          await tx.create({ parent_id: null, doc: { name: "try-rolled", type: "atom" } });
          throw boom;
        }),
      ).rejects.toThrow(boom);
      expect(await kernel.child(null, "try-rolled")).toBeNull();
      expect(kernel.pragma("busy_timeout")).toBe(5000);

      // 4. Nested tryTransaction inside an active transaction succeeds without altering busy_timeout.
      await kernel.transaction(async tx => {
        const nested = await tx.tryTransaction(async inner => inner.create({ parent_id: null, doc: { name: "try-nested", type: "atom" } }));
        expect(nested.name).toBe("try-nested");
        expect(kernel.pragma("busy_timeout")).toBe(5000);
      });
      expect((await kernel.child(null, "try-nested"))?.name).toBe("try-nested");
      expect(kernel.pragma("busy_timeout")).toBe(5000);
    } finally {
      await kernel.close();
    }
  });

  test("R13 CL2 name, type, and urn refuse NUL bytes while doc and config string values round-trip them", async () => {
    const kernel = await Kernel.open();
    try {
      expect(await codeOf(() => kernel.create({ parent_id: null, doc: { name: "bad\u0000name", type: "atom" } }))).toBe("atom.name_invalid");
      expect(await codeOf(() => kernel.create({ parent_id: null, doc: { name: "ok", type: "bad\u0000type" } }))).toBe("atom.type_invalid");
      expect(await codeOf(() => kernel.create({ parent_id: null, doc: { name: "ok", type: "atom" }, urn: "bad\u0000urn" }))).toBe("atom.urn_invalid");

      const created = await kernel.create({
        parent_id: null,
        doc: { name: "with-nul-payload", type: "atom", note: "before\u0000after", nested: { v: "\u0000" } },
        config: { setting: "a\u0000b" },
      });
      expect(created.doc).toEqual({ name: "with-nul-payload", type: "atom", note: "before\u0000after", nested: { v: "\u0000" } });
      expect(created.config).toEqual({ setting: "a\u0000b" });
      const fetched = await kernel.get(created.id);
      expect(fetched?.doc).toEqual(created.doc);
      expect(fetched?.config).toEqual(created.config);

      expect(await codeOf(() => kernel.update(created.id, { doc: { name: "u\u0000n", type: "atom" } }))).toBe("atom.name_invalid");
      expect(await codeOf(() => kernel.update(created.id, { doc: { name: "with-nul-payload", type: "u\u0000t" } }))).toBe("atom.type_invalid");
      expect(await codeOf(() => kernel.update(created.id, { urn: "u\u0000u" }))).toBe("atom.urn_invalid");
    } finally {
      await kernel.close();
    }
  });

  test("CL1 tx handles omit close, reject stale use after commit, fail concurrent in-process tryTransaction with store.busy, and support nested tx operations", async () => {
    const kernel = await Kernel.open();
    try {
      let staleReadTx!: ReadTx;
      await kernel.reading(async tx => {
        expect("close" in tx).toBe(false);
        staleReadTx = tx;
        await tx.reading(async inner => {
          expect("close" in inner).toBe(false);
          expect(await inner.children(null)).toEqual({ atoms: [], next: null });
        });
      });
      expect(await codeOf(() => staleReadTx.children(null))).toBe("input.invalid");

      let staleWriteTx!: WriteTx;
      await kernel.transaction(async tx => {
        expect("close" in tx).toBe(false);
        staleWriteTx = tx;
        await tx.setKeyFingerprint("fp-cl1");
        await tx.setSeedRevision(7);
        await tx.transaction(async inner => {
          expect("close" in inner).toBe(false);
          await inner.create({ parent_id: null, doc: { name: "cl1-inner", type: "atom" } });
          await inner.reading(async rtx => {
            expect("close" in rtx).toBe(false);
            expect((await rtx.child(null, "cl1-inner"))?.name).toBe("cl1-inner");
          });
        });
        expect(await tx.keyFingerprint()).toBe("fp-cl1");
        expect(await tx.seedRevision()).toBe(7);
      });
      expect(await codeOf(() => staleWriteTx.create({ parent_id: null, doc: { name: "stale", type: "atom" } }))).toBe("input.invalid");
      expect(await codeOf(() => staleWriteTx.get("anything"))).toBe("input.invalid");
      expect(await kernel.keyFingerprint()).toBe("fp-cl1");
      expect(await kernel.seedRevision()).toBe(7);
      expect((await kernel.child(null, "cl1-inner"))?.name).toBe("cl1-inner");

      // Concurrent in-process tryTransaction fails immediately with store.busy while another transaction holds the lock.
      let releaseHolder!: () => void;
      const held = new Promise<void>(resolve => {
        releaseHolder = resolve;
      });
      let entered!: () => void;
      const inside = new Promise<void>(resolve => {
        entered = resolve;
      });
      const holder = kernel.transaction(async tx => {
        await tx.create({ parent_id: null, doc: { name: "holder-atom", type: "atom" } });
        entered();
        await held;
      });
      await inside;
      // ST13 / CL1: concurrent kernel.close() while another transaction is active is refused with input.invalid.
      expect(await codeOf(() => kernel.close())).toBe("input.invalid");
      const started = Date.now();
      expect(await codeOf(() => kernel.tryTransaction(async tx => tx.create({ parent_id: null, doc: { name: "contender", type: "atom" } })))).toBe("store.busy");
      expect(Date.now() - started).toBeLessThan(1000);
      releaseHolder();
      await holder;
      expect((await kernel.child(null, "holder-atom"))?.name).toBe("holder-atom");
      expect(await kernel.child(null, "contender")).toBeNull();

      // Concurrent parent write while child savepoint is active serializes cleanly (child rollback must not roll back parent write).
      await kernel.transaction(async tx => {
        let releaseInner!: () => void;
        const innerHold = new Promise<void>(resolve => {
          releaseInner = resolve;
        });
        let innerReady!: () => void;
        const innerStarted = new Promise<void>(resolve => {
          innerReady = resolve;
        });
        const failingChild = tx.transaction(async inner => {
          await inner.create({ parent_id: null, doc: { name: "inner-rolled-back", type: "atom" } });
          innerReady();
          await innerHold;
          throw new Error("rollback inner");
        }, "child-user");
        await innerStarted;
        const parentWrite = tx.create({ parent_id: null, doc: { name: "parent-survives", type: "atom" } });
        releaseInner();
        await expect(failingChild).rejects.toThrow("rollback inner");
        await parentWrite;
      }, "outer-user");
      expect(await kernel.child(null, "inner-rolled-back")).toBeNull();
      const survived = await kernel.child(null, "parent-survives");
      expect(survived?.name).toBe("parent-survives");
      expect(survived?.created_by).toBe("outer-user");

      // Queued sibling nested transaction fails with input.invalid if outer transaction ends before it runs.
      let queuedSiblingCode!: Promise<string>;
      let releaseFirst!: () => void;
      const firstHold = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      let firstReady!: () => void;
      const firstStarted = new Promise<void>(resolve => {
        firstReady = resolve;
      });
      await expect(
        kernel.transaction(async tx => {
          const p1 = tx.transaction(async inner => {
            await inner.create({ parent_id: null, doc: { name: "p1", type: "atom" } });
            firstReady();
            await firstHold;
          });
          await firstStarted;
          const p2 = tx.transaction(async inner => {
            await inner.create({ parent_id: null, doc: { name: "p2-stale", type: "atom" } });
          });
          queuedSiblingCode = codeOf(() => p2);
          releaseFirst();
          await p1;
          throw new Error("abort outer");
        }),
      ).rejects.toThrow("abort outer");
      expect(await queuedSiblingCode).toBe("input.invalid");
      expect(await kernel.child(null, "p2-stale")).toBeNull();

      // Unawaited child ReadTx/WriteTx is invalidated when outer transaction ends.
      let leakedChild!: ReadTx;
      await kernel.transaction(async tx => {
        void tx.reading(async rtx => {
          leakedChild = rtx;
          await new Promise(resolve => setTimeout(resolve, 20));
        });
      });
      expect(await codeOf(() => leakedChild.children(null))).toBe("input.invalid");
    } finally {
      await kernel.close();
    }
  });

  test("FL12 ST9 scanPlacesAs and getMany enforce permissions, exclusions, depth/visit/limit caps, and W3-safe probeChildren", async () => {
    const file = newFile();
    const kernel = await Kernel.open(file);
    try {
      const sys = await kernel.create({ parent_id: null, doc: { name: "system", type: "atom.folder", system: true }, urn: "system" });
      const perms = await kernel.create({ parent_id: sys.id, doc: { name: "permissions", type: "atom.folder", system: true }, urn: "permissions" });
      const roles = await kernel.create({ parent_id: sys.id, doc: { name: "roles", type: "atom.folder", system: true }, urn: "roles" });
      const rbac = await kernel.create({ parent_id: sys.id, doc: { name: "rbac", type: "atom.folder", system: true }, urn: "rbac" });
      const pGet = await kernel.create({ parent_id: perms.id, doc: { name: "atom.get", type: "atom.permission", system: true } });
      const pList = await kernel.create({ parent_id: perms.id, doc: { name: "atom.list", type: "atom.permission", system: true } });
      const rBoth = await kernel.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role", system: true } });
      await kernel.create({ parent_id: rBoth.id, doc: { name: pGet.id, type: "atom.role.permission", system: true } });
      await kernel.create({ parent_id: rBoth.id, doc: { name: pList.id, type: "atom.role.permission", system: true } });
      const rListOnly = await kernel.create({ parent_id: roles.id, doc: { name: "lister", type: "atom.role", system: true } });
      await kernel.create({ parent_id: rListOnly.id, doc: { name: pList.id, type: "atom.role.permission", system: true } });

      const alice = "user-alice-1";
      const root = await kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
      const rootList = await kernel.create({ parent_id: rbac.id, doc: { name: root.id, type: "atom.rbac", system: true } });
      await kernel.create({ parent_id: rootList.id, doc: { name: alice, type: "atom.rbac.user", role_id: rBoth.id, system: true } });

      const alpha = await kernel.create({ parent_id: root.id, doc: { name: "alpha", type: "atom.folder" } });
      const beta = await kernel.create({ parent_id: root.id, doc: { name: "beta", type: "atom.folder" } });
      const secret = await kernel.create({ parent_id: root.id, doc: { name: "secret", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: root.id, doc: { name: "hidden", type: "atom.folder" } });
      const listOnly = await kernel.create({ parent_id: root.id, doc: { name: "list-only", type: "atom.folder" } });

      // Remove alice from `hidden` and give list-only on `list-only`.
      await kernel.create({ parent_id: rbac.id, doc: { name: hidden.id, type: "atom.rbac", system: true } });
      const loList = await kernel.create({ parent_id: rbac.id, doc: { name: listOnly.id, type: "atom.rbac", system: true } });
      await kernel.create({ parent_id: loList.id, doc: { name: alice, type: "atom.rbac.user", role_id: rListOnly.id, system: true } });

      const aChild = await kernel.create({ parent_id: alpha.id, doc: { name: "a.txt", type: "atom.file.text", text: "hello" } });
      const aDeep = await kernel.create({ parent_id: alpha.id, doc: { name: "sub", type: "atom.folder" } });
      const aLeaf = await kernel.create({ parent_id: aDeep.id, doc: { name: "deep.txt", type: "atom.file.text", text: "deep" } });
      // `beta` holds ONLY a hidden child -> `probeChildren` must report `hasChildren = false` (zero W3 oracle!).
      const betaHidden = await kernel.create({ parent_id: beta.id, doc: { name: "only-hidden", type: "atom.folder" } });
      await kernel.create({ parent_id: rbac.id, doc: { name: betaHidden.id, type: "atom.rbac", system: true } });
      await kernel.create({ parent_id: secret.id, doc: { name: "vault-like", type: "atom.file.text", text: "top-secret" } });
      await kernel.create({ parent_id: hidden.id, doc: { name: "unseen", type: "atom.file.text", text: "nope" } });

      // Breadth scan depth 1 with probeChildren: alpha (hasChildren=true), beta (hasChildren=false!), excludes secret/hidden/list-only.
      const d1 = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 1,
        excluding: [secret.id],
        probeChildren: true,
      });
      expect(d1.places.map(p => p.name)).toEqual(["alpha", "beta"]);
      expect(d1.hasChildren.has(alpha.id)).toBe(true);
      expect(d1.hasChildren.has(beta.id)).toBe(false);
      expect(d1.hasChildren.has(root.id)).toBe(false);
      expect(d1.truncated).toBe(false);

      // `probeChildren` `needsMore` loop: `gamma` has `[00-hidden, 01-visible]` -> still discovers visible second child!
      const gamma = await kernel.create({ parent_id: root.id, doc: { name: "gamma", type: "atom.folder" } });
      const gammaHidden = await kernel.create({ parent_id: gamma.id, doc: { name: "00-hidden", type: "atom.folder" } });
      await kernel.create({ parent_id: rbac.id, doc: { name: gammaHidden.id, type: "atom.rbac", system: true } });
      const gammaVisible = await kernel.create({ parent_id: gamma.id, doc: { name: "01-visible", type: "atom.file.text", text: "ok" } });
      const d1Gamma = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 1,
        excluding: [secret.id],
        probeChildren: true,
      });
      expect(d1Gamma.hasChildren.has(gamma.id)).toBe(true);

      // `allow` predicate prunes subtrees cleanly.
      const allowPruned = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        excluding: [secret.id],
        allow: p => p.id !== alpha.id,
      });
      expect(allowPruned.places.some(p => p.id === alpha.id || p.id === aChild.id || p.id === aLeaf.id)).toBe(false);
      expect(allowPruned.places.some(p => p.id === gammaVisible.id)).toBe(true);

      // `excluding` an ancestor of `root_id` returns empty immediately.
      const underExcluded = await kernel.scanPlacesAs(alice, alpha.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        excluding: [root.id],
      });
      expect(underExcluded.places).toEqual([]);
      expect(underExcluded.visited).toBe(0);
      expect(underExcluded.truncated).toBe(false);

      // Breadth scan depth 2: visits alpha/a.txt and alpha/sub (with hasChildren=true because of deep.txt).
      const d2 = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 2,
        excluding: [secret.id],
        probeChildren: true,
      });
      expect(d2.places.map(p => p.name)).toEqual(["alpha", "beta", "gamma", "a.txt", "sub", "01-visible"]);
      expect(d2.hasChildren.has(aDeep.id)).toBe(true);
      expect(d2.hasChildren.has(aChild.id)).toBe(false);
      expect(d2.truncated).toBe(false);

      // Limit truncation reports truncated=true cleanly.
      const limited = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 3,
        limit: 2,
        excluding: [secret.id],
      });
      expect(limited.places.map(p => p.name)).toEqual(["alpha", "beta"]);
      expect(limited.truncated).toBe(true);

      // Path scan visits all readable descendants while skipping excluded/unpermitted subtrees.
      const pathScan = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        excluding: [secret.id],
      });
      expect(pathScan.places.map(p => p.id).sort()).toEqual([alpha.id, beta.id, gamma.id, aChild.id, aDeep.id, aLeaf.id, gammaVisible.id].sort());
      expect(pathScan.truncated).toBe(false);

      // Deterministic `maxVisited` boundary right before an excluded (`shut`) subtree with readable rows after it:
      // sort the 3 top children by ID and exclude the middle one so exact `beforeCount` rows precede `shut` and rows follow it!
      const orderedTop = [alpha, beta, gamma].sort((a, b) => (a.id < b.id ? -1 : 1));
      const midShut = orderedTop[1]!;
      const beforeShut = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        excluding: [midShut.id, secret.id, hidden.id, listOnly.id],
      });
      const midShutPath = midShut.path.join("/");
      const beforeCount = beforeShut.places.filter(p => p.path < midShutPath).length;
      expect(beforeCount).toBeGreaterThan(0);
      const exactShutBoundary = await kernel.scanPlacesAs(alice, root.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        maxVisited: beforeCount,
        excluding: [midShut.id, secret.id, hidden.id, listOnly.id],
      });
      expect(exactShutBoundary.visited).toBe(beforeCount);
      expect(exactShutBoundary.truncated).toBe(true);

      // `ReadTx` and `WriteTx` handles expose `scanPlacesAs` and `getMany`, and `getMany` handles duplicates, missing IDs, sparse holes, and > PAGE_LIMIT.
      await kernel.reading(async rtx => {
        const dup = await rtx.getMany([aLeaf.id, "missing-atom", aChild.id, aLeaf.id]);
        expect(dup.map(a => a.id)).toEqual([aLeaf.id, aChild.id, aLeaf.id]);
        expect(await rtx.getMany([])).toEqual([]);
        const sub = await rtx.scanPlacesAs(alice, alpha.id, { permission: "atom.get", order: "breadth", maxDepth: 1 });
        expect(sub.places.map(p => p.name)).toEqual(["a.txt", "sub"]);
      });
      await kernel.transaction(async wtx => {
        const sub = await wtx.scanPlacesAs(alice, alpha.id, { permission: "atom.get", order: "breadth", maxDepth: 1 });
        expect(sub.places.length).toBe(2);
        const got = await wtx.getMany([aChild.id]);
        expect(got.map(a => a.id)).toEqual([aChild.id]);
      });
      // Multi-top `scanPlacesAs`: tops emitted first, counted in `limit`, depth below them, overlapping tops never duplicated.
      expect(await kernel.scanPlacesAs(alice, [], { permission: "atom.get" })).toEqual({
        places: [],
        hasChildren: new Set(),
        visited: 0,
        truncated: false,
      });
      const multiBreadth = await kernel.scanPlacesAs(alice, [alpha.id, gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 1,
        probeChildren: true,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(multiBreadth.places.map(p => p.id)).toEqual([alpha.id, gamma.id, aChild.id, aDeep.id, gammaVisible.id]);
      expect(multiBreadth.hasChildren.has(alpha.id)).toBe(true);
      expect(multiBreadth.hasChildren.has(gamma.id)).toBe(true);
      expect(multiBreadth.hasChildren.has(aDeep.id)).toBe(true);
      expect(multiBreadth.truncated).toBe(false);

      const multiBreadthLimited = await kernel.scanPlacesAs(alice, [alpha.id, gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 1,
        limit: 3,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(multiBreadthLimited.places.map(p => p.id)).toEqual([alpha.id, gamma.id, aChild.id]);
      expect(multiBreadthLimited.truncated).toBe(true);

      const overlapBreadth = await kernel.scanPlacesAs(alice, [aDeep.id, alpha.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 2,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(new Set(overlapBreadth.places.map(p => p.id)).size).toBe(overlapBreadth.places.length);
      expect(overlapBreadth.places.map(p => p.id)).toEqual([aDeep.id, alpha.id, aLeaf.id, aChild.id]);

      const multiPath = await kernel.scanPlacesAs(alice, [alpha.id, gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(multiPath.places[0]!.id).toBe(alpha.id);
      expect(new Set(multiPath.places.map(p => p.id)).size).toBe(multiPath.places.length);
      expect(multiPath.places.map(p => p.id).sort()).toEqual([alpha.id, aChild.id, aDeep.id, aLeaf.id, gamma.id, gammaVisible.id].sort());
      expect(multiPath.truncated).toBe(false);

      const overlapPath = await kernel.scanPlacesAs(alice, [aDeep.id, alpha.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(new Set(overlapPath.places.map(p => p.id)).size).toBe(overlapPath.places.length);
      expect(overlapPath.places.map(p => p.id).sort()).toEqual([alpha.id, aChild.id, aDeep.id, aLeaf.id].sort());

      const multiPathLimited = await kernel.scanPlacesAs(alice, [alpha.id, gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        limit: 5,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(multiPathLimited.places.length).toBe(5);
      expect(multiPathLimited.truncated).toBe(true);

      // Path-mode visit-budget boundary (#309): when the last top consumes maxVisited, truncated is true.
      const exactBudgetScan = await kernel.scanPlacesAs(alice, [alpha.id, gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        maxVisited: 5,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(exactBudgetScan.visited).toBe(5);
      expect(exactBudgetScan.truncated).toBe(true);
      const belowBudgetScan = await kernel.scanPlacesAs(alice, [gamma.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        maxVisited: 1,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(belowBudgetScan.truncated).toBe(true);

      // Overlapping tops in breadth order: parent reports hasChildren when its only visible child is also a top.
      const overlapParentOnly = await kernel.transaction(async tx => {
        const p = await tx.create({ parent_id: root.id, doc: { name: "only-parent", type: "atom.folder" } });
        const c = await tx.create({ parent_id: p.id, doc: { name: "only-child", type: "atom.folder" } });
        return { p, c };
      });
      const overlapHasChild = await kernel.scanPlacesAs(alice, [overlapParentOnly.p.id, overlapParentOnly.c.id], {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "breadth",
        maxDepth: 1,
        probeChildren: true,
        excluding: [secret.id, hidden.id, listOnly.id],
      });
      expect(overlapHasChild.hasChildren.has(overlapParentOnly.p.id)).toBe(true);

      const sparse = new Array<string>(2);
      sparse[0] = aChild.id;
      expect(await codeOf(() => kernel.getMany(sparse))).toBe("input.invalid");
      expect(await codeOf(() => kernel.getMany(Array.from({ length: PAGE_LIMIT + 1 }, () => aChild.id)))).toBe("input.invalid");
      expect(await codeOf(() => kernel.scanPlacesAs(alice, root.id, { permission: "atom.get", excluding: "not-an-array" as unknown as Id[] }))).toBe("input.invalid");
      expect(await codeOf(() => kernel.scanPlacesAs(alice, root.id, { permission: "atom.get", allow: "not-a-fn" as unknown as () => boolean }))).toBe("input.invalid");
    } finally {
      await kernel.close();
    }
  });

  test("#309 H14: childrenAs/childrenAsLight preserve in-page cursorKey across >100 mostly hidden stale-key children, and breadth scan cut is a prefix at maxVisited=6", async () => {
    const file = newFile();
    const k = await Kernel.open(file);
    try {
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const other = await k.create({ parent_id: (await k.byUrn("users"))!.id, doc: { name: "reader-limited", type: "atom.user" } }, rootUser);
      const perms = (await k.byUrn("permissions"))!;
      const pList = (await k.child(perms.id, "atom.list")) ?? (await k.create({ parent_id: perms.id, doc: { name: "atom.list", type: "atom.permission", system: true } }, rootUser));
      const roles = (await k.byUrn("roles"))!;
      const listRole = await k.create({ parent_id: roles.id, doc: { name: "stale-cursor-lister", type: "atom.role", system: true } }, rootUser);
      await k.create({ parent_id: listRole.id, doc: { name: pList.id, type: "atom.role.permission", system: true } }, rootUser);
      const rbac = (await k.byUrn("rbac"))!;
      const box = await k.create({ parent_id: (await k.byUrn("userdir/root"))!.id, doc: { name: "StalePageBox", type: "atom.folder" } }, rootUser);
      const visibleNames = new Set(["a-000", "a-115"]);
      const boundaryName = "z-boundary";
      const allNames = Array.from({ length: 120 }, (_, i) => {
        if (i === 0) return "a-000";
        if (i === 99) return boundaryName;
        if (i === 115) return "a-115";
        return `a-${String(i).padStart(3, "0")}`;
      });
      const idByName = new Map<string, Id>();
      for (const name of allNames) {
        const made = await k.create({ parent_id: box.id, doc: { name, type: "atom" } }, rootUser);
        idByName.set(name, made.id);
        if (visibleNames.has(name)) {
          const list = await k.create({ parent_id: rbac.id, doc: { name: made.id, type: "atom.rbac" } }, rootUser);
          await k.create({ parent_id: list.id, doc: { name: other.id, type: "atom.rbac.user", role_id: listRole.id } }, rootUser);
        }
      }
      await k.close();

      // Place z-boundary at index 99 (last row of inner step 100) via a stale sort_key between a-099 and a-100.
      // If cursorKey used sortKey(place.name) instead of rowKey, batch 2 seeks past sortKey("z-boundary") and drops a-115!
      const rawDb = new Database(file);
      rawDb.run("update atom set sort_key = ? where id = ?", [`${sortKey("a-098")}_stale`, idByName.get(boundaryName)!]);
      rawDb.close(true);

      const k2 = await Kernel.open(file);
      try {
        const asPage = await k2.childrenAs(other.id, "atom.list", box.id, { limit: 10 });
        const lightPage = await k2.childrenAsLight(other.id, "atom.list", box.id, { limit: 10 });
        expect(asPage.atoms.map(a => a.name)).toEqual(["a-000", "a-115"]);
        expect(lightPage.atoms.map(a => a.name)).toEqual(["a-000", "a-115"]);

        // placesOfChildren({ order: "sort" }) with limit 1 walks Work, drafts, file 10, file 2 via sort_key continuation.
        const pBox = await k2.create({ parent_id: box.id, doc: { name: "PlacesSortBox", type: "atom.folder" } }, rootUser);
        for (const pName of ["Work", "drafts", "file 10", "file 2"]) {
          await k2.create({ parent_id: pBox.id, doc: { name: pName, type: "atom" } }, rootUser);
        }
        const walkedPlaces: string[] = [];
        let pAfter: string | undefined;
        for (let i = 0; i < 10; i++) {
          const page = await k2.placesOfChildren(pBox.id, 1, pAfter, { order: "sort" });
          walkedPlaces.push(...page.map(p => p.name));
          if (page.length < 1) break;
          pAfter = page.at(-1)!.name;
        }
        expect(walkedPlaces).toEqual(["drafts", "file 2", "file 10", "Work"]);
        // Missing/deleted continuation name uses computed sortKey(after) fallback rather than raw name.
        expect((await k2.placesOfChildren(pBox.id, 10, "file 3", { order: "sort" })).map(p => p.name)).toEqual(["file 10", "Work"]);

        // Breadth LATERAL inner order: cut at maxVisited=6 over 4 places with mixed names is an exact prefix of full H14 traversal.
        const placeNames = ["Work", "drafts", "file 10", "file 2"];
        const placeIds: Id[] = [];
        const childNames = ["Zebra", "alpha", "item 10", "item 2"];
        for (const pName of placeNames) {
          const p = await k2.create({ parent_id: box.id, doc: { name: pName, type: "atom.folder" } }, rootUser);
          placeIds.push(p.id);
          for (const cName of childNames) {
            await k2.create({ parent_id: p.id, doc: { name: cName, type: "atom" } }, rootUser);
          }
        }
        const full = await k2.scanPlacesAs(rootUser, placeIds, { permission: "atom.list", order: "breadth" });
        const cut = await k2.scanPlacesAs(rootUser, placeIds, { permission: "atom.list", order: "breadth", maxVisited: 6 });
        expect(cut.truncated).toBe(true);
        // maxVisited counts visible rows only and keeps every row already read (no rollback).
        expect(cut.places.map(p => p.id)).toEqual(full.places.slice(0, 6).map(p => p.id));
        expect(cut.places.length).toBe(6);

        // order: "path" drops an unfinished parent's children when maxHidden is hit inside it,
        // while keeping children of a sibling folder that finished before the limit.
        const pathBox = await k2.create({ parent_id: null, doc: { name: "PathCutBox", type: "atom.folder" } }, rootUser);
        const goodSibling = await k2.create({ parent_id: pathBox.id, doc: { name: "a-good", type: "atom.folder" } }, rootUser);
        const crowdedSibling = await k2.create({ parent_id: pathBox.id, doc: { name: "b-crowded", type: "atom.folder" } }, rootUser);
        const rbacDir = (await k2.byUrn("rbac"))!.id;
        const ownerRole = (await k2.byUrn("role/owner"))!.id;
        const grantUser = async (atomId: Id, userId: Id) => {
          const list = await k2.create({ parent_id: rbacDir, doc: { name: atomId, type: "atom.rbac" } }, rootUser);
          await k2.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: ownerRole } }, rootUser);
        };
        await grantUser(pathBox.id, other.id);
        await k2.create({ parent_id: goodSibling.id, doc: { name: "g1", type: "atom" } }, rootUser);
        await k2.create({ parent_id: goodSibling.id, doc: { name: "g2", type: "atom" } }, rootUser);
        await k2.transaction(async tx => {
          for (let j = 0; j < 20; j++) {
            const x = await tx.create({ parent_id: crowdedSibling.id, doc: { name: `c-${j}`, type: "atom" } }, rootUser);
            await tx.create({ parent_id: rbacDir, doc: { name: x.id, type: "atom.rbac" } }, rootUser);
          }
          await tx.create({ parent_id: crowdedSibling.id, doc: { name: "c-visible", type: "atom" } }, rootUser);
        });
        const pathCut = await k2.scanPlacesAs(other.id, [goodSibling.id, crowdedSibling.id], {
          permission: "atom.list",
          order: "path",
          maxHidden: 10,
        });
        expect(pathCut.truncated).toBe(true);
        const pathCutNames = pathCut.places.map(p => p.name);
        expect(pathCutNames).toContain("g1");
        expect(pathCutNames).toContain("g2");
        expect(pathCutNames).not.toContain("c-visible");
        // Single folder where non-visible rows reach maxHidden: its unfinished direct children are dropped.
        const singlePathCut = await k2.scanPlacesAs(other.id, crowdedSibling.id, {
          permission: "atom.list",
          order: "path",
          maxHidden: 10,
        });
        expect(singlePathCut.truncated).toBe(true);
        expect(singlePathCut.places).toEqual([]);
      } finally {
        await k2.close();
      }
    } finally {
      try { await k.close(); } catch {}
    }
  });

  test("FL12: walk keeps visible rows up to maxVisited and rolls back only on the 2,000 non-visible ceiling", async () => {
    const file = newFile();
    const k = await Kernel.open(file);
    try {
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const users = (await k.byUrn("users"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const role = (await k.byUrn("role/owner"))!.id;
      const alice = (await k.create({ parent_id: users, doc: { name: "fl12-alice", type: "atom.user" } }, rootUser)).id;
      const grant = async (atomId: Id, userId: Id) => {
        const list = await k.create({ parent_id: rbac, doc: { name: atomId, type: "atom.rbac" } }, rootUser);
        await k.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: role } }, rootUser);
      };

      // 1) 1,500 visible children: limit 100 and limit 1,000 with maxVisited 1,000 keep rows with truncated=true.
      const flat = await k.create({ parent_id: null, doc: { name: "Flat1500", type: "atom.folder" } }, rootUser);
      await grant(flat.id, alice);
      for (let start = 0; start < 1500; start += 500) {
        await k.transaction(async tx => {
          for (let i = start; i < start + 500; i++) {
            await tx.create({ parent_id: flat.id, doc: { name: `f-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
          }
        });
      }
      const b100 = await k.scanPlacesAs(alice, flat.id, { permission: "atom.list", order: "breadth", limit: 100, maxVisited: 1000 });
      expect([b100.places.length, b100.truncated]).toEqual([100, true]);
      const b1000 = await k.scanPlacesAs(alice, flat.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000 });
      expect([b1000.places.length, b1000.truncated]).toEqual([1000, true]);
      const p1000 = await k.scanPlacesAs(alice, flat.id, { permission: "atom.list", order: "path", limit: 1000, maxVisited: 1000 });
      expect([p1000.places.length, p1000.truncated]).toEqual([1000, true]);

      // 2) 150 visible among 1,000 hidden: all 150 come back with truncated=false.
      const mixed = await k.create({ parent_id: null, doc: { name: "Mixed150", type: "atom.folder" } }, rootUser);
      await grant(mixed.id, alice);
      for (let start = 0; start < 1000; start += 500) {
        await k.transaction(async tx => {
          for (let i = start; i < start + 500; i++) {
            const h = await tx.create({ parent_id: mixed.id, doc: { name: `0-hid-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
            await tx.create({ parent_id: rbac, doc: { name: h.id, type: "atom.rbac" } }, rootUser);
          }
        });
      }
      await k.transaction(async tx => {
        for (let i = 0; i < 150; i++) {
          await tx.create({ parent_id: mixed.id, doc: { name: `1-vis-${String(i).padStart(3, "0")}`, type: "atom" } }, rootUser);
        }
      });
      const mixB = await k.scanPlacesAs(alice, mixed.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000, probeChildren: true });
      expect([mixB.places.length, mixB.truncated]).toEqual([150, false]);
      const mixP = await k.scanPlacesAs(alice, mixed.id, { permission: "atom.list", order: "path", limit: 1000, maxVisited: 1000 });
      expect([mixP.places.length, mixP.truncated]).toEqual([150, false]);

      // 3) Over 2,000 hidden in a subfolder: rolls back that folder's children, keeps truncated=true and proven hasChildren.
      const outer = await k.create({ parent_id: null, doc: { name: "Over2k", type: "atom.folder" } }, rootUser);
      await grant(outer.id, alice);
      const crowdedSub = await k.create({ parent_id: outer.id, doc: { name: "crowded-sub", type: "atom.folder" } }, rootUser);
      await k.create({ parent_id: crowdedSub.id, doc: { name: "0-shown-first", type: "atom" } }, rootUser);
      for (let start = 0; start < 2005; start += 500) {
        const end = Math.min(2005, start + 500);
        await k.transaction(async tx => {
          for (let i = start; i < end; i++) {
            const h = await tx.create({ parent_id: crowdedSub.id, doc: { name: `1-h-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
            await tx.create({ parent_id: rbac, doc: { name: h.id, type: "atom.rbac" } }, rootUser);
          }
        });
      }
      const overB = await k.scanPlacesAs(alice, outer.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000, probeChildren: true });
      expect(overB.truncated).toBe(true);
      expect(overB.places.map(p => p.id)).toEqual([crowdedSub.id]);
      expect(overB.hasChildren.has(crowdedSub.id)).toBe(true);

      // 4) Path mode: when the non-visible bound stops at top's direct children, keep finished subfolders and drop unfinished direct children.
      const topMix = await k.create({ parent_id: null, doc: { name: "TopMix", type: "atom.folder" } }, rootUser);
      await grant(topMix.id, alice);
      const madeKids: Awaited<ReturnType<typeof k.create>>[] = [];
      await k.transaction(async tx => {
        for (let i = 0; i < 15; i++) {
          madeKids.push(await tx.create({ parent_id: topMix.id, doc: { name: `kid-${i}`, type: "atom.folder" } }, rootUser));
        }
      });
      madeKids.sort((a, b) => (a.id < b.id ? -1 : 1));
      const doneSub = madeKids[0]!;
      const doneLeaf = await k.create({ parent_id: doneSub.id, doc: { name: "done-leaf", type: "atom" } }, rootUser);
      const directFile = madeKids[1]!;
      await k.transaction(async tx => {
        for (let i = 2; i < madeKids.length; i++) {
          await tx.create({ parent_id: rbac, doc: { name: madeKids[i]!.id, type: "atom.rbac" } }, rootUser);
        }
      });
      const topCut = await k.scanPlacesAs(alice, topMix.id, { permission: "atom.list", order: "path", maxHidden: 10 });
      expect(topCut.truncated).toBe(true);
      const keptIds = new Set(topCut.places.map(p => p.id));
      expect(keptIds.has(doneLeaf.id)).toBe(true);
      expect(keptIds.has(doneSub.id)).toBe(true);
      expect(keptIds.has(directFile.id)).toBe(false);

      // 5) Path mode: a hidden folder as unfinished parent inside a visible subfolder drops that visible subfolder's children.
      const nestedTop = await k.create({ parent_id: null, doc: { name: "NestedHidden", type: "atom.folder" } }, rootUser);
      await grant(nestedTop.id, alice);
      const visSub = await k.create({ parent_id: nestedTop.id, doc: { name: "vis-sub", type: "atom.folder" } }, rootUser);
      const visKids: Awaited<ReturnType<typeof k.create>>[] = [];
      await k.transaction(async tx => {
        for (let i = 0; i < 14; i++) {
          visKids.push(await tx.create({ parent_id: visSub.id, doc: { name: `vk-${i}`, type: "atom.folder" } }, rootUser));
        }
      });
      visKids.sort((a, b) => (a.id < b.id ? -1 : 1));
      const visFirstLeaf = visKids[0]!;
      await k.transaction(async tx => {
        for (let i = 1; i < visKids.length; i++) {
          await tx.create({ parent_id: rbac, doc: { name: visKids[i]!.id, type: "atom.rbac" } }, rootUser);
        }
      });
      const nestedCut = await k.scanPlacesAs(alice, nestedTop.id, { permission: "atom.list", order: "path", maxHidden: 10 });
      expect(nestedCut.truncated).toBe(true);
      expect(nestedCut.places.map(p => p.id)).toEqual([visSub.id]);
      expect(nestedCut.places.some(p => p.id === visFirstLeaf.id)).toBe(false);

      // 6) Adaptive path-walk batch step reads far fewer rows across closed folders, and maxVisited stops without limit.
      const closedRoot = await k.create({ parent_id: null, doc: { name: "ClosedWalk250", type: "atom.folder" } }, rootUser);
      await grant(closedRoot.id, alice);
      for (let f = 0; f < 25; f++) {
        await k.transaction(async tx => {
          for (let j = 0; j < 10; j++) {
            const sub = await tx.create({ parent_id: closedRoot.id, doc: { name: `c-${String(f * 10 + j).padStart(3, "0")}`, type: "atom.folder" } }, rootUser);
            await tx.create({ parent_id: rbac, doc: { name: sub.id, type: "atom.rbac" } }, rootUser);
            for (let c = 0; c < 100; c++) {
              await tx.create({ parent_id: sub.id, doc: { name: `k-${c}`, type: "atom" } }, rootUser);
            }
          }
        });
      }
      const { Database } = await import("bun:sqlite");
      const origPrepare = Database.prototype.prepare;
      let rowsRead = 0;
      Database.prototype.prepare = function (this: InstanceType<typeof Database>, ...args: unknown[]) {
        const stmt = origPrepare.apply(this, args as Parameters<typeof origPrepare>);
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...a: unknown[]) => {
          const res = origAll(...(a as Parameters<typeof origAll>));
          if (Array.isArray(res)) rowsRead += res.length;
          return res;
        }) as typeof stmt.all;
        return stmt;
      } as typeof Database.prototype.prepare;
      let k2: Kernel;
      try {
        k2 = await Kernel.open(file);
      } finally {
        Database.prototype.prepare = origPrepare;
      }
      let closedRes;
      try {
        rowsRead = 0;
        closedRes = await k2.scanPlacesAs(alice, closedRoot.id, { permission: "atom.get", order: "path", maxHidden: 2000 });
      } finally {
        await k2.close();
      }
      expect(closedRes.places.length).toBe(0);
      expect(rowsRead).toBeGreaterThan(250);
      expect(rowsRead).toBeLessThan(4000);

      // maxVisited without limit stops at 1,000 visible atoms and sets truncated: true.
      const vis1500 = await k.create({ parent_id: null, doc: { name: "Vis1500", type: "atom.folder" } }, rootUser);
      await grant(vis1500.id, alice);
      for (let batch = 0; batch < 3; batch++) {
        await k.transaction(async tx => {
          for (let i = 0; i < 500; i++) {
            await tx.create({ parent_id: vis1500.id, doc: { name: `v-${String(batch * 500 + i).padStart(4, "0")}`, type: "atom" } }, rootUser);
          }
        });
      }
      const visCap = await k.scanPlacesAs(alice, vis1500.id, { permission: "atom.get", order: "path", maxVisited: 1000 });
      expect(visCap.places.length).toBe(1000);
      expect(visCap.truncated).toBe(true);
    } finally {
      await k.close();
    }
  });

  test("ST19, SR10: missing or different store.sorting marks name_index in the same tx so rebuild survives a crash and preserves folders", async () => {
    const file = newFile();
    const k = await Kernel.open(file, { unindexed: ["sessions", "vault"] });
    try {
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!;
      const note = await k.create({ parent_id: null, doc: { name: "late-note.md", type: "atom.file.markdown", text: "rolling deploy check" } });
      const lists = (await k.byUrn("rbac"))!;
      const list = await k.create({ parent_id: lists.id, doc: { name: note.id, type: "atom.rbac" } });
      const role = (await k.byUrn("role/owner"))!;
      await k.create({ parent_id: list.id, doc: { name: rootUser.id, type: "atom.rbac.user", role_id: role.id } });
      await k.close();

      // Case 1: missing `sorting` + rebuild fails once -> `name_index.fold` is blanked in `#settleSorting`'s tx
      // while keeping `folders` intact, so the next start still rebuilds without needing `unindexed`.
      const raw = new Database(file);
      raw.prepare("delete from store where name = 'sorting'").run();
      raw.prepare("delete from name_key where id = ?1").run(note.id);
      raw.prepare("insert into name_key (word, key, id) values (0, 'staleoldkey', ?1)").run(note.id);
      raw.run("create trigger fail_name_rebuild before delete on name_key begin select raise(abort, 'simulated rebuild fail'); end;");
      raw.close();

      let failed = false;
      try {
        const bad = await Kernel.open(file);
        await bad.close();
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);

      const rawMid = new Database(file);
      rawMid.run("drop trigger fail_name_rebuild");
      const midSorting = rawMid.query("select value from store where name = 'sorting'").get() as { value: string } | null;
      const midNi = JSON.parse((rawMid.query("select value from store where name = 'name_index'").get() as { value: string }).value) as { folders: string[]; fold: string };
      rawMid.close();
      expect(midSorting?.value).toBe(SORTING);
      expect(midNi).toEqual({ folders: ["sessions", "vault"], fold: "" });

      const k2 = await Kernel.open(file);
      try {
        const raw2 = new Database(file, { readonly: true });
        const staleRows = raw2.query("select key from name_key where id = ?1 and key = 'staleoldkey'").all(note.id);
        const ni2 = JSON.parse((raw2.query("select value from store where name = 'name_index'").get() as { value: string }).value) as { folders: string[]; fold: string };
        raw2.close();
        expect(staleRows).toEqual([]);
        expect(ni2).toEqual({ folders: ["sessions", "vault"], fold: FOLDING });
        const found = await k2.findAs(rootUser.id, "atom.get", "late note", 10, undefined, undefined, "names");
        expect(found.atoms.map(a => a.id)).toEqual([note.id]);
      } finally {
        await k2.close();
      }

      // Case 2: `sorting` holds a different value (not missing) -> still rebuilds names.
      const raw3 = new Database(file);
      raw3.prepare("update store set value = 'other-sorting-value' where name = 'sorting'").run();
      raw3.prepare("delete from name_key where id = ?1").run(note.id);
      raw3.prepare("insert into name_key (word, key, id) values (0, 'staleoldkey2', ?1)").run(note.id);
      raw3.close();

      const k3 = await Kernel.open(file);
      try {
        const raw3r = new Database(file, { readonly: true });
        const s3 = raw3r.query("select value from store where name = 'sorting'").get() as { value: string } | null;
        const stale2 = raw3r.query("select key from name_key where id = ?1 and key = 'staleoldkey2'").all(note.id);
        raw3r.close();
        expect(s3?.value).toBe(SORTING);
        expect(stale2).toEqual([]);
        expect((await k3.findAs(rootUser.id, "atom.get", "late note", 10, undefined, undefined, "names")).atoms.map(a => a.id)).toEqual([note.id]);
      } finally {
        await k3.close();
      }

      // Case 3: legacy array shape in `name_index` + missing `sorting` preserves `folders`.
      const raw4 = new Database(file);
      raw4.prepare("delete from store where name = 'sorting'").run();
      raw4.prepare("update store set value = '[\"sessions\",\"vault\"]' where name = 'name_index'").run();
      raw4.close();

      const k4 = await Kernel.open(file);
      try {
        const raw4r = new Database(file, { readonly: true });
        const ni4 = JSON.parse((raw4r.query("select value from store where name = 'name_index'").get() as { value: string }).value) as { folders: string[]; fold: string };
        raw4r.close();
        expect(ni4).toEqual({ folders: ["sessions", "vault"], fold: FOLDING });
      } finally {
        await k4.close();
      }
    } finally {
      await k.close().catch(() => {});
    }
  });

  test("GR1–GR3 Format 17 upgrade from format-16.sqlite, constraints, internal text_by/text_via lifecycle, bin_link, link_wake, and ST8", async () => {
    // 1. Format 16 -> 17 upgrade + ST12 refusal for Format 16 Atom.
    const upFile = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-16.sqlite", import.meta.url)), upFile);
    expect(formatOf(upFile)).toBe(16);
    const upKernel = await Kernel.open(upFile, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upKernel.pragma("user_version")).toBe(FORMAT);
    const beforeUpRows = await upKernel.children(null, { limit: 50 });
    expect(beforeUpRows.atoms.length).toBeGreaterThan(0);
    for (const a of beforeUpRows.atoms) {
      expect("text_by" in (a as unknown as Record<string, unknown>)).toBe(false);
      expect("text_via" in (a as unknown as Record<string, unknown>)).toBe(false);
    }
    await upKernel.close();

    const f16Plan: Plan = { format: 16, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 16)) };
    expect(() => openStore(upFile, { plan: f16Plan })).toThrow("store.too_new");

    const upDb = new Database(upFile, { readonly: true });
    try {
      const tables = (upDb.query("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map(r => r.name);
      expect(tables).toContain("atom_edge");
      expect(tables).toContain("atom_link_pending");
      expect(tables).toContain("link_wake");
      expect(tables).toContain("bin_link");
      const idxs = (upDb.query("select name from sqlite_master where type = 'index'").all() as { name: string }[]).map(r => r.name);
      expect(idxs).toContain("atom_edge_ix_to");
      expect(idxs).toContain("atom_edge_ix_link_one");
      expect(idxs).toContain("atom_link_pending_ix_key");
      expect(idxs).toContain("link_wake_ix_atom");
      const nonNullText = upDb.query("select count(*) as n from atom where text_by is not null or text_via is not null").get() as { n: number };
      expect(nonNullText.n).toBe(0);
      const binCols = (upDb.query("select name from pragma_table_info('bin_atom')").all() as { name: string }[]).map(r => r.name);
      expect(binCols).toContain("text_by");
      expect(binCols).toContain("text_via");
      const binCount = upDb.query("select count(*) as n from bin_atom where bin_id = 'fixture-bin-16' and text_by is null and text_via is null").get() as { n: number };
      expect(binCount.n).toBe(1);
    } finally {
      upDb.close(true);
    }

    // 2. text_by/text_via lifecycle + constraints + internal-only guarantee (atom, change).
    const file = newFile();
    const k = await Kernel.open(file, { unindexed: ["sessions", "vault", "agents", "held"] });
    try {
      const folder = await k.create({ parent_id: null, doc: { name: "Notes", type: "atom.folder" } }, "alice");
      const note = await k.create({ parent_id: folder.id, doc: { name: "Plan", type: "atom", text: "v1" } }, "alice");
      const agentNote = await k.create({ parent_id: folder.id, doc: { name: "AgentPlan", type: "atom", text: "a1" } }, { agent: "agent-1", for: "alice" });
      const sysNote = await k.create({ parent_id: folder.id, doc: { name: "Sys", type: "atom", text: "s1" } });
      expect("text_by" in (note as unknown as Record<string, unknown>)).toBe(false);
      expect("text_via" in (note as unknown as Record<string, unknown>)).toBe(false);
      expect("text_by" in ((await k.get(note.id))! as unknown as Record<string, unknown>)).toBe(false);
      expect("text_via" in ((await k.get(agentNote.id))! as unknown as Record<string, unknown>)).toBe(false);

      const getTextAuthors = (id: string) => {
        const db = new Database(file, { readonly: true });
        try {
          return db.query("select text_by, text_via from atom where id = ?1").get(id) as { text_by: string | null; text_via: string | null } | null;
        } finally {
          db.close(true);
        }
      };

      expect(getTextAuthors(folder.id)).toEqual({ text_by: null, text_via: null });
      expect(getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });
      expect(getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
      expect(getTextAuthors(sysNote.id)).toEqual({ text_by: "", text_via: null });

      // Rename/move and non-text edits preserve BOTH text_by and text_via; text edit by bob updates; system text edit sets ""/null; removing text sets null/null.
      await k.update(agentNote.id, { doc: { name: "AgentPlan 2", type: "atom", text: "a1" }, expecting: 1 }, "bob");
      expect(getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
      await k.move(agentNote.id, null, "charlie");
      expect(getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
      await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v1" }, expecting: 1 }, "bob");
      expect(getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });
      await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v2" }, expecting: 2 }, "bob");
      expect(getTextAuthors(note.id)).toEqual({ text_by: "bob", text_via: null });
      await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v3" }, expecting: 3 });
      expect(getTextAuthors(note.id)).toEqual({ text_by: "", text_via: null });
      await k.update(note.id, { doc: { name: "Plan 2", type: "atom" }, expecting: 4 }, "alice");
      expect(getTextAuthors(note.id)).toEqual({ text_by: null, text_via: null });
      await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v4" }, expecting: 5 }, "alice");
      expect(getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });

      // Changes never expose text_by or text_via.
      const ch = await k.changes(0, 50);
      for (const c of ch.changes) {
        expect("text_by" in (c as unknown as Record<string, unknown>)).toBe(false);
        expect("text_via" in (c as unknown as Record<string, unknown>)).toBe(false);
      }

      // Table constraints: self-link, weight = 0, two `'link'` targets for one `(from_id, anchor_key)`.
      const cdb = new Database(file);
      try {
        expect(() =>
          cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'self', ?1, 1.0)").run(note.id),
        ).toThrow();
        expect(() =>
          cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'z', ?2, 0)").run(note.id, folder.id),
        ).toThrow();
        cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'dup', ?2, 1.0)").run(note.id, folder.id);
        expect(() =>
          cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'dup', ?2, 1.0)").run(note.id, agentNote.id),
        ).toThrow();
        // `'ref'` allows multiple targets with empty anchor_key.
        cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'ref', '', ?2, 1.0)").run(note.id, folder.id);
        cdb.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'ref', '', ?2, 1.0)").run(note.id, agentNote.id);
        cdb.query("delete from atom_edge where from_id = ?1").run(note.id);
      } finally {
        cdb.close(true);
      }

      // 3. Format 18 delete order: link_wake, outgoing edges, and pending rows removed; incoming `'link'` demoted to `atom_link_pending`; incoming `'ref'`/`'trigger'` deleted.
      const wakeTarget = await k.create({ parent_id: folder.id, doc: { name: "Wake", type: "atom", text: "hi" } }, "alice");
      const rw = new Database(file);
      rw.query("insert into link_wake (key, atom_id, by, after_from_id) values ('k1', ?1, 'alice', '')").run(wakeTarget.id);
      rw.query("insert into link_wake (key, atom_id, by, after_from_id) values ('k2', ?1, 'alice', '')").run(note.id);
      rw.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'plan', ?2, 1.0)").run(wakeTarget.id, note.id);
      rw.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'link', 'wake', ?2, 1.0)").run(note.id, wakeTarget.id);
      rw.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'ref', '', ?2, 1.0)").run(note.id, wakeTarget.id);
      rw.query("insert into atom_edge (from_id, kind, anchor_key, to_id, weight) values (?1, 'trigger', '', ?2, 1.0)").run(note.id, wakeTarget.id);
      rw.query("insert into atom_link_pending (from_id, key) values (?1, 'missing')").run(wakeTarget.id);
      rw.close(true);
      await k.remove(wakeTarget.id, "alice");
      const checkWake = new Database(file, { readonly: true });
      try {
        expect((checkWake.query("select count(*) as n from link_wake where atom_id = ?1").get(wakeTarget.id) as { n: number }).n).toBe(0);
        expect((checkWake.query("select count(*) as n from link_wake where atom_id = ?1").get(note.id) as { n: number }).n).toBe(1);
        expect((checkWake.query("select count(*) as n from atom_edge where from_id = ?1 or to_id = ?1").get(wakeTarget.id) as { n: number }).n).toBe(0);
        expect((checkWake.query("select count(*) as n from atom_link_pending where from_id = ?1").get(wakeTarget.id) as { n: number }).n).toBe(0);
        expect(checkWake.query("select from_id, key from atom_link_pending where from_id = ?1").all(note.id)).toEqual([{ from_id: note.id, key: "wake" }]);
      } finally {
        checkWake.close(true);
      }

      // 4. Bin keeps text_by/text_via; empty/expire deletes bin_link in same tx; dead IDs harmless on restore.
      const binNote = await k.create({ parent_id: folder.id, doc: { name: "Binned", type: "atom", text: "keep" } }, { agent: "agent-bin", for: "alice" });
      const binNote2 = await k.create({ parent_id: folder.id, doc: { name: "Binned2", type: "atom", text: "keep2" } }, "alice");
      const binNote3 = await k.create({ parent_id: folder.id, doc: { name: "Binned3", type: "atom", text: "keep3" } }, "alice");
      const now = Date.now();
      const mkMove = (binId: string, atomId: string, name: string, at: number) => ({
        atomId,
        binId,
        ownerId: "alice",
        by: "alice",
        byVia: null,
        byAllowedBy: null,
        fromParent: folder.id,
        name,
        rootId: atomId,
        rootType: "atom",
        at,
        atoms: 1,
        bytes: 64,
        grants: [],
        shareCount: 0,
        asked: "alice",
      });
      const { binId: b1 } = await k.moveToBin(mkMove("bin-1", binNote.id, "Binned", now));
      const { binId: b2 } = await k.moveToBin(mkMove("bin-2", binNote2.id, "Binned2", now - 10 * 86_400_000));
      const { binId: b3 } = await k.moveToBin(mkMove("bin-3", binNote3.id, "Binned3", now));
      expect((await k.binAtoms(b1))[0]?.text_by).toBe("alice");
      expect((await k.binAtoms(b1))[0]?.text_via).toBe("agent-bin");

      const rw2 = new Database(file);
      rw2.query("insert into bin_link (bin_id, from_id, key, to_id) values (?1, ?2, 'plan', 'dead-id')").run(b1, binNote.id);
      rw2.query("insert into bin_link (bin_id, from_id, key, to_id) values (?1, ?2, 'plan', 'dead-id-2')").run(b2, binNote2.id);
      rw2.query("insert into bin_link (bin_id, from_id, key, to_id) values (?1, ?2, 'plan', 'dead-id-3')").run(b3, binNote3.id);
      rw2.close(true);

      // Expired entry purged removes its bin_link while leaving newer entries intact.
      await k.purgeExpiredBinStep(now + 21 * 86_400_000);
      const countBinLinks = (bid: string) => {
        const db = new Database(file, { readonly: true });
        try {
          return (db.query("select count(*) as n from bin_link where bin_id = ?1").get(bid) as { n: number }).n;
        } finally {
          db.close(true);
        }
      };
      expect(countBinLinks(b2)).toBe(0);
      expect(countBinLinks(b1)).toBe(1);

      // Restore b1 succeeds despite dead-id in bin_link and restores text_by/text_via; deletes b1's bin_link.
      const b1Row = (await k.binAtoms(b1))[0]!;
      await k.insertBulkSubtree({
        atoms: [{
          id: b1Row.id,
          parent_id: folder.id,
          path: `${folder.path}/${b1Row.id}`,
          name: b1Row.name,
          type: b1Row.type,
          system: b1Row.system,
          doc: JSON.parse(b1Row.doc),
          docText: b1Row.doc,
          config: b1Row.config === null ? null : JSON.parse(b1Row.config),
          configText: b1Row.config,
          urn: b1Row.urn,
          revision: b1Row.revision,
          created_at: b1Row.created_at,
          updated_at: b1Row.updated_at,
          created_by: b1Row.created_by,
          updated_by: b1Row.updated_by,
          created_via: b1Row.created_via,
          updated_via: b1Row.updated_via,
          text_by: b1Row.text_by,
          text_via: b1Row.text_via,
        }],
        grants: [],
        rootId: b1Row.id,
        by: "alice",
        deleteBinId: b1,
      });
      expect(getTextAuthors(binNote.id)).toEqual({ text_by: "alice", text_via: "agent-bin" });
      expect(countBinLinks(b1)).toBe(0);

      // Empty Bin deletes b3's bin_link.
      await k.emptyBinStep("alice", now);
      expect(countBinLinks(b3)).toBe(0);

      // 5. ST8 exportSnapshot / importSnapshot round-trip of text_by (user, "", null) and text_via.
      const exportedRows: Parameters<Kernel["importSnapshot"]>[0]["rows"] extends AsyncIterable<infer R> | Iterable<infer R> ? R[] : never = [];
      await k.exportSnapshot(
        () => {},
        r => { exportedRows.push(r); },
      );
      const dstFile = newFile();
      const dst = await Kernel.open(dstFile, { unindexed: ["sessions", "vault", "agents", "held"] });
      try {
        await dst.importSnapshot({
          rows: exportedRows,
          seed_revision: null,
          unindexed: ["sessions", "vault", "agents", "held"],
        });
        const ddb = new Database(dstFile, { readonly: true });
        try {
          const readPair = (id: string) =>
            ddb.query("select text_by, text_via from atom where id = ?1").get(id) as { text_by: string | null; text_via: string | null };
          expect(readPair(note.id)).toEqual({ text_by: "alice", text_via: null });
          expect(readPair(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
          expect(readPair(sysNote.id)).toEqual({ text_by: "", text_via: null });
          expect(readPair(folder.id)).toEqual({ text_by: null, text_via: null });
        } finally {
          ddb.close(true);
        }
      } finally {
        await dst.close();
      }
    } finally {
      await k.close();
    }
  });

  test("GR1–GR3 Format 18 upgrade from format-17.sqlite and ST12 refusal for Format-17 Atom", async () => {
    const upFile = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-17.sqlite", import.meta.url)), upFile);
    expect(formatOf(upFile)).toBe(17);
    const upKernel = await Kernel.open(upFile, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upKernel.pragma("user_version")).toBe(FORMAT);
    expect((await upKernel.children(null, { limit: 50 })).atoms.length).toBeGreaterThan(0);
    await upKernel.close();

    const f17Plan: Plan = { format: 17, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 17)) };
    expect(() => openStore(upFile, { plan: f17Plan })).toThrow("store.too_new");
  });

  test("GR1 (ST8): exportSnapshot/importSnapshot link paging (>500), first-valid-wins, 500 cap, validation drops, unindexed drop, and NUL refusal", async () => {
    const srcFile = newFile();
    const k = await Kernel.open(srcFile, { unindexed: ["secretbox"] });
    try {
      const secretFolder = await k.create({ parent_id: null, urn: "secretbox", doc: { name: "SecretBox", type: "atom.folder" } }, "alice");
      const secretNote = await k.create({ parent_id: secretFolder.id, doc: { name: "Hidden", type: "atom", text: "[[t0]]" } }, "alice");

      // Create 502 target atoms t0..t501.
      const targets: { id: string; name: string }[] = [];
      for (let i = 0; i < 502; i++) {
        const name = `t${i}`;
        const t = await k.create({ parent_id: null, doc: { name, type: "atom", text: "" } }, "alice");
        targets.push({ id: t.id, name });
      }
      // Note A links to t0..t501 (502 distinct keys -> capped at 500).
      const textA = targets.map(t => `[[${t.name}]]`).join(" ");
      const noteA = await k.create({ parent_id: null, doc: { name: "NoteA", type: "atom", text: textA } }, "alice");
      // Note B links to t0..t29 (30 links -> total 530 > LINK_EXPORT_BATCH 500).
      const textB = targets.slice(0, 30).map(t => `[[${t.name}]]`).join(" ");
      const noteB = await k.create({ parent_id: null, doc: { name: "NoteB", type: "atom", text: textB } }, "alice");

      await k.transaction(async tx => {
        // Insert 500 links from noteA (t0..t499) + 30 from noteB (t0..t29) + 1 ref + 1 trigger.
        await tx.applyEdgeDiff({
          fromId: noteA.id,
          insertEdges: [
            ...targets.slice(0, 500).map(t => ({ kind: "link" as const, anchor_key: t.name, to_id: t.id })),
            { kind: "ref", anchor_key: "", to_id: targets[0]!.id },
            { kind: "trigger", anchor_key: "", to_id: targets[1]!.id },
          ],
        });
        await tx.applyEdgeDiff({
          fromId: noteB.id,
          insertEdges: targets.slice(0, 30).map(t => ({ kind: "link" as const, anchor_key: t.name, to_id: t.id })),
        });
      });

      const exportedRows: Parameters<Kernel["importSnapshot"]>[0]["rows"] extends AsyncIterable<infer R> | Iterable<infer R> ? R[] : never = [];
      const exportedLinks: { from: string; key: string; to: string }[] = [];
      await k.exportSnapshot(
        () => {},
        r => { exportedRows.push(r); },
        l => { exportedLinks.push(l); },
      );
      // Only 'link' edges are emitted (530 total, paged across 2 batches of 500 + 30).
      expect(exportedLinks.length).toBe(530);

      // Build crafted link stream testing drops, duplicates (invalid-then-valid and valid-then-valid), 500 cap, and unindexed drop.
      const craftedLinks = [
        // Invalid line for (noteA, "t0") first -> skipped so valid next line wins.
        { from: noteA.id, key: "t0", to: "doesnotexist" },
        // Valid lines for noteA t0..t501 (502 distinct -> cap keeps first 500: t0..t499).
        ...targets.map(t => ({ from: noteA.id, key: t.name, to: t.id })),
        // Duplicate valid line for (noteA, "t0") pointing to t1 -> first valid (t0) wins.
        { from: noteA.id, key: "t0", to: targets[1]!.id },
        // Dropped: non-folded key, absent from note text, self-loop, >255 bytes, unindexed source/target.
        { from: noteB.id, key: "T0", to: targets[0]!.id },
        { from: noteB.id, key: "t99", to: targets[99]!.id },
        { from: noteB.id, key: "t0", to: noteB.id },
        { from: noteB.id, key: "x".repeat(256), to: targets[0]!.id },
        { from: secretNote.id, key: "t0", to: targets[0]!.id },
        { from: noteB.id, key: "t0", to: secretNote.id },
        // Valid noteB links t0..t29 (30).
        ...targets.slice(0, 30).map(t => ({ from: noteB.id, key: t.name, to: t.id })),
      ];

      const dstFile = newFile();
      const dst = await Kernel.open(dstFile, { unindexed: ["secretbox"] });
      try {
        const res = await dst.importSnapshot({
          seed_revision: null,
          unindexed: ["secretbox"],
          rows: exportedRows,
          links: craftedLinks,
        });
        expect(res.links).toBe(530);
        const edgesA = await dst.edgesFrom([noteA.id], "link");
        expect(edgesA.length).toBe(500);
        expect(edgesA.find(e => e.anchor_key === "t0")?.to_id).toBe(targets[0]!.id);
        expect(edgesA.some(e => e.anchor_key === "t500")).toBe(false);
        const edgesB = await dst.edgesFrom([noteB.id], "link");
        expect(edgesB.length).toBe(30);
        expect(await dst.edgesFrom([secretNote.id], "link")).toEqual([]);
        expect(await dst.edgesFrom([noteA.id], "ref")).toEqual([]);
        expect(await dst.edgesFrom([noteA.id], "trigger")).toEqual([]);
      } finally {
        await dst.close();
      }

      // 600 oversized keys (100 KiB each) followed by one valid link drop cleanly before batch buffering.
      const bigDst = await Kernel.open(newFile(), { unindexed: ["secretbox"] });
      try {
        const bigKey = "k".repeat(100_000);
        const bigLinks = [
          ...Array.from({ length: 600 }, () => ({ from: noteB.id, key: bigKey, to: targets[0]!.id })),
          { from: noteB.id, key: "t0", to: targets[0]!.id },
        ];
        const bigRes = await bigDst.importSnapshot({
          seed_revision: null,
          unindexed: ["secretbox"],
          rows: exportedRows,
          links: bigLinks,
        });
        expect(bigRes.links).toBe(1);
        expect((await bigDst.edgesFrom([noteB.id], "link")).map(e => [e.anchor_key, e.to_id])).toEqual([["t0", targets[0]!.id]]);
      } finally {
        await bigDst.close();
      }

      // Direct NUL byte in link row throws input.invalid and leaves store empty.
      const nulDst = await Kernel.open(newFile(), { unindexed: ["secretbox"] });
      try {
        await expect(
          nulDst.importSnapshot({
            seed_revision: null,
            unindexed: ["secretbox"],
            rows: exportedRows,
            links: [{ from: noteA.id, key: "t0\u0000x", to: targets[0]!.id }],
          }),
        ).rejects.toThrow("input.invalid");
      } finally {
        await nulDst.close();
      }
    } finally {
      await k.close();
    }
  });

  test("SM6–SM12 Format 19 upgrade from format-18.sqlite and ST12 refusal for Format-18 Atom", async () => {
    const upFile = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-18.sqlite", import.meta.url)), upFile);
    expect(formatOf(upFile)).toBe(18);
    const upKernel = await Kernel.open(upFile, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(upKernel.pragma("user_version")).toBe(FORMAT);
    expect((await upKernel.children(null, { limit: 50 })).atoms.length).toBeGreaterThan(0);
    await upKernel.close();

    const db = new Database(upFile, { readonly: true });
    try {
      const names = (db.query("select name from sqlite_master where type in ('table','index') and name like '%vec%' and name not like 'sqlite_%' order by name").all() as { name: string }[]).map(r => r.name);
      expect(names).toEqual([
        "atom_vec",
        "atom_vec_ix_gen",
        "atom_vec_ix_input",
        "vec_queue",
        "vec_queue_ix_order",
        "vec_state",
        "vec_state_ix_seq",
      ]);
    } finally {
      db.close();
    }

    const f18Plan: Plan = { format: 18, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 18)) };
    expect(() => openStore(upFile, { plan: f18Plan })).toThrow("store.too_new");
  });

  test("GR8–GR10 Format 20 upgrade from format-19.sqlite, backfill, quote/supersedes unique indexes, ST12 refusal, and same-tx tag sync", async () => {
    const upFile = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-19.sqlite", import.meta.url)), upFile);
    expect(formatOf(upFile)).toBe(19);

    // Seed a synthetic tagged markdown note, custom markdown subtype note, and secret-folder note at Format 19.
    const raw = new Database(upFile);
    const notesRow = raw.query("select id, path from atom where parent_id is null and name = 'notes'").get() as { id: string; path: string };
    const sessionsRow = raw.query("select id, path from atom where urn = 'sessions'").get() as { id: string; path: string };
    const typesRow = raw.query("select id, path from atom where urn = 'types'").get() as { id: string; path: string };
    const nowIso = new Date().toISOString();
    const insertRaw = raw.prepare(
      `insert into atom (id, parent_id, path, name, type, system, doc, config, urn, revision, created_at, updated_at, sort_key)
       values (?1, ?2, ?3, ?4, ?5, 0, ?6, null, null, 1, ?7, ?7, ?4)`,
    );
    insertRaw.run(
      "tTypeMd00001",
      typesRow.id,
      `${typesRow.path}/tTypeMd00001`,
      "custom.md",
      "atom.type",
      JSON.stringify({ name: "custom.md", type: "atom.type", extends: "atom.file.markdown" }),
      nowIso,
    );
    insertRaw.run(
      "tNote0000001",
      notesRow.id,
      `${notesRow.path}/tNote0000001`,
      "tagged.md",
      "atom.file.markdown",
      JSON.stringify({
        name: "tagged.md",
        type: "atom.file.markdown",
        text: "---\ntags: ['#Heating', 'home/boiler', 'heating']\n---\nbody",
        fields: { tags: ["#Heating", "home/boiler", "heating"] },
      }),
      nowIso,
    );
    insertRaw.run(
      "tNote0000002",
      notesRow.id,
      `${notesRow.path}/tNote0000002`,
      "sub.md",
      "custom.md",
      JSON.stringify({ name: "sub.md", type: "custom.md", text: "hi", fields: { tags: ["İstanbul"] } }),
      nowIso,
    );
    insertRaw.run(
      "tSecret00001",
      sessionsRow.id,
      `${sessionsRow.path}/tSecret00001`,
      "secret.md",
      "atom.file.markdown",
      JSON.stringify({ name: "secret.md", type: "atom.file.markdown", text: "s", fields: { tags: ["never-index"] } }),
      nowIso,
    );
    // Large non-markdown atom containing `"tags"` — backfill must never select its doc or tag it.
    insertRaw.run(
      "tBigPlain001",
      notesRow.id,
      `${notesRow.path}/tBigPlain001`,
      "big.json",
      "atom.file.json",
      JSON.stringify({ name: "big.json", type: "atom.file.json", text: "x".repeat(200_000), fields: { tags: ["skip-me"] } }),
      nowIso,
    );
    raw.close(true);

    const k = await Kernel.open(upFile, { unindexed: ["sessions", "vault", "agents", "held"] });
    expect(k.pragma("user_version")).toBe(20);

    // Backfill populated indexed markdown + custom subtype, and skipped secret folder + large non-markdown atom.
    expect(await k.tagsOfAtom("tNote0000001")).toEqual([
      { tag_key: "heating", display: "Heating", source: "frontmatter" },
      { tag_key: "home/boiler", display: "home/boiler", source: "frontmatter" },
    ]);
    expect(await k.tagsOfAtom("tNote0000002")).toEqual([
      { tag_key: "istanbul", display: "İstanbul", source: "frontmatter" },
    ]);
    expect(await k.tagsOfAtom("tSecret00001")).toEqual([]);
    expect(await k.tagsOfAtom("tBigPlain001")).toEqual([]);

    // Same-tx sync: create, update (body-only keeps tags, tag change updates, retype out clears), delete, and secret folder exclusion.
    const created = await k.create({
      parent_id: notesRow.id,
      doc: { name: "new.md", type: "atom.file.markdown", text: "x", fields: { tags: ["#Alpha", "Beta"] } },
    });
    expect(await k.tagsOfAtom(created.id)).toEqual([
      { tag_key: "alpha", display: "Alpha", source: "frontmatter" },
      { tag_key: "beta", display: "Beta", source: "frontmatter" },
    ]);

    const bodyOnly = await k.update(created.id, {
      doc: { ...created.doc, text: "updated body" },
    });
    expect(await k.tagsOfAtom(bodyOnly.id)).toEqual([
      { tag_key: "alpha", display: "Alpha", source: "frontmatter" },
      { tag_key: "beta", display: "Beta", source: "frontmatter" },
    ]);

    const tagChanged = await k.update(created.id, {
      doc: { ...bodyOnly.doc, fields: { tags: ["Gamma"] } },
    });
    expect(await k.tagsOfAtom(tagChanged.id)).toEqual([
      { tag_key: "gamma", display: "Gamma", source: "frontmatter" },
    ]);

    const retyped = await k.update(created.id, {
      doc: { name: "new.md", type: "atom.file.text", text: "plain", fields: { tags: ["Gamma"] } },
    });
    expect(await k.tagsOfAtom(retyped.id)).toEqual([]);

    const delNote = await k.create({
      parent_id: notesRow.id,
      doc: { name: "del.md", type: "atom.file.markdown", text: "d", fields: { tags: ["gone"] } },
    });
    expect(await k.tagsOfAtom(delNote.id)).toHaveLength(1);
    await k.remove(delNote.id);
    expect(await k.tagsOfAtom(delNote.id)).toEqual([]);

    // Same-tx Bin move & restore (`insertBulkSubtree`).
    const binSrc = await k.create({
      parent_id: notesRow.id,
      doc: { name: "binned.md", type: "atom.file.markdown", text: "b", fields: { tags: ["keep-on-restore"] } },
    });
    expect(await k.tagsOfAtom(binSrc.id)).toHaveLength(1);
    await k.moveToBin({
      binId: "binTag000001",
      ownerId: null,
      by: null,
      byVia: null,
      byAllowedBy: null,
      fromParent: binSrc.parent_id,
      name: binSrc.name,
      rootId: binSrc.id,
      rootType: binSrc.type,
      atomId: binSrc.id,
      at: Date.now(),
      atoms: 1,
      bytes: Buffer.byteLength(JSON.stringify(binSrc.doc), "utf8"),
      grants: [],
      shareCount: 0,
    });
    expect(await k.tagsOfAtom(binSrc.id)).toEqual([]);
    await k.insertBulkSubtree({
      rootId: binSrc.id,
      atoms: [{
        id: binSrc.id,
        parent_id: binSrc.parent_id,
        path: binSrc.path.join("/"),
        name: binSrc.name,
        type: binSrc.type,
        system: false,
        doc: binSrc.doc,
        docText: JSON.stringify(binSrc.doc),
        config: null,
        configText: null,
        urn: null,
        revision: binSrc.revision,
        created_at: binSrc.created_at,
        updated_at: binSrc.updated_at,
        created_by: null,
        updated_by: null,
        created_via: null,
        updated_via: null,
        text_by: null,
        text_via: null,
      }],
      grants: [],
      deleteBinId: "binTag000001",
    });
    expect(await k.tagsOfAtom(binSrc.id)).toEqual([
      { tag_key: "keep-on-restore", display: "keep-on-restore", source: "frontmatter" },
    ]);

    await k.close();

    // Verify indexes + unique enforcement on 'quote' and 'supersedes' + ST12 refusal for Format-19 Atom.
    const checkDb = new Database(upFile);
    try {
      const idxNames = (
        checkDb
          .query(
            "select name from sqlite_master where type in ('table','index') and (name like 'atom_tag%' or name in ('atom_edge_ix_quote_one','atom_edge_ix_supersedes_one')) order by name",
          )
          .all() as { name: string }[]
      ).map(r => r.name);
      expect(idxNames).toEqual([
        "atom_edge_ix_quote_one",
        "atom_edge_ix_supersedes_one",
        "atom_tag",
        "atom_tag_ix_key",
      ]);

      checkDb.run("insert into atom_edge (from_id, kind, anchor_key, to_id) values ('tNote0000001', 'quote', 'q1', 'tNote0000002')");
      expect(() =>
        checkDb.run("insert into atom_edge (from_id, kind, anchor_key, to_id) values ('tNote0000001', 'quote', 'q1', 'tSecret00001')"),
      ).toThrow();
      checkDb.run("insert into atom_edge (from_id, kind, anchor_key, to_id) values ('tNote0000001', 'supersedes', 's1', 'tNote0000002')");
      expect(() =>
        checkDb.run("insert into atom_edge (from_id, kind, anchor_key, to_id) values ('tNote0000001', 'supersedes', 's1', 'tSecret00001')"),
      ).toThrow();
      const bfPlan = checkDb
        .query<{ detail: string }, []>(
          `explain query plan select id, path, updated_at, length(cast(doc as blob)) as doc_bytes from atom where type = 'atom.file.markdown' and (updated_at, id) > ('', '') and instr(doc, '"tags"') > 0 order by updated_at asc, id asc limit 200`,
        )
        .all()
        .map(r => r.detail)
        .join(" ");
      expect(bfPlan).toContain("atom_ix_type_at");
    } finally {
      checkDb.close(true);
    }

    const f19Plan: Plan = { format: 19, steps: Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 19)) };
    expect(() => openStore(upFile, { plan: f19Plan })).toThrow("store.too_new");
  });
});

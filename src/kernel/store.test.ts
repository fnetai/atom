// The rules of the store. .justai/expert/contract/the-store-and-its-upgrades.md

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AtomError, type ErrorCode } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel, Kernel, STATEMENTS } from "./kernel";
import { FORMAT, PLAN, STEPS, type Plan } from "./store";

const folder = mkdtempSync(join(tmpdir(), "atom-store-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let count = 0;
const newFile = () => join(folder, `store-${++count}.sqlite`);
const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));
const contend = Bun.fileURLToPath(new URL("./testing/contend.ts", import.meta.url));

/** A store with one atom in it, closed. */
function storeWithAnAtom(): { file: string; id: string } {
  const file = newFile();
  const kernel = Kernel.open(file);
  const { id } = kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } });
  kernel.close();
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

function codeOf(work: () => unknown): ErrorCode | "nothing" {
  try {
    work();
  } catch (error) {
    if (error instanceof AtomError) return error.code;
    throw error;
  }
  return "nothing";
}

/** Another Atom on the same store, as a process of its own. Answers what it printed. */
async function another<T>(file: string, ...args: string[]): Promise<T> {
  const process = Bun.spawn([Bun.argv[0]!, contend, file, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`contend ${args.join(" ")} ended with ${code}: ${err}`);
  return JSON.parse(out) as T;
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
  test("an atom is there after the store is closed and opened again", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file);
    expect(kernel.get(id)?.name).toBe("kept");
    expect(kernel.copy).toBeNull();
    kernel.close();
  });

  test("several operations in one transaction hold together or not at all, and so does one inside another", () => {
    const kernel = Kernel.open();
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    expect(() =>
      kernel.transaction(() => {
        kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
        kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      }),
    ).toThrow("atom.name_taken");
    expect(kernel.children(root.id).atoms).toEqual([]);

    // the one inside fails after its first half; the one outside goes on: nothing of the inner one stays
    kernel.transaction(() => {
      kernel.create({ parent_id: root.id, doc: { name: "outer-a", type: "atom" } });
      expect(
        codeOf(() =>
          kernel.transaction(() => {
            kernel.create({ parent_id: root.id, doc: { name: "inner-a", type: "atom" } });
            kernel.create({ parent_id: root.id, doc: { name: "outer-a", type: "atom" } });
          }),
        ),
      ).toBe("atom.name_taken");
      kernel.create({ parent_id: root.id, doc: { name: "outer-b", type: "atom" } });
    });
    expect(kernel.children(root.id).atoms.map(atom => atom.name)).toEqual(["outer-a", "outer-b"]);
    kernel.close();
  });

  test("no statement of the kernel reads the whole table", () => {
    const { file } = storeWithAnAtom();
    const db = new Database(file);
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      if (sql.startsWith("PRAGMA")) continue;
      const plan = (db.query(`explain query plan ${sql}`).all() as { detail: string }[]).map(step => step.detail);
      const reads = plan.filter(step => step.startsWith("SCAN") && !step.includes("json_each"));
      expect({ statement: name, reads }).toEqual({ statement: name, reads: [] });
    }
    db.close(true);
  });

  test("a mark given by one Atom is read by another on the same store, and by none on another store", () => {
    const file = newFile();
    const one = Kernel.open(file);
    const two = Kernel.open(file);
    const elsewhere = Kernel.open();
    for (const kernel of [one, elsewhere]) {
      for (const name of ["a", "b", "c"]) kernel.create({ parent_id: null, doc: { name, type: "atom" } });
    }

    const mark = one.children(null, { limit: 1 }).next!;
    expect(two.children(null, { limit: 1, after: mark }).atoms.map(atom => atom.name)).toEqual(["b"]);
    expect(codeOf(() => elsewhere.children(null, { limit: 1, after: mark }))).toBe("page.invalid");
    for (const kernel of [one, two, elsewhere]) kernel.close();
  });

  test("ST1 two Atoms on one store keep the rules between them", () => {
    const file = newFile();
    const one = Kernel.open(file);
    const two = Kernel.open(file);
    const root = one.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });

    one.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn: "the-one" });
    expect(() => two.create({ parent_id: root.id, doc: { name: "a", type: "atom" } })).toThrow("atom.name_taken");
    expect(() => two.create({ parent_id: root.id, doc: { name: "b", type: "atom" }, urn: "the-one" })).toThrow("atom.urn_taken");
    two.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
    expect(one.children(root.id).atoms.map(atom => atom.name)).toEqual(["a", "b"]);

    one.close();
    two.close();
  });

  test("ST1 a question about a permission is answered from one state of the store, while another Atom writes", async () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    await loadSnapshot(asModel(kernel), await readSnapshot(seedFile));
    const at = (urn: string) => kernel.byUrn(urn)!.id;

    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const leaf = kernel.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
    const user = kernel.create({ parent_id: at("users"), doc: { name: "user@example.com", type: "atom.user" } });
    const roleA = kernel.create({ parent_id: at("roles"), doc: { name: "role-a", type: "atom.role" } });
    const roleB = kernel.create({ parent_id: at("roles"), doc: { name: "role-b", type: "atom.role" } });
    // The grant names role A; the permission is held by role B. The other Atom moves both
    // at once, again and again: in no state of the store does the user's role hold it.
    const held = kernel.create({ parent_id: roleB.id, doc: { name: at("permission/atom.list"), type: "atom.role.permission" } });
    const list = kernel.create({ parent_id: at("rbac"), doc: { name: root.id, type: "atom.rbac" } });
    const grant = kernel.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: roleA.id } });
    kernel.close();

    const [writer, reader] = await Promise.all([
      another<{ swaps: number }>(file, "swap", grant.id, roleA.id, roleB.id, held.id, "600"),
      another<{ asked: number; yes: number; listed: number }>(file, "ask", user.id, "atom.list", leaf.id, root.id, "600"),
    ]);
    expect(writer.swaps).toBeGreaterThan(20);
    expect(reader.asked).toBeGreaterThan(100);
    expect({ yes: reader.yes, listed: reader.listed }).toEqual({ yes: 0, listed: 0 });
  }, 20_000);

  test("ST1 what is below an atom is read from one state of the store, while another Atom moves atoms in and out", async () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    const top = kernel.create({ parent_id: null, doc: { name: "top", type: "atom.folder" } });
    const outside = kernel.create({ parent_id: null, doc: { name: "outside", type: "atom.folder" } });
    // Two atoms that are moved together, in one transaction: in every state of the store
    // either both are below the top or neither is.
    const a = kernel.create({ parent_id: outside.id, doc: { name: "a", type: "atom" } });
    const b = kernel.create({ parent_id: outside.id, doc: { name: "b", type: "atom" } });
    for (let i = 0; i < 300; i++) kernel.create({ parent_id: top.id, doc: { name: `filler-${i}`, type: "atom" } });
    kernel.close();

    const [writer, reader] = await Promise.all([
      another<{ swaps: number }>(file, "pair", a.id, b.id, top.id, outside.id, "600"),
      another<{ read: number; torn: number }>(file, "census", top.id, a.id, b.id, "600"),
    ]);
    expect(writer.swaps).toBeGreaterThan(20);
    expect(reader.read).toBeGreaterThan(50);
    expect(reader.torn).toBe(0);
  }, 20_000);

  test("ST2 the atoms are in one table with the fields of the record, and what repeats the doc says what the doc says", () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder", system: true } });
    const a = kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom", colour: "red", size: 3 } });
    const b = kernel.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
    kernel.update(a.id, { doc: { name: "renamed", type: "atom.note", colour: "blue" } });
    kernel.move(a.id, b.id);
    kernel.close();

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

    expect(tables).toEqual(["atom", "store"]);
    expect(columns).toEqual(
      ["config", "created_at", "created_by", "doc", "id", "name", "parent_id", "path", "revision", "system", "type", "updated_at", "updated_by", "urn"].sort(),
    );
    expect(unlike.n).toBe(0);
    expect(astray(file)).toBe(0);
  });

  test("ST3 what is derived is made again when it is missing; what an earlier Atom made and this one has no use for is dropped; what it does not know is left", () => {
    const { file, id } = storeWithAnAtom();
    const db = new Database(file);
    db.run("drop index atom_ix_sibling");
    db.run("create index atom_ix_urn on atom (urn)"); // what format 1 made
    db.run("create index atom_ix_of_a_newer_atom on atom (type)"); // what a later Atom may make
    db.close(true);

    const kernel = Kernel.open(file);
    expect(() => kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } })).toThrow("atom.name_taken");
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();
    expect(indexesOf(file)).toEqual(["atom_ix_kind", "atom_ix_of_a_newer_atom", "atom_ix_path", "atom_ix_sibling", "atom_ix_urn_one"]);
  });

  test("ST4 a store that is newer than this Atom is refused by name and left as it is", () => {
    // In the journal mode this Atom would not set, closed: the file is the same to the byte afterwards.
    const closed = newFile();
    let db = new Database(closed);
    db.run("create table atom (id text primary key)");
    db.run(`PRAGMA user_version = ${FORMAT + 5}`);
    db.close(true);
    const before = readFileSync(closed);
    expect(codeOf(() => Kernel.open(closed))).toBe("store.too_new");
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
    expect(codeOf(() => Kernel.open(open))).toBe("store.too_new");
    expect(readFileSync(open).equals(main)).toBe(true);
    expect(readFileSync(`${open}-wal`).equals(wal)).toBe(true);
    expect((db.query("select id from atom").all() as { id: string }[]).map(row => row.id)).toEqual(["written-last"]);
    db.close(true);
  });

  test("ST5 a newer Atom brings an older store to its format when it opens it, and keeps what was in it", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file, { plan: next });
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();
    expect(formatOf(file)).toBe(next.format);
    expect(columnsOf(file)).toContain("note");
  });

  test("ST5 an upgrade that fails half way leaves the store as it was, and can be tried again", () => {
    const { file, id } = storeWithAnAtom();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
      expect(formatOf(file)).toBe(PLAN.format);
      // the step that held is undone with the one that did not
      expect(columnsOf(file)).not.toContain("note");
    }

    const kernel = Kernel.open(file, { plan: next });
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();
    expect(formatOf(file)).toBe(next.format);
  });

  test("ST5 several Atoms that open an older store at the same moment upgrade it once", async () => {
    for (let round = 0; round < 3; round++) {
      const { file, id } = storeWithAnAtom();
      const opened = await Promise.all([1, 2, 3, 4].map(() => another<{ opened: boolean; copy: string | null }>(file, "upgrade")));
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
    }
  }, 30_000);

  test("ST5 a newer Atom upgrades a store that an older one is writing to without pause", async () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    kernel.close();

    const writer = another<{ made: number; stopped: string | null }>(file, "fill", root.id, "3000");
    await Bun.sleep(400);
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

  test("several Atoms that open a store that is not there yet all open it", async () => {
    for (let round = 0; round < 3; round++) {
      const file = newFile();
      const opened = await Promise.all([1, 2, 3, 4].map(() => another<{ opened: boolean }>(file, "open")));
      expect(opened.every(one => one.opened)).toBe(true);
      expect(formatOf(file)).toBe(PLAN.format);
    }
  }, 30_000);

  test("ST6 before an upgrade there is a copy of the store as it was, and a newer copy replaces an older one", () => {
    const { file, id } = storeWithAnAtom();
    const copy = `${file}.format-${PLAN.format}.copy`;

    // a first attempt fails; its copy is of the store with one atom
    expect(codeOf(() => Kernel.open(file, { plan: broken }))).toBe("store.failed");
    const early = Kernel.open(copy);
    expect(early.children(null).atoms.map(atom => atom.name)).toEqual(["kept"]);
    early.close();

    // the store goes on being used, by the Atom of its format
    const still = Kernel.open(file);
    still.create({ parent_id: null, doc: { name: "written-between", type: "atom" } });
    still.close();
    // and an Atom that died while it wrote a copy has left a part of one behind
    const left = `${copy}.0192-left-by-one-that-died.part`;
    writeFileSync(left, "half a copy");
    writeFileSync(`${left}-journal`, "and its journal");

    // the upgrade that holds copies the store as it is now
    const kernel = Kernel.open(file, { plan: next });
    expect(kernel.copy).toBe(copy);
    kernel.close();
    expect(formatOf(copy)).toBe(PLAN.format);
    const late = Kernel.open(copy);
    expect(late.children(null).atoms.map(atom => atom.name)).toEqual(["kept", "written-between"]);
    expect(late.get(id)?.name).toBe("kept");
    late.close();
    // nothing of an attempt is left beside the store
    expect(readdirSync(folder).filter(name => name.startsWith(basename(file)) && name.includes(".part"))).toEqual([]);
  });

  test("ST7 a store of format 1, written by the Atom of that time, opens and is what it was", () => {
    const file = newFile();
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-1.sqlite", import.meta.url)), file);
    expect(formatOf(file)).toBe(1);

    const kernel = Kernel.open(file);
    expect(kernel.pragma("user_version")).toBe(FORMAT);
    expect(kernel.copy).toBe(`${file}.format-1.copy`);
    expect(formatOf(kernel.copy!)).toBe(1);

    // what was in it
    const notes = kernel.child(null, "notes")!;
    expect(kernel.children(notes.id).atoms.map(atom => atom.name)).toEqual(["first", "inner", "second"]);
    const first = kernel.child(notes.id, "first")!;
    expect(first.doc).toEqual({ name: "first", type: "atom", text: "changed once" });
    expect(kernel.child(kernel.child(notes.id, "inner")!.id, "leaf")!.config).toEqual({ k: 1 });
    let atoms = 0;
    for (const top of kernel.children(null).atoms) {
      for (let after: string | undefined; ; ) {
        const page = kernel.subtree(top.id, { after, limit: 1000 });
        atoms += page.atoms.length;
        // R12: what was there has been written once, as far as anyone can say
        expect(page.atoms.every(atom => atom.revision === 1)).toBe(true);
        if (page.next === null) break;
        after = page.next;
      }
    }
    expect(atoms).toBe(121);

    // R11: format 1 let two atoms carry one urn; the one that was found by it keeps it
    expect(kernel.byUrn("note/first")?.id).toBe(first.id);
    expect(kernel.child(notes.id, "second")!.urn).toBeNull();

    // the seed in it still says who may do what, and the store can be written to
    const root = kernel.byUrn("user/root")!;
    expect(kernel.can(root.id, "atom.get", kernel.byUrn("types")!.id)).toBe(true);
    expect(kernel.can(kernel.byUrn("user/guest")!.id, "atom.get", kernel.byUrn("types")!.id)).toBe(false);
    expect(kernel.update(first.id, { doc: { ...first.doc, text: "changed twice" }, expecting: 1 }).revision).toBe(2);
    kernel.close();
    // what format 1 made and this Atom has no use for is gone
    expect(indexesOf(file)).toEqual(["atom_ix_kind", "atom_ix_path", "atom_ix_sibling", "atom_ix_urn_one"]);
  });

  test("ST7 the steps of a format that is on main are what they were", () => {
    // The fingerprint of the steps of each format, taken when the format went to main.
    // A step is never edited: a change to what is stored is a new format, with a new line here
    // and a store of the format before in ./fixtures.
    const onMain: Record<number, string> = {
      1: "4dc7017af0c80be3c918fe10fb349b7b6185ee91b7387bc9d89059529ccb2d0d",
      2: "101f2b8e9619bae26de6faff2897c556f6f225312cf512453f4f6e4388e74aaa",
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
    const kernel = Kernel.open(file);
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    kernel.close();

    // One begins at the first name and the other at the last, at one moment.
    const total = 4000;
    const at = String(Date.now() + 1500);
    type Made = { made: number[]; began: number; ended: number };
    const [one, two] = await Promise.all([
      another<Made>(file, "names", root.id, String(total), at, "up"),
      another<Made>(file, "names", root.id, String(total), at, "down"),
    ]);
    const all = [...one.made, ...two.made].sort((a, b) => a - b);
    expect(all).toEqual(Array.from({ length: total }, (_, i) => i));
    // they were at it at the same time
    expect(Math.min(one.ended, two.ended)).toBeGreaterThan(Math.max(one.began, two.began));

    const db = new Database(file);
    expect((db.query("select count(*) as n from atom where parent_id = ?").get(root.id) as { n: number }).n).toBe(total);
    db.close(true);
  }, 20_000);

  test("ST9 two Atoms that move one subtree while a third makes atoms in it: the tree stays whole", async () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const [a, b, c, d] = ["a", "b", "c", "d"].map(name => kernel.create({ parent_id: root.id, doc: { name, type: "atom.folder" } }));
    const box = kernel.create({ parent_id: a!.id, doc: { name: "box", type: "atom.folder" } });
    kernel.close();

    const [first, second, maker] = await Promise.all([
      another<{ moves: number }>(file, "shuttle", box.id, a!.id, b!.id, "600"),
      another<{ moves: number }>(file, "shuttle", box.id, c!.id, d!.id, "600"),
      another<{ made: number }>(file, "fill", box.id, "600"),
    ]);
    expect(first.moves + second.moves).toBeGreaterThan(20);
    expect(maker.made).toBeGreaterThan(20);

    expect(astray(file)).toBe(0);
    const db = new Database(file);
    const below = db.query("select count(*) as n from atom where path like ?").get(`%/${box.id}/%`) as { n: number };
    db.close(true);
    expect(below.n).toBe(maker.made);
  }, 20_000);

  test("ST10 what an operation has answered is on the disk, unless the store is opened to be faster", () => {
    const settings = (durability?: "full" | "normal") => {
      const kernel = Kernel.open(newFile(), { durability });
      const values = [kernel.pragma("synchronous"), kernel.pragma("fullfsync")];
      kernel.close();
      return values;
    };
    expect(settings()).toEqual([2, 1]); // FULL, and the system asked not to keep writes back
    expect(settings("full")).toEqual([2, 1]);
    expect(settings("normal")).toEqual([1, 0]); // NORMAL
  });

  test("ST11 an Atom that writes waits for another that is writing, and fails with store.busy when the wait is not enough; one that reads does not wait", async () => {
    const file = newFile();
    const setup = Kernel.open(file);
    await loadSnapshot(asModel(setup), await readSnapshot(seedFile));
    const root = setup.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const user = setup.byUrn("user/root")!;
    setup.close();

    const flag = `${file}.held`;
    const holder = another<{ held: number }>(file, "hold", "700", flag);
    while (!existsSync(flag)) await Bun.sleep(5);

    const impatient = Kernel.open(file, { wait: 0 });
    expect(codeOf(() => impatient.create({ parent_id: null, doc: { name: "impatient", type: "atom" } }))).toBe("store.busy");
    // every way of reading answers at once, with the store held by the other
    const started = Date.now();
    expect(impatient.get(root.id)?.name).toBe("root");
    expect(impatient.children(root.id).atoms).toEqual([]);
    expect(impatient.subtree(root.id).atoms).toHaveLength(1);
    expect(impatient.can(user.id, "atom.get", root.id)).toBe(false);
    expect(impatient.childrenAs(user.id, "atom.list", root.id).atoms).toEqual([]);
    expect(Date.now() - started).toBeLessThan(200);
    impatient.close();

    const patient = Kernel.open(file);
    expect(patient.pragma("busy_timeout")).toBe(5000);
    const began = Date.now();
    expect(patient.create({ parent_id: null, doc: { name: "patient", type: "atom" } }).name).toBe("patient");
    expect(Date.now() - began).toBeGreaterThan(200);
    patient.close();
    await holder;
  }, 20_000);

  test("ST11 a wait is milliseconds, and Infinity is as long as it takes", () => {
    const waitOf = (wait: number) => {
      const kernel = Kernel.open(newFile(), { wait });
      const value = kernel.pragma("busy_timeout");
      kernel.close();
      return value;
    };
    expect(waitOf(250)).toBe(250);
    expect(waitOf(Infinity)).toBe(2 ** 31 - 1);
    expect(codeOf(() => Kernel.open(newFile(), { wait: NaN }))).toBe("input.invalid");
    expect(codeOf(() => Kernel.open(newFile(), { wait: -1 }))).toBe("input.invalid");
  });

  test("ST12 an Atom that is open stops, whatever it is asked, when another has brought the store to a newer format", async () => {
    const file = newFile();
    const open = Kernel.open(file);
    await loadSnapshot(asModel(open), await readSnapshot(seedFile));
    const atom = open.create({ parent_id: null, doc: { name: "kept", type: "atom" }, urn: "kept" });
    const user = open.byUrn("user/root")!.id;
    Kernel.open(file, { plan: next }).close();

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
    ]) {
      expect(codeOf(work)).toBe("store.too_new");
    }
    open.close();
    expect(codeOf(() => Kernel.open(file))).toBe("store.too_new");
  });

  test("ST13 an Atom that was closed answers store.closed to everything, and cannot be closed in the middle of a transaction", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file);
    expect(codeOf(() => kernel.transaction(() => kernel.close()))).toBe("input.invalid");
    expect(kernel.get(id)?.name).toBe("kept");

    kernel.close();
    kernel.close();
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
      () => kernel.pragma("synchronous"),
    ]) {
      expect(codeOf(work)).toBe("store.closed");
    }
    // and it has let go of the file: nothing of the write-ahead log is needed to read the store
    expect(formatOf(file)).toBe(FORMAT);
  });
});

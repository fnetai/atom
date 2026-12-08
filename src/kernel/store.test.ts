// The rules of the store. .justai/expert/contract/the-store-and-its-upgrades.md

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type ErrorCode } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel, Kernel, STATEMENTS } from "./kernel";
import { FORMAT, PLAN, type Plan } from "./store";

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
  // Not read-only: a store that was closed in write-ahead mode cannot be opened that way.
  const db = new Database(file);
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  db.close(true);
  return user_version;
}

function columnsOf(file: string): string[] {
  const db = new Database(file, { readonly: true });
  const names = (db.query("select name from pragma_table_info('atom')").all() as { name: string }[]).map(row => row.name);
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

  test("several operations in one transaction hold together or not at all", () => {
    const kernel = Kernel.open();
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    expect(() =>
      kernel.transaction(() => {
        kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
        kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      }),
    ).toThrow("atom.name_taken");
    expect(kernel.children(root.id).atoms).toEqual([]);
    kernel.close();
  });

  test("a kernel that was closed answers store.closed, and nothing else", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file);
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
  });

  test("no statement of the kernel reads the whole table", () => {
    const { file } = storeWithAnAtom();
    const db = new Database(file, { readonly: true });
    for (const [name, sql] of Object.entries(STATEMENTS)) {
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

  test("ST3 what is derived is made again when it is missing, and dropped when it is no longer known", () => {
    const { file, id } = storeWithAnAtom();
    const db = new Database(file);
    db.run("drop index atom_ix_sibling");
    db.run("create index atom_ix_of_an_older_atom on atom (type)");
    db.close(true);

    const kernel = Kernel.open(file);
    expect(() => kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } })).toThrow("atom.name_taken");
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();

    const after = new Database(file, { readonly: true });
    const names = (after.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%' order by name").all() as { name: string }[]).map(
      row => row.name,
    );
    after.close(true);
    expect(names).toEqual(["atom_ix_member", "atom_ix_path", "atom_ix_sibling", "atom_ix_urn_one"]);
  });

  test("ST4 a store that is newer than this Atom is refused by name and left as it is, to the byte", () => {
    // A store as a newer Atom might have left it: not in the journal mode this one would set.
    const file = newFile();
    const db = new Database(file);
    db.run("create table atom (id text primary key)");
    db.run(`PRAGMA user_version = ${FORMAT + 5}`);
    db.close(true);
    const before = readFileSync(file);

    expect(codeOf(() => Kernel.open(file))).toBe("store.too_new");
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(`${file}-wal`)).toBe(false);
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
      const opened = await Promise.all([1, 2, 3, 4].map(() => another<{ opened: boolean }>(file, "upgrade")));
      expect(opened.every(one => one.opened)).toBe(true);

      const db = new Database(file);
      const { revision } = db.query("select revision from atom where id = ?").get(id) as { revision: number };
      db.close(true);
      // the step of the plan adds 100: once
      expect(revision).toBe(101);
      expect(formatOf(file)).toBe(PLAN.format + 1);
      expect(formatOf(`${file}.format-${PLAN.format}.copy`)).toBe(PLAN.format);
    }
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
    expect(readdirSync(folder).filter(name => name.endsWith(".part"))).toEqual([]);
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

    const db = new Database(file, { readonly: true });
    expect((db.query("select count(*) as n from atom where parent_id = ?").get(root.id) as { n: number }).n).toBe(total);
    db.close(true);
  }, 20_000);

  test("ST9 an Atom that moves a subtree while another makes atoms in it: the tree stays whole", async () => {
    const file = newFile();
    const kernel = Kernel.open(file);
    const root = kernel.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
    const a = kernel.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
    const b = kernel.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
    const box = kernel.create({ parent_id: a.id, doc: { name: "box", type: "atom.folder" } });
    kernel.close();

    const [mover, maker] = await Promise.all([
      another<{ moves: number }>(file, "shuttle", box.id, a.id, b.id, "600"),
      another<{ made: number }>(file, "fill", box.id, "600"),
    ]);
    expect(mover.moves).toBeGreaterThan(20);
    expect(maker.made).toBeGreaterThan(20);

    // every atom lies under its parent: its path is the path of its parent and its own id
    const db = new Database(file, { readonly: true });
    const astray = db
      .query(
        `select count(*) as n from atom child left join atom parent on parent.id = child.parent_id
         where child.path <> case when child.parent_id is null then child.id else parent.path || '/' || child.id end
            or (child.parent_id is not null and parent.id is null)`,
      )
      .get() as { n: number };
    const below = db.query("select count(*) as n from atom where path like ?").get(`%/${box.id}/%`) as { n: number };
    db.close(true);
    expect(astray.n).toBe(0);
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

  test("ST11 an Atom waits for another that is writing, and fails with store.busy when the wait is not enough", async () => {
    const file = newFile();
    Kernel.open(file).close();
    const flag = `${file}.held`;
    const holder = another<{ held: number }>(file, "hold", "700", flag);
    while (!existsSync(flag)) await Bun.sleep(5);

    const impatient = Kernel.open(file, { wait: 0 });
    expect(codeOf(() => impatient.create({ parent_id: null, doc: { name: "impatient", type: "atom" } }))).toBe("store.busy");
    // a read does not wait for a writer
    expect(impatient.children(null).atoms).toEqual([]);
    impatient.close();

    const patient = Kernel.open(file);
    expect(patient.pragma("busy_timeout")).toBe(5000);
    const started = Date.now();
    expect(patient.create({ parent_id: null, doc: { name: "patient", type: "atom" } }).name).toBe("patient");
    expect(Date.now() - started).toBeGreaterThan(200);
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

  test("ST12 an Atom that is open stops when another has brought the store to a newer format", () => {
    const { file, id } = storeWithAnAtom();
    const open = Kernel.open(file);
    Kernel.open(file, { plan: next }).close();

    expect(codeOf(() => open.create({ parent_id: null, doc: { name: "late", type: "atom" } }))).toBe("store.too_new");
    expect(codeOf(() => open.update(id, { config: null }))).toBe("store.too_new");
    expect(codeOf(() => open.subtree(id))).toBe("store.too_new");
    open.close();
    expect(codeOf(() => Kernel.open(file))).toBe("store.too_new");
  });
});

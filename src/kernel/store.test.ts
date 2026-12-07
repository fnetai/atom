// The rules of the store that can be asked today. .justai/expert/contract/the-store-and-its-upgrades.md

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel, STATEMENTS } from "./kernel";
import { PLAN, type Plan } from "./store";

const folder = mkdtempSync(join(tmpdir(), "atom-store-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let count = 0;
const newFile = () => join(folder, `store-${++count}.sqlite`);

/** A store with one atom in it, closed. */
function storeWithAnAtom(): { file: string; id: string } {
  const file = newFile();
  const kernel = Kernel.open(file);
  const { id } = kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } });
  kernel.close();
  return { file, id };
}

function formatOf(file: string): number {
  const db = new Database(file, { readonly: true });
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  db.close();
  return user_version;
}

const next: Plan = {
  format: PLAN.format + 1,
  steps: { ...PLAN.steps, [PLAN.format + 1]: ["alter table atom add column note text"] },
};

describe("kernel: store", () => {
  test("an atom is there after the store is closed and opened again", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file);
    expect(kernel.get(id)?.name).toBe("kept");
    expect(kernel.copy).toBeNull();
    kernel.close();
  });

  test("ST3 what is derived is made again when it is missing, and dropped when it is no longer known", () => {
    const { file, id } = storeWithAnAtom();
    const db = new Database(file);
    db.run("drop index atom_ix_sibling");
    db.run("create index atom_ix_of_an_older_atom on atom (type)");
    db.close();

    const kernel = Kernel.open(file);
    expect(() => kernel.create({ parent_id: null, doc: { name: "kept", type: "atom" } })).toThrow("atom.name_taken");
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();

    const after = new Database(file, { readonly: true });
    const names = (after.query("select name from sqlite_master where type = 'index' and name like 'atom_ix_%' order by name").all() as { name: string }[]).map(
      row => row.name,
    );
    after.close();
    expect(names).toEqual(["atom_ix_path", "atom_ix_sibling", "atom_ix_urn"]);
  });

  test("ST4 a store that is newer than this Atom is refused by name and left as it is", () => {
    const { file } = storeWithAnAtom();
    const db = new Database(file);
    db.run(`PRAGMA user_version = ${PLAN.format + 5}`);
    db.close();

    let caught: unknown;
    try {
      Kernel.open(file);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AtomError);
    expect((caught as AtomError).code).toBe("store.too_new");
    expect(formatOf(file)).toBe(PLAN.format + 5);
  });

  test("ST5 a newer Atom brings an older store to its format when it opens it, and keeps what was in it", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file, next);
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();
    expect(formatOf(file)).toBe(next.format);
  });

  test("ST5 an upgrade that fails leaves the store as it was", () => {
    const { file, id } = storeWithAnAtom();
    const broken: Plan = {
      format: PLAN.format + 1,
      steps: { ...PLAN.steps, [PLAN.format + 1]: ["alter table atom add column note text", "this is not SQL"] },
    };
    expect(() => Kernel.open(file, broken)).toThrow();
    expect(formatOf(file)).toBe(PLAN.format);

    const kernel = Kernel.open(file);
    expect(kernel.get(id)?.name).toBe("kept");
    kernel.close();
  });

  test("ST6 before an upgrade there is a copy of the store, and the copy opens as the store was", () => {
    const { file, id } = storeWithAnAtom();
    const kernel = Kernel.open(file, next);
    expect(kernel.copy).toBe(`${file}.format-${PLAN.format}.copy`);
    kernel.close();

    expect(formatOf(kernel.copy!)).toBe(PLAN.format);
    const before = Kernel.open(kernel.copy!);
    expect(before.get(id)?.name).toBe("kept");
    before.close();
  });

  test("no statement of the kernel reads the whole table", () => {
    const { file } = storeWithAnAtom();
    const db = new Database(file, { readonly: true });
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      const plan = (db.query(`explain query plan ${sql}`).all() as { detail: string }[]).map(step => step.detail);
      const reads = plan.filter(step => step.startsWith("SCAN") && !step.includes("json_each"));
      expect({ statement: name, reads }).toEqual({ statement: name, reads: [] });
    }
    db.close();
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
    expect(kernel.children(root.id)).toEqual([]);
    kernel.close();
  });
});

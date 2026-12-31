// SC8 to SC13 (the-shell-screens.md): finding atoms by their names, as a user, over the index
// of names the store keeps; what is kept out of it; and the store of format 3 brought to it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { existsSync } from "node:fs";
import { asModel, Kernel, STATEMENTS } from "./kernel";
import { sqliteSearchSql } from "./search/sqlite";
import { fold, strip, stripFolded } from "../shared/fold";
import { classifyNameMatch, FIND_READS, matchNearInName, withSearchBounds, withSearchWorkCounter } from "./search-rank";
import { NEAR_WORD_MAX, NEAR_WORD_MIN, WORD_BREAKS, isOneEdit, mapRange, mapText, nameWordSpans } from "./fold";
import { registerSearchPlacesTests } from "./search-places-tests";
import { fullTextFound } from "./store";

const folder = mkdtempSync(join(tmpdir(), "atom-find-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const UNINDEXED = ["sessions", "kept-out"];
let kernel: Kernel;
let someone: Atom;
let root: Atom;
let work: Atom;
let hidden: Atom;

const codeOf = async (work: () => unknown): Promise<string> => {
  try {
    await work();
    return "nothing";
  } catch (error) {
    return error instanceof AtomError ? error.code : String(error);
  }
};
/** A role that holds `atom.get`, made in `k`, as the rules of permissions make one. */
async function reader(k: Kernel): Promise<Atom> {
  const roles = (await k.byUrn("roles"))!;
  const made = await k.child(roles.id, "finder");
  if (made) return made;
  const role = await k.create({ parent_id: roles.id, doc: { name: "finder", type: "atom.role" } });
  await k.create({ parent_id: role.id, doc: { name: (await k.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
  return role;
}

/** A grant of that role on `place` to each user, in `k`. */
async function grant(k: Kernel, place: Atom, ...users: Atom[]): Promise<void> {
  const lists = (await k.byUrn("rbac"))!;
  const list = (await k.child(lists.id, place.id)) ?? (await k.create({ parent_id: lists.id, doc: { name: place.id, type: "atom.rbac" } }));
  const role = await reader(k);
  for (const user of users) await k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });
}
const viewer = (place: Atom, ...users: Atom[]) => grant(kernel, place, ...users);
const names = async (user: Atom, text: string, limit?: number) => (await kernel.findAs(user.id, "atom.get", text, limit)).atoms.map(atom => atom.name);

beforeAll(async () => {
  kernel = await Kernel.open(join(folder, "store.sqlite"), { unindexed: UNINDEXED });
  await loadSnapshot(asModel(kernel), await readSnapshot(join(import.meta.dir, "..", "..", "seed", "system.yaml")));
  root = (await kernel.byUrn("user/root"))!;
  someone = await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "someone", type: "atom.user" } });
  work = await kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } });
  hidden = await kernel.create({ parent_id: null, doc: { name: "private", type: "atom.folder" } });
  // someone may see what is in `work`, and nothing of `private`; root sees both
  await viewer(work, someone, root);
  await viewer(hidden, root);
  for (const name of ["Quarterly Report", "report", "rz", "My report.txt", "Işık Ölçümleri", 'say "hi"']) await kernel.create({ parent_id: work.id, doc: { name, type: "atom" } });
  await kernel.create({ parent_id: hidden.id, doc: { name: "report secret", type: "atom" } });
  await kernel.create({ parent_id: (await kernel.byUrn("sessions"))!.id, doc: { name: "report-session", type: "atom" } });
});

afterAll(async () => {
  await kernel.close();
});

describe("finding atoms by their names (SC8 to SC12)", () => {
  test("SC9 best first: the name that is it, one that begins with it, one with a word that does, one that holds it; the shorter first in each", async () => {
    expect(await names(someone, "report")).toEqual(["report", "My report.txt", "Quarterly Report"]);
    expect(await names(someone, "r")).toEqual(["rz", "report", "My report.txt", "Quarterly Report"]);
    expect(await names(someone, "port")).toEqual(["report", "My report.txt", "Quarterly Report"]);
    // one or two characters find what begins with them, never what holds them elsewhere
    expect(await names(someone, "or")).toEqual([]);
  });

  test("SC9 folded as SQLite's full-text index folds, each character alone", async () => {
    expect(await names(someone, "ÖLÇÜ")).toEqual(["Işık Ölçümleri"]);
    // Turkish's I, ı, İ and i are one letter: "Işık" is found however its i is typed, by a prefix and by what it holds
    for (const text of ["ışık", "IŞIK", "işık", "IŞİK", "ışi", "şık ölç"]) expect([text, await names(someone, text)]).toEqual([text, ["Işık Ölçümleri"]]);
    expect(await names(someone, "QUARTERLY report")).toEqual(["Quarterly Report"]);
    // SR1: unaccented query finds accented name; accented query does NOT find unaccented name
    expect(await names(someone, "isik")).toEqual(["Işık Ölçümleri"]);
    expect(await names(someone, "olcum")).toEqual(["Işık Ölçümleri"]);
    // what is looked for is a phrase of the index, its quotes and all
    expect(await names(someone, '"hi"')).toEqual(['say "hi"']);
    expect(await names(someone, 'y "h')).toEqual(['say "hi"']);
    // SR1 + SR2 + SR3: accents one-way, near tier with one edit after text, and own directory first
    const acc = await kernel.create({ parent_id: work.id, doc: { name: "café öğrenci", type: "atom" } });
    const plain = await kernel.create({ parent_id: work.id, doc: { name: "ogrenci", type: "atom" } });
    const note = await kernel.create({ parent_id: work.id, doc: { name: "note", type: "atom" } });
    const cat = await kernel.create({ parent_id: work.id, doc: { name: "cat", type: "atom" } });
    const multi = await kernel.create({ parent_id: work.id, doc: { name: "my note.txt", type: "atom" } });
    const cyr = await kernel.create({ parent_id: work.id, doc: { name: "йод", type: "atom" } });
    try {
      // SR1: unaccented finds accented; accented does not find unaccented; decision per whole q
      expect(await names(someone, "ogrenci")).toContain("ogrenci");
      expect(await names(someone, "ogrenci")).toContain("café öğrenci");
      expect(await names(someone, "öğrenci")).toEqual(["café öğrenci"]);
      expect(await names(someone, "öğrenci")).not.toContain("ogrenci");
      expect(await names(someone, "café ogrenci")).toEqual([]);
      expect(await names(someone, "café öğrenci")).toEqual(["café öğrenci"]);
      expect(await names(someone, "иод")).toEqual(["йод"]);
      expect(await names(someone, "йод")).toEqual(["йод"]);

      // SR2: one edit at four letters (swap, insertion, deletion, substitution) and word in a name
      for (const typo of ["noet", "notte", "nota"]) {
        const res = await kernel.findAs(someone.id, "atom.get", typo);
        expect(res.atoms.map(a => [a.name, a.found])).toEqual([
          ["note", "near"],
          ["my note.txt", "near"],
        ]);
        expect(res.atoms[0]!.matched).toEqual([[0, 4]]);
        expect(res.atoms[1]!.matched).toEqual([[3, 7]]);
      }
      const caat = await kernel.findAs(someone.id, "atom.get", "caat");
      expect(caat.atoms.map(a => [a.name, a.found])).toEqual([["cat", "near"]]);

      // Nothing for 3-letter queries or 2-edit queries
      expect((await kernel.findAs(someone.id, "atom.get", "not")).atoms.some(a => a.found === "near")).toBe(false);
      expect((await kernel.findAs(someone.id, "atom.get", "cta")).atoms).toEqual([]);
      expect((await kernel.findAs(someone.id, "atom.get", "notsa")).atoms).toEqual([]);
      expect((await kernel.findAs(someone.id, "atom.get", "nxxx")).atoms).toEqual([]);
    } finally {
      for (const a of [acc, plain, note, cat, multi, cyr]) await kernel.remove(a.id);
    }
  });

  test("SR2 SR3 near tier runs after text only while at most limit answered (hidden matches do not block it), and own directory comes first in every tier", async () => {
    const types = (await kernel.byUrn("types"))!;
    const noteType = await kernel.create({
      parent_id: types.id,
      doc: { name: "sr2note", type: "atom.type", paths: [{ name: "body", type: "string", search: true }] },
    });
    const directories = (await kernel.byUrn("userdirs"))!;
    const hadMine = (await kernel.child(directories.id, someone.id)) !== null;
    const mine = (await kernel.child(directories.id, someone.id)) ?? (await kernel.create({ parent_id: directories.id, doc: { name: someone.id, type: "atom.user.directory" } }));
    await viewer(mine, someone);

    const byName = await kernel.create({ parent_id: work.id, doc: { name: "quokka exact", type: "atom" } });
    const byText = await kernel.create({ parent_id: work.id, doc: { name: "unrelated doc", type: "sr2note", body: "mentions quokka in body" } });
    const byNear = await kernel.create({ parent_id: work.id, doc: { name: "quoka", type: "atom" } });
    const hiddenExact = await kernel.create({ parent_id: hidden.id, doc: { name: "quokka hidden", type: "atom" } });
    // SR3: own directory atom with a longer name still comes before a shorter name outside own directory within the same tier
    const outsideShort = await kernel.create({ parent_id: work.id, doc: { name: "lumina", type: "atom" } });
    const ownLonger = await kernel.create({ parent_id: mine.id, doc: { name: "lumina longer name", type: "atom" } });
    const outsidePrefix = await kernel.create({ parent_id: work.id, doc: { name: "lumina a", type: "atom" } });
    const ownNear = await kernel.create({ parent_id: mine.id, doc: { name: "velvet long title", type: "atom" } });
    const outsideNear = await kernel.create({ parent_id: work.id, doc: { name: "velvet", type: "atom" } });
    // SR3 in text tier: older atom in own directory must rank ahead of newer atom outside it
    const ownTextOld = await kernel.create({ parent_id: mine.id, doc: { name: "own-text-doc", type: "sr2note", body: "ambergris voyage" } });
    const outsideTextNew = await kernel.create({ parent_id: work.id, doc: { name: "outside-text-doc", type: "sr2note", body: "ambergris voyage" } });
    await kernel.update(outsideTextNew.id, { doc: { name: "outside-text-doc", type: "sr2note", body: "ambergris voyage newer" } });

    try {
      // Name -> text -> near order
      const all = await kernel.findAs(someone.id, "atom.get", "quokka");
      expect(all.atoms.map(a => [a.name, a.found])).toEqual([
        ["quokka exact", "name"],
        ["unrelated doc", "text"],
        ["quoka", "near"],
      ]);
      // With limit=1: name fills limit (1), text finds 2nd (> limit), so near is skipped and more=true
      const one = await kernel.findAs(someone.id, "atom.get", "quokka", 1);
      expect(one.atoms.map(a => [a.name, a.found])).toEqual([["quokka exact", "name"]]);
      expect(one.more).toBe(true);

      // Hidden matches do not keep near tier from being read: searching "quokkb" finds nothing in name/text for someone (even if hidden matched), so near finds "quokka exact" / "quoka"
      const hiddenOnly = await kernel.create({ parent_id: hidden.id, doc: { name: "wombat", type: "atom" } });
      const visibleNear = await kernel.create({ parent_id: work.id, doc: { name: "wombta", type: "atom" } });
      try {
        const res = await kernel.findAs(someone.id, "atom.get", "wombat", 1);
        expect(res.atoms.map(a => [a.name, a.found])).toEqual([["wombta", "near"]]);
      } finally {
        await kernel.remove(hiddenOnly.id);
        await kernel.remove(visibleNear.id);
      }

      // SR3: own directory first within begins, text, and near tiers
      const prefix = await kernel.findAs(someone.id, "atom.get", "lumina", 20, undefined, mine.id);
      // exact tier: outsideShort ("lumina"); begins tier: ownLonger before outsidePrefix!
      expect(prefix.atoms.map(a => a.name)).toEqual(["lumina", "lumina longer name", "lumina a"]);
      const textOwnFirst = await kernel.findAs(someone.id, "atom.get", "ambergris", 20, undefined, mine.id, "text");
      expect(textOwnFirst.atoms.map(a => a.name)).toEqual(["own-text-doc", "outside-text-doc"]);
      const near = await kernel.findAs(someone.id, "atom.get", "velvte", 20, undefined, mine.id);
      expect(near.atoms.map(a => [a.name, a.found])).toEqual([
        ["velvet long title", "near"],
        ["velvet", "near"],
      ]);
    } finally {
      for (const a of [byName, byText, byNear, hiddenExact, outsideShort, ownLonger, outsidePrefix, ownNear, outsideNear, ownTextOld, outsideTextNew, noteType]) await kernel.remove(a.id);
      if (!hadMine) await kernel.remove(mine.id);
    }
  });

  test("SC10 only what the user may get, with all above it; what lies in a folder kept out of the index is found by nobody", async () => {
    expect(await names(someone, "report secret")).toEqual([]);
    expect(await names(root, "report")).toEqual(["report", "report secret", "My report.txt", "Quarterly Report"]);
    expect(await names(root, "report-session")).toEqual([]);
    expect(await names(root, "session")).not.toContain("report-session");
    const found = await kernel.findAs(someone.id, "atom.get", "report");
    expect(found.more).toBe(false);
    expect(found.atoms[0]!.path[0]).toBe(work.id);
  });

  test("SC10 UX9 in one's own directory, what is above it is not asked: the user's atoms found though user.directories may not be got; nothing else gets through", async () => {
    const directories = (await kernel.byUrn("userdirs"))!;
    const mine = await kernel.create({ parent_id: directories.id, doc: { name: someone.id, type: "atom.user.directory" } });
    await viewer(mine, someone);
    const deep = await kernel.create({ parent_id: mine.id, doc: { name: "zebra notes", type: "atom.folder" } });
    await kernel.create({ parent_id: deep.id, doc: { name: "zebra plan", type: "atom" } });
    // Another user's own directory, with an atom in it shared with someone: the directory they may not get.
    const bob = await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "bob", type: "atom.user" } });
    const other = await kernel.create({ parent_id: directories.id, doc: { name: bob.id, type: "atom.user.directory" } });
    const shared = await kernel.create({ parent_id: other.id, doc: { name: "zebra shared", type: "atom" } });
    await viewer(shared, someone);
    const find = async (from?: string) => (await kernel.findAs(someone.id, "atom.get", "zebra", 20, undefined, from)).atoms.map(atom => atom.name);
    // Without it: nothing, as user.directories may not be got.
    expect(await find()).toEqual([]);
    // From one's own directory: one's own; never what lies under another's.
    expect(await find(mine.id)).toEqual(["zebra plan", "zebra notes"]);
    expect(await find(mine.id)).not.toContain("zebra shared");
    // Within it, what is asked is still asked: an atom one may not get stays out.
    const closed = await kernel.create({ parent_id: mine.id, doc: { name: "zebra closed", type: "atom" } });
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: closed.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: root.id, type: "atom.rbac.user", role_id: (await reader(kernel)).id } });
    expect(await find(mine.id)).not.toContain("zebra closed");
    // `also` too is asked from the directory down, not above it.
    const asked: string[] = [];
    await kernel.findAs(someone.id, "atom.get", "zebra plan", 20, place => (asked.push(place.id), true), mine.id);
    expect(asked).not.toContain(directories.id);
    expect(asked).toContain(mine.id);
  });

  test("SC8 at most `limit`, and whether there may be more; what is looked for is 1 to 100 characters", async () => {
    expect(await kernel.findAs(someone.id, "atom.get", "r", 1)).toMatchObject({ more: true });
    expect(await names(someone, "r", 1)).toEqual(["rz"]);
    expect((await kernel.findAs(someone.id, "atom.get", "r", 4)).more).toBe(false);
    for (const text of ["", "   ", "x".repeat(101), "\u0000ab", "a\nb", "ab\u007f"]) expect(await codeOf(() => kernel.findAs(someone.id, "atom.get", text))).toBe("input.invalid");
    expect(await names(someone, `  report  `)).toEqual(["report", "My report.txt", "Quarterly Report"]);
    for (const limit of [0, 51, 1.5]) expect(await codeOf(() => kernel.findAs(someone.id, "atom.get", "r", limit))).toBe("input.invalid");
  });

  test("SC12 a name renamed, an atom moved, removed: the index follows; nothing moves into or out of a folder kept out of it", async () => {
    const atom = await kernel.create({ parent_id: work.id, doc: { name: "budget 2026", type: "atom" } });
    expect(await names(someone, "budget")).toEqual(["budget 2026"]);
    await kernel.update(atom.id, { doc: { name: "forecast 2026", type: "atom" } });
    expect(await names(someone, "budget")).toEqual([]);
    expect(await names(someone, "2026")).toEqual(["forecast 2026"]);
    // a move changes no name: where the user may not look, it is not found by them
    const inner = await kernel.create({ parent_id: hidden.id, doc: { name: "inner", type: "atom.folder" } });
    await kernel.move(atom.id, inner.id);
    expect(await names(someone, "forecast")).toEqual([]);
    expect(await names(root, "forecast")).toEqual(["forecast 2026"]);
    const sessions = (await kernel.byUrn("sessions"))!;
    expect(await codeOf(() => kernel.move(atom.id, sessions.id))).toBe("input.invalid");
    const sessChild = (await kernel.child(sessions.id, "report-session"))!;
    expect(await codeOf(() => kernel.move(sessChild.id, work.id))).toBe("input.invalid");
    // an atom that comes to name a folder kept out takes what is below it out of the index, and back in when it stops
    await kernel.update(inner.id, { urn: "kept-out" });
    expect(await names(root, "forecast")).toEqual([]);
    expect(await names(root, "inner")).toEqual([]);
    await kernel.update(inner.id, { urn: null });
    expect(await names(root, "forecast")).toEqual(["forecast 2026"]);
    expect(await names(root, "inner")).toEqual(["inner"]);
    const lone = await kernel.create({ parent_id: work.id, doc: { name: "lone folder", type: "atom.folder" } });
    await kernel.update(lone.id, { urn: "kept-out" });
    expect(await names(root, "lone folder")).toEqual([]);
    const under = await kernel.create({ parent_id: lone.id, doc: { name: "under the lone one", type: "atom" } });
    expect(await names(root, "under the lone")).toEqual([]);
    expect(await kernel.remove(inner.id)).toBe(2);
    expect(await names(root, "forecast")).toEqual([]);
    // what went is gone from the index, all three tables of it: not left to spend what a search may read
    const left = (ids: string[]) => {
      const db = new Database(join(folder, "store.sqlite"), { readonly: true });
      try {
        const json = JSON.stringify(ids);
        return [
          (db.query("select count(*) as n from name_key where id in (select value from json_each(?))").get(json) as { n: number }).n,
          (db.query("select count(*) as n from name_row where id in (select value from json_each(?))").get(json) as { n: number }).n,
          // the full-text table keeps no id: a row of it is the atom's through name_row, and none is left without one
          (db.query("select (select count(*) from name_text) - (select count(*) from name_row) as n").get() as { n: number }).n,
        ];
      } finally {
        db.close();
      }
    };
    expect(left([inner.id, atom.id])).toEqual([0, 0, 0]);
    await kernel.update(lone.id, { urn: null });
    expect(left([lone.id, under.id]).slice(0, 2).every(n => n > 0)).toBe(true);
    await kernel.remove(lone.id);
    expect(left([lone.id, under.id])).toEqual([0, 0, 0]);
  });

  test("SC11 SC10 search follows SR11's bounds, best first", async () => {
    await kernel.transaction(async tx => {
      for (let i = 0; i < FIND_READS; i++) await tx.create({ parent_id: hidden.id, doc: { name: `zzz hidden ${String(i).padStart(4, "0")}`, type: "atom" } });
    });
    const zzzVis = await kernel.create({ parent_id: work.id, doc: { name: "zzz visible", type: "atom" } });
    const found = await kernel.findAs(someone.id, "atom.get", "zzz");
    expect(found.atoms.map(a => a.id)).toEqual([zzzVis.id]);
    expect(found.more).toBe(false);
    // a longer text finds it
    expect(await names(someone, "zzz visible")).toEqual(["zzz visible"]);
    // the root sees the first twenty, and that there are more (1,001 visible matches > FIND_READS)
    const all = await kernel.findAs(root.id, "atom.get", "zzz");
    expect([all.atoms.length, all.more]).toEqual([20, true]);
  });
});

describe("the index of names in the store (SC12, SC13)", () => {
  test("SC13 a store of format 3 is brought to format 4, its index built for the folders said, and built anew for others", async () => {
    const file = join(folder, "format-3.sqlite");
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-3.sqlite", import.meta.url)), file);
    const upgraded = await Kernel.open(file, { unindexed: ["sessions"] });
    expect(upgraded.copy).toBe(`${file}.format-3.copy`);
    const admin = (await upgraded.byUrn("user/root"))!;
    await grant(upgraded, (await upgraded.child(null, "notes"))!, admin);
    const find = async (k: Kernel, text: string) => (await k.findAs(admin.id, "atom.get", text)).atoms.map(atom => atom.name);
    expect(await find(upgraded, "quart")).toEqual(["Quarterly Report"]);
    expect(await find(upgraded, "AĞAÇ")).toEqual(["Ağaç çizimleri"]);
    expect(await find(upgraded, "0123456789")).toEqual([]);
    await upgraded.close();
    // opened without a list: the store's own; with another: built anew
    const same = await Kernel.open(file);
    expect(await find(same, "0123456789")).toEqual([]);
    await same.close();
    const other = await Kernel.open(file, { unindexed: [] });
    expect(await find(other, "0123456789")).toEqual(["0123456789abcdef"]);
    await other.close();
    const db = new Database(file);
    expect(JSON.parse((db.query("select value from store where name = 'name_index'").get() as { value: string }).value).folders).toEqual([]);
    db.close(true);
  });

  test("SC13 a SQLite without the full-text index by trigrams opens no store, and makes none", async () => {
    expect(await (await Kernel.open(":memory:")).close()).toBeUndefined();
    fullTextFound(false);
    try {
      const file = join(folder, "never.sqlite");
      expect(await codeOf(() => Kernel.open(file))).toBe("store.unsupported");
      expect(await codeOf(() => Kernel.open(":memory:"))).toBe("store.unsupported");
      expect(existsSync(file)).toBe(false);
    } finally {
      fullTextFound(null);
    }
  });

  test("SC12 an Atom that opened the store with another list writes by the store's: a secret name never gets in", async () => {
    const file = join(folder, "two.sqlite");
    const first = await Kernel.open(file, { unindexed: ["sessions"] });
    const folderOf = await first.create({ parent_id: null, doc: { name: "tokens-like", type: "atom.folder" }, urn: "later-secret" });
    const second = await Kernel.open(file, { unindexed: ["later-secret", "sessions"] });
    // the first still holds its own list in memory; what it writes follows the store's
    const made = await first.create({ parent_id: folderOf.id, doc: { name: "secret-token-name", type: "atom" } });
    await first.close();
    await second.close();
    const db = new Database(file, { readonly: true });
    try {
      expect(db.query("select count(*) as n from name_key where id = ?").get(made.id)).toEqual({ n: 0 });
      expect(db.query("select count(*) as n from name_row where id = ?").get(made.id)).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("SC12 what is undone inside a transaction leaves nothing in the index; a search inside one finds what it wrote", async () => {
    const k = await Kernel.open(join(folder, "undone.sqlite"));
    const top = await k.create({ parent_id: null, doc: { name: "top", type: "atom.folder" } });
    await k.transaction(async tx => {
      await tx.create({ parent_id: top.id, doc: { name: "kept name", type: "atom" } });
      try {
        await tx.transaction(async inner => {
          await inner.create({ parent_id: top.id, doc: { name: "undone name", type: "atom" } });
          throw new Error("undo this part");
        });
      } catch {
        // the part is undone, the rest goes on
      }
    });
    await k.close();
    const db = new Database(join(folder, "undone.sqlite"), { readonly: true });
    try {
      const texts = (db.query("select a.name from name_row r join atom a on a.id = r.id order by a.name").all() as { name: string }[]).map(row => row.name);
      expect(texts).toEqual(["kept name", "top"]);
      expect(db.query("select count(*) as n from name_text").get()).toEqual({ n: 2 });
      expect(db.query("select count(*) as n from name_key where key like 'undone%'").get()).toEqual({ n: 0 });
      expect(db.query("select count(*) as n from name_row").get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });

  test("SC12 a search inside a part that is undone takes nothing from what the rest of the transaction wrote", async () => {
    const file = join(folder, "searched.sqlite");
    const k = await Kernel.open(file);
    const top = await k.create({ parent_id: null, doc: { name: "top", type: "atom.folder" } });
    await k.transaction(async tx => {
      await tx.create({ parent_id: top.id, doc: { name: "bravo made before", type: "atom" } });
      try {
        await tx.transaction(async inner => {
          await inner.findAs("nobody", "atom.get", "bravo");
          throw new Error("undo this part");
        });
      } catch {
        // the part is undone, the rest goes on
      }
    });
    await k.close();
    const db = new Database(file, { readonly: true });
    try {
      expect(db.query("select count(*) as n from name_row r join atom a on a.id = r.id where a.name = 'bravo made before'").get()).toEqual({ n: 1 });
      expect(db.query("select (select count(*) from name_text) - (select count(*) from name_row) as n").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("SC12 SR10 the store keeps the folding its keys were made with: another folding builds both the name index and word table anew", async () => {
    const file = join(folder, "folding.sqlite");
    const k = await Kernel.open(file, { unindexed: ["sessions"] });
    const types = await k.create({ parent_id: null, doc: { name: "types", type: "atom.folder" }, urn: "types" });
    await k.create({ parent_id: types.id, doc: { name: "fnote", type: "atom.type", paths: [{ name: "body", type: "string", search: true }] } });
    const made = await k.create({ parent_id: null, doc: { name: "Folded Once", type: "fnote", body: "café word" } });
    await k.close();
    const db = new Database(file);
    const kept = JSON.parse((db.query("select value from store where name = 'name_index'").get() as { value: string }).value);
    expect(kept.folders).toEqual(["sessions"]);
    expect(kept.fold).toMatch(/^[0-9a-f]{16}$/);
    // As an Atom with another folding would have left it: stale key and stale atom_text row.
    db.run("update store set value = ? where name = 'name_index'", [JSON.stringify({ folders: ["sessions"], fold: "0000000000000000" })]);
    db.run("insert into name_key (word, key, id) values (0, 'stale key', ?)", [made.id]);
    db.run("insert into atom_text (atom_text) values ('delete-all')");
    db.run("delete from atom_text_row");
    db.close();
    await (await Kernel.open(file)).close();
    const after = new Database(file, { readonly: true });
    try {
      expect(after.query("select word, key from name_key where id = ? order by word, key").all(made.id)).toEqual([
        { word: 0, key: "folded once" },
        { word: 1, key: "once" },
        { word: 2, key: "folded once" },
        { word: 3, key: "once" },
      ]);
      expect(after.query("select count(*) as n from atom_text_row where id = ?").get(made.id)).toEqual({ n: 1 });
      expect(JSON.parse((after.query("select value from store where name = 'name_index'").get() as { value: string }).value)).toEqual(kept);
    } finally {
      after.close();
    }
  });

  test("SC13 a store of format 4 is brought to format 5: its full-text table built anew, keeping no names", async () => {
    const file = join(folder, "format-4.sqlite");
    copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-4.sqlite", import.meta.url)), file);
    const upgraded = await Kernel.open(file, { unindexed: ["sessions"] });
    expect(upgraded.copy).toBe(`${file}.format-4.copy`);
    const admin = (await upgraded.byUrn("user/root"))!;
    await grant(upgraded, (await upgraded.child(null, "notes"))!, admin);
    const find = async (text: string) => (await upgraded.findAs(admin.id, "atom.get", text)).atoms.map(atom => atom.name);
    expect(await find("arterly rep")).toEqual(["Quarterly Report"]);
    expect(await find("ağaç")).toEqual(["Ağaç çizimleri"]);
    expect(await find("0123456789")).toEqual([]);
    await upgraded.close();
    const db = new Database(file, { readonly: true });
    try {
      expect((db.query("select name from sqlite_master where name like 'name_text%' order by name").all() as { name: string }[]).map(row => row.name)).toEqual(["name_text", "name_text_config", "name_text_data", "name_text_docsize", "name_text_idx"]);
    } finally {
      db.close();
    }
  });

  test("SC12 a list of folders kept as a list, as an earlier build kept it, is read as the folders", async () => {
    const file = join(folder, "old-list.sqlite");
    const k = await Kernel.open(file, { unindexed: ["sessions"] });
    await k.create({ parent_id: null, doc: { name: "sessions", type: "atom.folder" }, urn: "sessions" });
    await k.close();
    const db = new Database(file);
    db.run("update store set value = ? where name = 'name_index'", [JSON.stringify(["sessions"])]);
    db.close();
    // opened as a tool opens it, with no list: the store's is kept, and nothing in sessions goes in
    const tool = await Kernel.open(file);
    const made = await tool.create({ parent_id: (await tool.byUrn("sessions"))!.id, doc: { name: "kept out still", type: "atom" } });
    await tool.close();
    const after = new Database(file, { readonly: true });
    try {
      expect(JSON.parse((after.query("select value from store where name = 'name_index'").get() as { value: string }).value).folders).toEqual(["sessions"]);
      expect(after.query("select count(*) as n from name_key where id = ?").get(made.id)).toEqual({ n: 0 });
    } finally {
      after.close();
    }
  });

  test("SC10 UX9 (#261) built-in ID-named atom types are never returned by search while atoms inside a user directory remain searchable", async () => {
    const roles = (await kernel.byUrn("roles"))!;
    const rbac = (await kernel.byUrn("rbac"))!;
    const userdirs = (await kernel.byUrn("userdirs"))!;
    const perm = (await kernel.byUrn("permission/atom.get"))!;
    const adminGroup = (await kernel.byUrn("group/administrators"))!;
    const adminMembers = (await kernel.child(adminGroup.id, "members"))!;

    const role = await kernel.create({ parent_id: roles.id, doc: { name: "id-test-role", type: "atom.role" } });
    const rolePerm = await kernel.create({ parent_id: role.id, doc: { name: "OMbjBvXRRtys", type: "atom.role.permission" } });
    const targetFolder = await kernel.create({ parent_id: work.id, doc: { name: "target-for-id-test", type: "atom.folder" } });
    const grantList = await kernel.create({ parent_id: rbac.id, doc: { name: targetFolder.id, type: "atom.rbac" } });
    const userGrant = await kernel.create({ parent_id: grantList.id, doc: { name: someone.id, type: "atom.rbac.user", role_id: role.id } });
    const groupGrant = await kernel.create({ parent_id: grantList.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: role.id } });
    const member = await kernel.create({ parent_id: adminMembers.id, doc: { name: someone.id, type: "atom.group.member" } });
    const udir =
      (await kernel.child(userdirs.id, someone.id)) ??
      (await kernel.create({ parent_id: userdirs.id, doc: { name: someone.id, type: "atom.user.directory" } }));
    const udirList = await kernel.child(rbac.id, udir.id);
    if (udirList === null) await viewer(udir, someone);
    const rootsOwn = (await kernel.byUrn("userdir/root"))!;
    const insideRootDir = await kernel.create({ parent_id: rootsOwn.id, doc: { name: "Inside Root Directory Doc", type: "atom" } });
    const insideDir = await kernel.create({ parent_id: udir.id, doc: { name: "Inside Directory Doc", type: "atom" } });
    // Child whose name starts with `udir.name` proves same-query `may` cache non-poisoning when `udir` is skipped.
    const samePrefixChild = await kernel.create({ parent_id: udir.id, doc: { name: `${udir.name} note`, type: "atom" } });
    try {
      const excluded = new Set([rolePerm.id, grantList.id, userGrant.id, groupGrant.id, member.id, udir.id, rootsOwn.id]);
      const probes = [
        "OMbjBvXRRtys",
        "OMbj",
        "o",
        "OMbjBvXRRtyz", // 1-edit near typo of rolePerm.name
        targetFolder.id,
        targetFolder.id.slice(0, 1),
        someone.id,
        someone.id.slice(0, 1),
        root.id,
        adminGroup.id,
        perm.id,
      ];
      for (const q of probes) {
        const res = await kernel.findAs(root.id, "atom.get", q, 50);
        const leaked = res.atoms.filter(a => excluded.has(a.id) || a.type === "atom.rbac" || a.type === "atom.rbac.user" || a.type === "atom.rbac.group" || a.type === "atom.role.permission" || a.type === "atom.group.member" || a.type === "atom.user.directory");
        expect([q, leaked.map(a => `${a.type}:${a.name}`)]).toEqual([q, []]);
      }
      // Atoms inside `atom.user.directory` remain searchable for both root and owner (including same-query prefix overlap with `udir.name`).
      expect((await kernel.findAs(root.id, "atom.get", "Inside Root Directory Doc")).atoms.map(a => a.id)).toContain(insideRootDir.id);
      expect((await kernel.findAs(someone.id, "atom.get", "Inside Directory Doc", 20, undefined, udir.id)).atoms.map(a => a.id)).toContain(insideDir.id);
      const sameQuery = (await kernel.findAs(someone.id, "atom.get", udir.name, 20, undefined, udir.id)).atoms;
      expect(sameQuery.map(a => a.id)).toEqual([samePrefixChild.id]);
    } finally {
      await kernel.remove(insideRootDir.id);
      await kernel.remove(samePrefixChild.id);
      await kernel.remove(insideDir.id);
      await kernel.remove(member.id);
      await kernel.remove(grantList.id);
      await kernel.remove(targetFolder.id);
      await kernel.remove(role.id);
    }
  });

  test("SR13: place { under } seeded equivalence proof, 1,000 vs 1,001 descendants, { outside } semantics, hidden subfolder, and pinned EXPLAIN QUERY PLAN", async () => {
    const scopeDir = await kernel.create({ parent_id: null, doc: { name: "FocusScope", type: "atom.folder" } });
    const innerSub = await kernel.create({ parent_id: scopeDir.id, doc: { name: "Sub", type: "atom.folder" } });
    const secretSub = await kernel.create({ parent_id: scopeDir.id, doc: { name: "SecretSub", type: "atom.folder" } });
    const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherScope", type: "atom.folder" } });
    const ownDir = await kernel.create({ parent_id: scopeDir.id, doc: { name: "OwnInScope", type: "atom.folder" } });
    const rbac = (await kernel.byUrn("rbac"))!;
    const readerRole = await reader(kernel);
    await viewer(scopeDir, someone, root);
    await viewer(otherDir, someone, root);
    // Deny `someone` inside `secretSub` by attaching an empty grant list.
    await kernel.create({ parent_id: rbac.id, doc: { name: secretSub.id, type: "atom.rbac" } });
    // Grant `root` inside `secretSub` so root sees it while `someone` does not.
    const secList = (await kernel.child(rbac.id, secretSub.id))!;
    await kernel.create({ parent_id: secList.id, doc: { name: root.id, type: "atom.rbac.user", role_id: readerRole.id } });

    const noteType = await kernel.create({
      parent_id: (await kernel.byUrn("types"))!.id,
      doc: { name: "sr13.note", type: "atom.type", paths: [{ name: "body", type: "string", search: true }] },
    });

    try {
      // Seed diverse names (accents, Turkish I/i, emoji, 1-2 chars, long names, equal names, typos, text).
      const seededNames = [
        "café",
        "cafe",
        "Cafe Plan",
        "My cafe-notes",
        "ogrenci",
        "Öğrenci Listesi",
        "Işık",
        "isik",
        "ışık planı",
        "İSTANBUL",
        "istanbul guide",
        "a",
        "ab",
        "🚀 Launch",
        "launch 🚀 notes",
        "alpha-very-long-document-name-for-sr13-equivalence-proof-1",
        "alpha-very-long-document-name-for-sr13-equivalence-proof-2",
        "nots", // 1-edit near "note"
        "note",
        "note",
      ];
      const createdInScope: Atom[] = [];
      for (let i = 0; i < seededNames.length; i++) {
        const parent = i % 3 === 0 ? innerSub.id : i % 3 === 1 ? ownDir.id : scopeDir.id;
        createdInScope.push(
          await kernel.create({
            parent_id: parent,
            doc: { name: seededNames[i]!, type: "sr13.note", body: i % 2 === 0 ? "sr13bodyword alpha" : "other text" },
          }),
        );
      }
      // Hidden match inside `secretSub` and outside match inside `otherDir`.
      const hiddenMatch = await kernel.create({
        parent_id: secretSub.id,
        doc: { name: "cafe secret", type: "sr13.note", body: "sr13bodyword hidden" },
      });
      const outsideSelfMatch = await kernel.create({
        parent_id: otherDir.id,
        doc: { name: "FocusScope", type: "sr13.note", body: "sr13bodyword outside" },
      });

      // 1) Seeded equivalence proof: small-folder `{ under }` === unscoped `findAs` filtered strictly to `scopeDir` descendants.
      // Note: the two roads intentionally differ only on U+10FFFF (a Unicode noncharacter).
      const queries = ["cafe", "café", "ogrenci", "ışık", "isik", "istanbul", "a", "ab", "🚀", "note", "noet", "sr13bodyword", "alpha-very-long"];
      const scopePrefix = scopeDir.path.join("/") + "/";
      for (const q of queries) {
        const full = await kernel.findAs(someone.id, "atom.get", q, 50, undefined, ownDir.id, "all");
        const under = await kernel.findAs(someone.id, "atom.get", q, 50, undefined, ownDir.id, "all", { under: scopeDir.id });
        const expected = full.atoms
          .filter(a => a.path.join("/").startsWith(scopePrefix))
          .map(a => ({ id: a.id, found: a.found, matched: a.matched }));
        const actual = under.atoms.map(a => ({ id: a.id, found: a.found, matched: a.matched }));
        expect([q, expected.length > 0]).toEqual([q, true]);
        expect([q, actual]).toEqual([q, expected]);
      }

      // 2) `scopeDir` itself belongs to `{ outside }`, never `{ under }`; hidden match is in neither for `someone`.
      const selfUnder = await kernel.findAs(someone.id, "atom.get", "FocusScope", 50, undefined, undefined, "names", { under: scopeDir.id });
      const selfOutside = await kernel.findAs(someone.id, "atom.get", "FocusScope", 50, undefined, undefined, "names", { outside: scopeDir.id });
      expect(selfUnder.atoms.map(a => a.id)).not.toContain(scopeDir.id);
      expect(selfOutside.atoms.map(a => a.id)).toContain(scopeDir.id);
      expect(selfOutside.atoms.map(a => a.id)).toContain(outsideSelfMatch.id);

      const cafeUnder = await kernel.findAs(someone.id, "atom.get", "cafe", 50, undefined, undefined, "all", { under: scopeDir.id });
      const cafeOutside = await kernel.findAs(someone.id, "atom.get", "cafe", 50, undefined, undefined, "all", { outside: scopeDir.id });
      expect(cafeUnder.atoms.map(a => a.id)).not.toContain(hiddenMatch.id);
      expect(cafeOutside.atoms.map(a => a.id)).not.toContain(hiddenMatch.id);

      // 3) Pinned SQLite EXPLAIN QUERY PLAN using `STATEMENTS.atomTextRowsByIds`, `STATEMENTS.findTextByRows`, `STATEMENTS.lookBelowFrom`, and `STATEMENTS.lookBelow` directly.
      const db = new Database(join(folder, "store.sqlite"), { readonly: true });
      try {
        for (const sql of [STATEMENTS.lookBelowFrom, STATEMENTS.lookBelow]) {
          const probePlan = db
            .query(`EXPLAIN QUERY PLAN ${sql}`)
            .all(scopePrefix, scopeDir.path.join("/") + "0", FIND_READS + 1) as Array<{ detail: string }>;
          expect(probePlan.map(r => r.detail).some(d => d.includes("atom_ix_path"))).toBe(true);
          expect(probePlan.map(r => r.detail).some(d => d.includes("TEMP B-TREE"))).toBe(false);
        }

        const rowsPlan = db
          .query(`EXPLAIN QUERY PLAN ${STATEMENTS.atomTextRowsByIds}`)
          .all({ $ids: JSON.stringify([createdInScope[0]!.id]) }) as Array<{ detail: string }>;
        const rowsDetails = rowsPlan.map(r => r.detail).join(" | ");
        expect(rowsDetails).toContain("SEARCH atom_text_row");
        expect(rowsDetails).not.toMatch(/\bSCAN atom_text_row\b/);

        const textPlan = db
          .query(`EXPLAIN QUERY PLAN ${STATEMENTS.findTextByRows}`)
          .all({ $rows: JSON.stringify([1]), $q: '"sr13bodyword"*', $n: FIND_READS + 1 }) as Array<{ detail: string }>;
        const details = textPlan.map(r => r.detail).join(" | ");
        expect(details).toContain("VIRTUAL TABLE INDEX");
        expect(details).not.toContain("=M1");
        expect(details).not.toMatch(/\bSCAN (atom|a)\b/);
      } finally {
        db.close();
      }

      // 3b) Small-folder road enforces `more: true` (> limit matches), excludes secret/unindexed folders and `ID_NAMED_TYPES`.
      const smallMore = await kernel.findAs(someone.id, "atom.get", "cafe", 2, undefined, ownDir.id, "names", { under: scopeDir.id });
      expect(smallMore.atoms).toHaveLength(2);
      expect(smallMore.more).toBe(true);

      const idNamedTarget = await kernel.create({ parent_id: null, doc: { name: "IdNamedTarget", type: "atom.folder" } });
      const rbacDir = (await kernel.byUrn("rbac"))!;
      const idNamedChild = await kernel.create({ parent_id: rbacDir.id, doc: { name: idNamedTarget.id, type: "atom.rbac" } });
      const sessionsDir = (await kernel.byUrn("sessions"))!;
      const keptChild = await kernel.create({ parent_id: sessionsDir.id, doc: { name: "keptsecretneedle", type: "atom" } });
      const sysDir = (await kernel.byUrn("system"))!;
      try {
        const idNamedRes = await kernel.findAs(root.id, "atom.get", idNamedTarget.id, 20, undefined, undefined, "names", { under: rbacDir.id });
        expect(idNamedRes.atoms.map(a => a.id)).not.toContain(idNamedChild.id);

        const secRes = await kernel.findAs(root.id, "atom.get", "keptsecretneedle", 20, undefined, undefined, "names", { under: sysDir.id });
        expect(secRes.atoms.map(a => a.id)).not.toContain(keptChild.id);
      } finally {
        await kernel.remove(idNamedChild.id);
        await kernel.remove(idNamedTarget.id);
        await kernel.remove(keptChild.id);
      }

      // 4) Flip boundary with > 1,000 matching atoms outside (`probe`):
      //    (a) one large closed subfolder (998 -> 999 hidden atoms): identical answer on both sides (name & text).
      //    (b) visible descendants crossing 1,000 -> 1,001 (with and without 438 hidden sibling atoms).
      const leakOutside = await kernel.create({ parent_id: null, doc: { name: "LeakOutside", type: "atom.folder" } });
      const leakFolder = await kernel.create({ parent_id: null, doc: { name: "LeakFolder", type: "atom.folder" } });
      const leakHid = await kernel.create({ parent_id: leakFolder.id, doc: { name: "hid", type: "atom.folder" } });
      await viewer(leakOutside, someone);
      await viewer(leakFolder, someone);
      await viewer(leakHid, root);
      try {
        await kernel.transaction(async tx => {
          for (let i = 0; i <= FIND_READS; i++) {
            await tx.create({ parent_id: leakOutside.id, doc: { name: `probe ${i}`, type: "atom.file.text", text: "probe" } });
          }
          for (let i = 0; i < FIND_READS - 2; i++) {
            await tx.create({ parent_id: leakHid.id, doc: { name: `x-${i}`, type: "atom" } });
          }
        });
        const insideHit = await kernel.create({ parent_id: leakFolder.id, doc: { name: "zz probe", type: "atom.file.text", text: "probe" } });
        for (const w of ["names", "text"] as const) {
          const r1000 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, w, { under: leakFolder.id });
          expect(r1000.atoms.map(a => a.id)).toEqual([insideHit.id]);
          expect(r1000.more).toBe(false);
        }
        // Adding one more hidden atom under the closed subfolder must NOT change either answer.
        await kernel.create({ parent_id: leakHid.id, doc: { name: "one more hidden", type: "atom" } });
        for (const w of ["names", "text"] as const) {
          const r1001 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, w, { under: leakFolder.id });
          expect(r1001.atoms.map(a => a.id)).toEqual([insideHit.id]);
          expect(r1001.more).toBe(false);
        }

        // Visible-count boundary: 1,000 visible (with 438 hidden siblings) stays on small road; 1,001 visible flips to index road.
        const visDir = await kernel.create({ parent_id: null, doc: { name: "VisBoundary", type: "atom.folder" } });
        const visHid = await kernel.create({ parent_id: visDir.id, doc: { name: "VisHid", type: "atom.folder" } });
        await viewer(visDir, someone);
        await viewer(visHid, root);
        try {
          await kernel.transaction(async tx => {
            for (let i = 0; i < 438; i++) await tx.create({ parent_id: visHid.id, doc: { name: `vh-${i}`, type: "atom" } });
            for (let i = 0; i < FIND_READS - 2; i++) await tx.create({ parent_id: visDir.id, doc: { name: `vf-${i}`, type: "atom" } });
          });
          const visHit = await kernel.create({ parent_id: visDir.id, doc: { name: "zz probe", type: "atom.file.text", text: "probe" } });
          // Visible count under visDir = 1 (visHid is hidden, so 0) + 998 + 1 = 999 <= 1000 -> small road finds visHit.
          const visSmall = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: visDir.id });
          expect(visSmall.atoms.map(a => a.id)).toEqual([visHit.id]);

          // Add 1 more visible atom -> exactly 1,000 visible descendants -> still small road (`<= FIND_READS`).
          await kernel.create({ parent_id: visDir.id, doc: { name: "vf-extra-1", type: "atom" } });
          const visExact1000 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: visDir.id });
          expect(visExact1000.atoms.map(a => a.id)).toEqual([visHit.id]);
          expect(visExact1000.more).toBe(false);

          // Add 1 more visible atom -> 1,001 visible descendants -> flips to index road; finds `visHit` with exact `more: false` (places hold <= PLACES_MOST).
          await kernel.create({ parent_id: visDir.id, doc: { name: "vf-extra-2", type: "atom" } });
          const visLarge = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: visDir.id });
          expect(visLarge.atoms.map(a => a.id)).toEqual([visHit.id]);
          expect(visLarge.more).toBe(false);

          // 4b) Large-folder road (1,001+ visible atoms) with a unique match inside and a match outside returns ONLY inside.
          const largeInside = await kernel.create({ parent_id: visDir.id, doc: { name: "uniquelargehit", type: "atom" } });
          const largeOutside = await kernel.create({ parent_id: leakOutside.id, doc: { name: "uniquelargehit", type: "atom" } });
          const largeRes = await kernel.findAs(someone.id, "atom.get", "uniquelargehit", 20, undefined, undefined, "names", { under: visDir.id });
          expect(largeRes.atoms.map(a => a.id)).toEqual([largeInside.id]);
          expect(largeRes.atoms.map(a => a.id)).not.toContain(largeOutside.id);
          expect(largeRes.more).toBe(false);
        } finally {
          await kernel.remove(visDir.id);
        }

        // 4c) Exact small-road boundary checks for `maxHidden` (2,000) and `maxVisited` (4,004).
        const sibFlip = await kernel.create({ parent_id: null, doc: { name: "SibFlip4004", type: "atom.folder" } });
        await viewer(sibFlip, someone);
        const rbacFlip = (await kernel.byUrn("rbac"))!;
        try {
          await kernel.transaction(async tx => {
            for (let i = 0; i < 1999; i++) {
              const h = await tx.create({ parent_id: sibFlip.id, doc: { name: `cs-${i}`, type: "atom" } });
              await tx.create({ parent_id: rbacFlip.id, doc: { name: h.id, type: "atom.rbac" } });
            }
          });
          const sibHit = await kernel.create({ parent_id: sibFlip.id, doc: { name: "zz probe", type: "atom" } });
          const at1999 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: sibFlip.id });
          expect([at1999.atoms.map(a => a.id), at1999.more]).toEqual([[sibHit.id], false]);
          const hExtra = await kernel.create({ parent_id: sibFlip.id, doc: { name: "cs-1999", type: "atom" } });
          await kernel.create({ parent_id: rbacFlip.id, doc: { name: hExtra.id, type: "atom.rbac" } });
          const at2000 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: sibFlip.id });
          expect([at2000.atoms.map(a => a.id), at2000.more]).toEqual([[sibHit.id], false]);
        } finally {
          await kernel.remove(sibFlip.id);
        }

        const dirFlip = await kernel.create({ parent_id: null, doc: { name: "DirFlip21", type: "atom.folder" } });
        await viewer(dirFlip, someone);
        try {
          for (let f = 0; f < 20; f++) {
            const sub = await kernel.create({ parent_id: dirFlip.id, doc: { name: `cd-${String(f).padStart(2, "0")}`, type: "atom.folder" } });
            await viewer(sub, root);
            await kernel.transaction(async tx => {
              for (let i = 0; i < 220; i++) await tx.create({ parent_id: sub.id, doc: { name: `m-${i}`, type: "atom" } });
            });
          }
          const dirHit = await kernel.create({ parent_id: dirFlip.id, doc: { name: "zz probe", type: "atom" } });
          const at20 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: dirFlip.id });
          expect([at20.atoms.map(a => a.id), at20.more]).toEqual([[dirHit.id], false]);

          const sub21 = await kernel.create({ parent_id: dirFlip.id, doc: { name: "cd-20", type: "atom.folder" } });
          await viewer(sub21, root);
          await kernel.transaction(async tx => {
            for (let i = 0; i < 220; i++) await tx.create({ parent_id: sub21.id, doc: { name: `m-${i}`, type: "atom" } });
          });
          const at21 = await kernel.findAs(someone.id, "atom.get", "probe", 20, undefined, undefined, "names", { under: dirFlip.id });
          expect([at21.atoms.map(a => a.id), at21.more]).toEqual([[dirHit.id], false]);
        } finally {
          await kernel.remove(dirFlip.id);
        }

        // SR11: with 2,001 roots (2,000 hidden + 1 visible), the small road yields to the index road and still finds the visible match.
        const root2kIds: string[] = [];
        const rbac2k = (await kernel.byUrn("rbac"))!;
        try {
          for (let batch = 0; batch < 4; batch++) {
            const count = batch === 3 ? 500 : 500;
            await kernel.transaction(async tx => {
              for (let i = 0; i < count; i++) {
                const idx = batch * 500 + i;
                const r = await tx.create({ parent_id: null, doc: { name: `r2k-${idx}`, type: "atom" } });
                await tx.create({ parent_id: rbac2k.id, doc: { name: r.id, type: "atom.rbac" } });
                root2kIds.push(r.id);
              }
            });
          }
          const rootHit = await kernel.create({ parent_id: null, doc: { name: "r2k-visible-hit", type: "atom" } });
          await viewer(rootHit, someone);
          root2kIds.push(rootHit.id);
          const rootRes = await kernel.findAs(someone.id, "atom.get", "r2k-visible-hit", 20);
          expect(rootRes.atoms.map(a => a.id)).toEqual([rootHit.id]);
          expect(rootRes.more).toBe(false);

          // A user who may see only rootHit searching the shared prefix across > 2,000 roots still finds rootHit (ROOTS_MATCHES_MOST = 10,000).
          const usersRoot = (await kernel.byUrn("users"))!;
          const onlyHit = await kernel.create({ parent_id: usersRoot.id, doc: { name: "only-hit-user", type: "atom.user" } });
          try {
            await viewer(rootHit, onlyHit);
            const prefixRes = await kernel.findAs(onlyHit.id, "atom.get", "r2k-", 20, undefined, undefined, "names");
            expect(prefixRes.atoms.map(a => a.id)).toEqual([rootHit.id]);
            expect(prefixRes.more).toBe(false);
          } finally {
            await kernel.remove(onlyHit.id);
          }
        } finally {
          await kernel.transaction(async tx => {
            for (const id of root2kIds) await tx.remove(id);
          });
        }
      } finally {
        await kernel.remove(leakOutside.id);
        await kernel.remove(leakFolder.id);
      }

      // 5) `{ outside }` skips inside rows without consuming the visible bound.
      const bigInside = await kernel.create({ parent_id: null, doc: { name: "BigInsideSkip", type: "atom.folder" } });
      const beyondOutside = await kernel.create({ parent_id: null, doc: { name: "BeyondOutside", type: "atom.folder" } });
      await viewer(bigInside, someone);
      await viewer(beyondOutside, someone);
      try {
        await kernel.transaction(async tx => {
          for (let i = 0; i < FIND_READS + 1; i++) {
            await tx.create({ parent_id: bigInside.id, doc: { name: `skipme-${i}`, type: "atom" } });
          }
          await tx.create({ parent_id: beyondOutside.id, doc: { name: "skipme-outside", type: "atom" } });
        });
        const out = await kernel.findAs(someone.id, "atom.get", "skipme", 20, undefined, undefined, "names", { outside: bigInside.id });
        expect(out.atoms.every(a => a.path[0] !== bigInside.id)).toBe(true);
        expect(out.atoms.map(a => a.name)).toEqual(["skipme-outside"]);
        expect(out.more).toBe(false);
      } finally {
        await kernel.remove(bigInside.id);
        await kernel.remove(beyondOutside.id);
      }
    } finally {
      await kernel.remove(otherDir.id);
      await kernel.remove(scopeDir.id);
      await kernel.remove(noteType.id);
    }
  }, 60_000);
});

describe("search counts only asker's places (SQLite)", () => {
  registerSearchPlacesTests({
    name: "sqlite",
    testFn: (title, fn, timeout) => test(title, fn, timeout),
    open: async openOpts => {
      const k = await Kernel.open(":memory:", openOpts);
      return { kernel: k, close: async () => k.close() };
    },
  });

  test("SR1 SR2 trimmed strip, classifyNameMatch, and matchNearInName match plain slow references", () => {
    const plainClassify = (name: string, qComp: string, qCompLen: number, accented: boolean) => {
      const key = accented ? fold(name) : stripFolded(fold(name));
      if (key === qComp) return "equal";
      if (key > qComp && key.startsWith(qComp)) return "begins";
      let prevBreak = false;
      for (let i = 0; i < key.length; ) {
        const cp = key.codePointAt(i)!;
        const ch = String.fromCodePoint(cp);
        const isBreak = WORD_BREAKS.has(ch);
        if (i > 0 && prevBreak && !isBreak && key.startsWith(qComp, i)) return "word";
        prevBreak = isBreak;
        i += cp > 0xffff ? 2 : 1;
      }
      if (qCompLen >= 3 && key.includes(qComp)) return "holds";
      return null;
    };
    const plainMatchNear = (name: string, qNearChars: readonly string[]) => {
      const mapped = mapText(name, true);
      for (const span of nameWordSpans(mapped.text)) {
        if (span.chars.length < NEAR_WORD_MIN || span.chars.length > NEAR_WORD_MAX) continue;
        if (isOneEdit(span.chars, qNearChars)) {
          const r = mapRange(mapped, span.start, span.end);
          return r === null ? [] : [r];
        }
      }
      return [];
    };
    const samples = [
      "",
      "simple-file.md",
      "Quarterly_Report-2026",
      "Işık Ölçümleri İSTANBUL",
      "café résumé naïve façade",
      "e\u0301clair a\u0300\u0301",
      "Ελληνικά αλφάβητο",
      "Привет ёлка йогурт",
      "straße æble øre",
      "日本語 東京 notes",
      "hello 🚀 rocket_launch.txt",
      "a\u0308b\u0301 c\u0327d\u0300",
      "אבג\u05b8ד",
      "α\u0301β\u0302γ\u0303",
    ];
    for (const s of samples) {
      expect(strip(s)).toBe(stripFolded(fold(s)));
    }
    const queries = ["file", "isik", "cafe", "café", "eclair", "yolka", "straße", "rock", "rcket", "quaterly", "caf", "notes"];
    for (const q of queries) {
      const accented = q === "café";
      const qComp = accented ? fold(q) : stripFolded(fold(q));
      const qLen = [...qComp].length;
      const qChars = [...stripFolded(fold(q))];
      for (const s of samples) {
        expect([q, s, classifyNameMatch(s, qComp, qLen, accented)]).toEqual([q, s, plainClassify(s, qComp, qLen, accented)]);
        if (qChars.length >= 4 && qChars.length <= 24) {
          expect([q, s, matchNearInName(s, qChars)]).toEqual([q, s, plainMatchNear(s, qChars)]);
        }
      }
    }
  });

  test("EXPLAIN QUERY PLAN: exported sqliteSearchSql queries never SCAN atom or a", async () => {
    const path = join(folder, "plan-search-places.db");
    const k = await Kernel.open(path);
    await k.close();
    const db = new Database(path, { readonly: true });
    try {
      const eq = sqliteSearchSql.nameKey(2, "alpha", true);
      const bg = sqliteSearchSql.nameKey(2, "alpha", false);
      const wd = sqliteSearchSql.nameKey(3, "alpha", false, "");
      const hl = sqliteSearchSql.holds(false, "alpha");
      const tx = sqliteSearchSql.text('"alpha"');
      const nr = sqliteSearchSql.near("lpha");
      const baseIn = { $roots: "[]", $ownExact: "", $lo: "a/", $hi: "a0", $outLo: "", $outHi: "", $n: 1001 };
      const plans: Array<[string, string, Record<string, string | number>]> = [
        ["countPlaces", sqliteSearchSql.countPlaces(), { $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $n: 20001 }],
        ["scanPlaces", sqliteSearchSql.scanPlaces(), { $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "" }],
        ["tierCount equal", sqliteSearchSql.tierCount(eq), { ...eq.bind, ...eq.start, $n: 50001 }],
        ["tierCut equal", sqliteSearchSql.tierCut(eq), { ...eq.bind, ...eq.start, $n: 50000 }],
        ["tierPage equal", sqliteSearchSql.tierPage(eq, false, true), { ...eq.bind, ...eq.start, ...baseIn, $cutKey: "alpha", $cut: "z" }],
        ["tierPage begins", sqliteSearchSql.tierPage(bg, false, true), { ...bg.bind, ...bg.start, ...baseIn, $cutKey: "alphz", $cut: "z" }],
        ["tierPage word", sqliteSearchSql.tierPage(wd, false, false), { ...wd.bind, ...wd.start, ...baseIn }],
        ["tierCount holds", sqliteSearchSql.tierCount(hl), { ...hl.bind, ...hl.start, $n: 50001 }],
        ["tierCut holds", sqliteSearchSql.tierCut(hl), { ...hl.bind, ...hl.start, $n: 50000 }],
        ["tierPage holds", sqliteSearchSql.tierPage(hl, false, true), { ...hl.bind, ...hl.start, ...baseIn, $cut: 100 }],
        ["tierPage text", sqliteSearchSql.tierPage(tx, false, true), { ...tx.bind, ...tx.start, ...baseIn, $cut: 100 }],
        ["tierPage near", sqliteSearchSql.tierPage(nr, false, true), { ...nr.bind, ...nr.start, ...baseIn, $cut: "z" }],
        ["tierPage spans equal", sqliteSearchSql.tierPage(eq, false, false, true), { ...eq.bind, ...eq.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001 }],
        ["tierPage spans equal cut", sqliteSearchSql.tierPage(eq, false, true, true), { ...eq.bind, ...eq.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001, $cutKey: "alpha", $cut: "z" }],
        ["tierPage spans begins", sqliteSearchSql.tierPage(bg, false, true, true), { ...bg.bind, ...bg.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001, $cutKey: "alphz", $cut: "z" }],
        ["tierPage spans word", sqliteSearchSql.tierPage(wd, false, false, true), { ...wd.bind, ...wd.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001 }],
        ["tierPage spans holds", sqliteSearchSql.tierPage(hl, false, true, true), { ...hl.bind, ...hl.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001, $cut: 100 }],
        ["tierPage spans text", sqliteSearchSql.tierPage(tx, false, true, true), { ...tx.bind, ...tx.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001, $cut: 100 }],
        ["tierPage spans near", sqliteSearchSql.tierPage(nr, false, true, true), { ...nr.bind, ...nr.start, $spans: JSON.stringify([["a", "a\u0001"], ["a/", "a0"]]), $outLo: "", $outHi: "", $n: 1001, $cut: "z" }],
      ];
      for (const [label, sql, params] of plans) {
        const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>;
        const details = rows.map(r => r.detail).join("\n");
        expect([label, /\bSCAN (atom|a)\b/.test(details)]).toEqual([label, false]);
      }
    } finally {
      db.close();
    }
  });
});

describe("SR14 multi-place findAs (SQLite)", () => {
  test("disjoint places, overlapping dedup, exact mode, under/outside, closed parent, shared SR11 bounds, >2000 roots direct road, outside invariance, and index road", async () => {
    const dbPath = join(folder, "sr14-places.db");
    const k = await Kernel.open(dbPath);
    try {
      const seed = await readSnapshot(join(import.meta.dir, "../../seed/system.yaml"));
      await loadSnapshot(asModel(k), seed);
      const users = (await k.byUrn("users"))!.id;
      const roles = (await k.byUrn("roles"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const permGet = (await k.byUrn("permission/atom.get"))!.id;
      const alice = (await k.create({ parent_id: users, doc: { name: "alice@sr14.test", type: "atom.user" } })).id;
      const reader = (await k.create({ parent_id: roles, doc: { name: "sr14-reader", type: "atom.role" } })).id;
      await k.create({ parent_id: reader, doc: { name: permGet, type: "atom.role.permission" } });
      const grantOn = async (atomId: string) => {
        const list = (await k.create({ parent_id: rbac, doc: { name: atomId, type: "atom.rbac" } })).id;
        await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });
      };

      const placeA = (await k.create({ parent_id: null, doc: { name: "SR14PlaceA", type: "atom.folder" } })).id;
      const placeASub = (await k.create({ parent_id: placeA, doc: { name: "SR14PlaceASub", type: "atom.folder" } })).id;
      const hitA = (await k.create({ parent_id: placeASub, doc: { name: "sr14needle A", type: "atom" } })).id;
      const closedSub = (await k.create({ parent_id: placeA, doc: { name: "SR14ClosedSub", type: "atom.folder" } })).id;
      await k.create({ parent_id: rbac, doc: { name: closedSub, type: "atom.rbac" } });
      const hiddenInA = (await k.create({ parent_id: closedSub, doc: { name: "sr14needle HiddenInA", type: "atom" } })).id;

      const closedParent = (await k.create({ parent_id: null, doc: { name: "SR14ClosedParent", type: "atom.folder" } })).id;
      await k.create({ parent_id: rbac, doc: { name: closedParent, type: "atom.rbac" } });
      const placeB = (await k.create({ parent_id: closedParent, doc: { name: "sr14needle PlaceB", type: "atom.folder" } })).id;
      const hitB = (await k.create({ parent_id: placeB, doc: { name: "sr14needle B", type: "atom" } })).id;

      const outside = (await k.create({ parent_id: null, doc: { name: "SR14Outside", type: "atom.folder" } })).id;
      await grantOn(placeA);
      await grantOn(placeB);
      await grantOn(outside);

      // Disjoint + overlapping dedup: [placeA, placeASub, placeB] collapses placeASub under placeA.
      const res = await withSearchBounds({ placesMost: 20 }, () =>
        k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeASub, placeB] }),
      );
      expect(res.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
      expect(res.atoms.map(a => a.id)).not.toContain(hiddenInA);

      // `exact: true`: matches only exact place atoms (never descendants), keeps both ancestor + descendant when both are named, and `under` returns empty.
      const exactRes = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB], exact: true });
      expect(exactRes.atoms.map(a => a.id)).toEqual([placeB]);
      const exactOverlap = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeB, hitB], exact: true });
      expect(exactOverlap.atoms.map(a => a.id).sort()).toEqual([hitB, placeB].sort());
      const exactUnder = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { under: placeB, places: [placeB], exact: true });
      expect(exactUnder).toEqual({ atoms: [], more: false });

      // `under` and `outside` intersected with `places`.
      const underA = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { under: placeA, places: [placeA, placeB] });
      expect(underA.atoms.map(a => a.id)).toEqual([hitA]);
      const outA = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { outside: placeA, places: [placeA, placeB] });
      expect(outA.atoms.map(a => a.id).sort()).toEqual([hitB, placeB].sort());
      const underOutside = await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { under: outside, places: [placeA, placeB] });
      expect(underOutside).toEqual({ atoms: [], more: false });

      // Input validation still runs when `places` is empty.
      await expect(k.findAs(alice, "atom.get", "", 20, undefined, undefined, "all", { places: [] })).rejects.toThrow(/1 to 100/);
      expect(await k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [] })).toEqual({ atoms: [], more: false });

      // Outside invariance within placesMost (20): adding 50 matching outside atoms changes neither results nor work count.
      const { result: before, work: wBefore } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 20 }, () =>
          k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
        ),
      );
      await k.transaction(async tx => {
        for (let i = 0; i < 50; i++) {
          await tx.create({ parent_id: outside, doc: { name: `sr14needle outside-${i}`, type: "atom" } });
        }
      });
      const { result: after, work: wAfter } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 20 }, () =>
          k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
        ),
      );
      expect(after.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
      expect(after.more).toBe(before.more);
      expect(wAfter.rowsRead).toBe(wBefore.rowsRead);
      expect(wAfter.statements).toBe(wBefore.statements);

      // > 2,000 closed roots: place-scoped query skips root enumeration and stays on the direct places road.
      await k.transaction(async tx => {
        for (let i = 0; i < 2005; i++) {
          await tx.create({ parent_id: null, doc: { name: `sr14-root-${i}`, type: "atom.folder" } });
        }
      });
      const { result: manyRootsRes, work: wManyRoots } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 20 }, () =>
          k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
        ),
      );
      expect(manyRootsRes.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
      expect(wManyRoots.rowsRead).toBe(wBefore.rowsRead);
      expect(wManyRoots.statements).toBe(wBefore.statements);

      // Shared SR11 placesMost bound across all places together (15 + 14 > 20 switches off direct scan; placesMost 40 keeps direct scan).
      await k.transaction(async tx => {
        for (let i = 0; i < 12; i++) {
          await tx.create({ parent_id: placeA, doc: { name: `fill-a-${i}`, type: "atom" } });
          await tx.create({ parent_id: placeB, doc: { name: `fill-b-${i}`, type: "atom" } });
        }
      });
      const { result: directShared, work: wDirectShared } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 40 }, () =>
          k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
        ),
      );
      const { result: sharedRes, work: wIdxShared } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 20 }, () =>
          k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
        ),
      );
      expect(directShared.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
      expect(sharedRes.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
      // `placesMost: 20` caps `countPlaces` at 21 and leaves the direct `scanPlaces` road (`placesMost: 40`).
      expect(wIdxShared.statements).not.toBe(wDirectShared.statements);
      expect(wIdxShared.rowsRead).toBeLessThan(wDirectShared.rowsRead);

      // Index road (`placesMost: 0`): multi-place `tierPage(..., bySpans = true)` finds hits across both nested places.
      const idxRes = await withSearchBounds({ placesMost: 0 }, () =>
        k.findAs(alice, "atom.get", "sr14needle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
      );
      expect(idxRes.atoms.length).toBe(3);
      expect(idxRes.atoms.every(a => a.path.includes(placeA) || a.path.includes(placeB))).toBe(true);
    } finally {
      await k.close();
    }
  });

  test("SR15 strict filters: parseStrictIsoTimestamp, exact type, ID_NAMED_TYPES, ms boundary, no limit crowding, real index road, and LIST_LOOK_AT_MOST Option A", async () => {
    const { parseStrictIsoTimestamp } = await import("./search-rank");
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56Z")).toBe("2026-03-01T12:34:56.000Z");
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56.1Z")).toBe("2026-03-01T12:34:56.100Z");
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56.12Z")).toBe("2026-03-01T12:34:56.120Z");
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56.123Z")).toBe("2026-03-01T12:34:56.123Z");
    expect(parseStrictIsoTimestamp("2026-03-01T14:34:56.123+02:00")).toBe("2026-03-01T12:34:56.123Z");
    expect(parseStrictIsoTimestamp("2024-02-29T23:59:59Z")).toBe("2024-02-29T23:59:59.000Z");
    expect(parseStrictIsoTimestamp("0000-01-01T00:00:00Z")).toBe("0000-01-01T00:00:00.000Z");
    expect(parseStrictIsoTimestamp("9999-12-31T23:59:59.999Z")).toBe("9999-12-31T23:59:59.999Z");
    expect(parseStrictIsoTimestamp("2026-02-29T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestamp("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56.1234Z")).toBeNull();
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56+24:00")).toBeNull();
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56+00:60")).toBeNull();
    expect(parseStrictIsoTimestamp("2026-03-01T12:34:56")).toBeNull();
    expect(parseStrictIsoTimestamp("0000-01-01T00:00:00+01:00")).toBeNull();
    expect(parseStrictIsoTimestamp("9999-12-31T23:59:59-01:00")).toBeNull();
    expect(parseStrictIsoTimestamp("0050-06-15T12:00:00Z")).toBe("0050-06-15T12:00:00.000Z");

    const file = join(folder, "sr15-filters.sqlite");
    const k = await Kernel.open(file, { durability: "normal" });
    try {
      const seed = await readSnapshot(join(import.meta.dir, "../../seed/system.yaml"));
      await loadSnapshot(asModel(k), seed);
      const users = (await k.byUrn("users"))!.id;
      const roles = (await k.byUrn("roles"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const permGet = (await k.byUrn("permission/atom.get"))!.id;
      const types = (await k.byUrn("types"))!.id;
      const alice = (await k.create({ parent_id: users, doc: { name: "alice@sr15.test", type: "atom.user" } })).id;
      const reader = (await k.create({ parent_id: roles, doc: { name: "sr15-reader", type: "atom.role" } })).id;
      await k.create({ parent_id: reader, doc: { name: permGet, type: "atom.role.permission" } });
      await k.create({ parent_id: types, doc: { name: "sr15.base", type: "atom.type" } });
      await k.create({ parent_id: types, doc: { name: "sr15.sub", type: "atom.type", extends: "sr15.base" } });

      const top = (await k.create({ parent_id: null, doc: { name: "SR15Top", type: "atom.folder" } })).id;
      const sub = (await k.create({ parent_id: top, doc: { name: "SR15Sub", type: "atom.folder" } })).id;
      const list = (await k.create({ parent_id: rbac, doc: { name: top, type: "atom.rbac" } })).id;
      await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });

      const tBefore = "2026-06-01T12:00:00.499Z";
      const tExact = "2026-06-01T12:00:00.500Z";
      const tAfter = "2026-06-01T12:00:00.501Z";
      await k.create({
        parent_id: types,
        doc: { name: "sr15.doc", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
      });
      const keepExact = (await k.create({ parent_id: sub, doc: { name: "sr15filter z-exact", type: "sr15.base" } })).id;
      const keepAfter = (await k.create({ parent_id: sub, doc: { name: "sr15filter z-after", type: "sr15.base" } })).id;
      const oldBase = (await k.create({ parent_id: sub, doc: { name: "sr15filter old", type: "sr15.base" } })).id;
      const subType = (await k.create({ parent_id: sub, doc: { name: "sr15filter sub", type: "sr15.sub" } })).id;
      const textHit = (await k.create({ parent_id: sub, doc: { name: "prose note", type: "sr15.doc", body: "sr15textneedle" } })).id;
      const textWrongType = (await k.create({ parent_id: sub, doc: { name: "sr15textneedle name", type: "atom" } })).id;
      const crowded: string[] = [];
      await k.transaction(async tx => {
        for (let i = 0; i < 8; i++) {
          crowded.push((await tx.create({ parent_id: sub, doc: { name: `sr15filter ${i}`, type: "atom" } })).id);
        }
      });
      await k.close();

      // Stamp exact millisecond `updated_at` values directly for boundary testing.
      const db = new Database(file);
      try {
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tBefore, oldBase]);
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tExact, keepExact]);
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tAfter, keepAfter]);
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tAfter, subType]);
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tAfter, textHit]);
        db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tAfter, textWrongType]);
        for (const id of crowded) db.run("UPDATE atom SET updated_at = ? WHERE id = ?", [tAfter, id]);
      } finally {
        db.close();
      }

      const k2 = await Kernel.open(file, { durability: "normal" });
      try {
        // Invalid filter inputs rejected cleanly.
        await expect(k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", undefined, { type: "" })).rejects.toThrow(/type/);
        await expect(k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", undefined, { type: "bad\ntype" })).rejects.toThrow(/type/);
        await expect(k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", undefined, { updatedSince: "2026-02-30T00:00:00Z" })).rejects.toThrow(/updated_since/);

        // ID-named built-in type returns empty (same as unknown type).
        expect(await k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", undefined, { type: "atom.rbac" })).toEqual({ atoms: [], more: false });
        expect(await k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", undefined, { type: "no.such.type" })).toEqual({ atoms: [], more: false });

        // `exact: true` place-scoped `under` on own readable place returns empty.
        expect(await k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", { under: top, places: [top], exact: true }, { type: "sr15.base" })).toEqual({ atoms: [], more: false });

        // Exact type (no subtypes), exact millisecond boundary, and no limit crowding on direct + Fast Path A roads.
        for (const [label, placesMost, place] of [
          ["direct", 200, { under: top, places: [top] }],
          ["fast-path-a", 1, { under: top }],
        ] as const) {
          const res = await withSearchBounds({ placesMost }, () =>
            k2.findAs(alice, "atom.get", "sr15filter", 2, undefined, undefined, "all", place, {
              type: "sr15.base",
              updatedSince: tExact,
            }),
          );
          expect(res.atoms.map(a => a.id).sort(), label).toEqual([keepExact, keepAfter].sort());
          expect(res.more, label).toBe(false);
        }

        // Strict `tAfter` excludes `keepExact` by 1 ms.
        const afterOnly = await k2.findAs(alice, "atom.get", "sr15filter", 10, undefined, undefined, "all", { under: top }, {
          type: "sr15.base",
          updatedSince: tAfter,
        });
        expect(afterOnly.atoms.map(a => a.id)).toEqual([keepAfter]);

        // Text and near tiers respect `type` and `updatedSince`.
        const textRes = await k2.findAs(alice, "atom.get", "sr15textneedle", 10, undefined, undefined, "text", { under: top }, {
          type: "sr15.doc",
          updatedSince: tExact,
        });
        expect(textRes.atoms.map(a => a.id)).toEqual([textHit]);
        const nearRes = await k2.findAs(alice, "atom.get", "sr15fliter", 10, undefined, undefined, "names", { under: top }, {
          type: "sr15.base",
          updatedSince: tExact,
        });
        expect(nearRes.atoms.map(a => a.id).sort()).toEqual([keepExact, keepAfter].sort());

        // Real index-road test (> 1,000 visible matching atoms so Fast Path A truncates and `tierPage` paginates past PAGE_OF).
        await k2.transaction(async tx => {
          for (let i = 0; i < 1005; i++) {
            await tx.create({ parent_id: sub, doc: { name: `sr15filter ${String(i).padStart(4, "0")}`, type: "atom" } });
          }
        });
        const idxRes = await withSearchBounds({ placesMost: 0 }, () =>
          k2.findAs(alice, "atom.get", "sr15filter", 2, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15.base",
            updatedSince: tExact,
          }),
        );
        expect(idxRes.atoms.map(a => a.id).sort()).toEqual([keepExact, keepAfter].sort());
        expect(idxRes.more).toBe(false);

        // SR12 Option A: on the index road, 2,005 closed atoms of type "atom" hit LIST_LOOK_AT_MOST BEFORE filtering by "sr15.base".
        const closedHost = (await k2.create({ parent_id: null, doc: { name: "SR15ClosedHost", type: "atom.folder" } })).id;
        const closedHostList = (await k2.create({ parent_id: rbac, doc: { name: closedHost, type: "atom.rbac" } })).id;
        await k2.create({ parent_id: closedHostList, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });
        await k2.transaction(async tx => {
          for (let i = 0; i < 2005; i++) {
            const c = (await tx.create({ parent_id: closedHost, doc: { name: `sr15closed ${String(i).padStart(4, "0")}`, type: "atom" } })).id;
            await tx.create({ parent_id: rbac, doc: { name: c, type: "atom.rbac" } });
          }
          await tx.create({ parent_id: closedHost, doc: { name: "sr15closed z-visible", type: "sr15.base" } });
        });
        const optARes = await withSearchBounds({ placesMost: 0 }, () =>
          k2.findAs(alice, "atom.get", "sr15closed", 10, undefined, undefined, "all", { under: closedHost, places: [closedHost] }, {
            type: "sr15.base",
          }),
        );
        expect(optARes.atoms).toEqual([]);
        expect(optARes.more).toBe(true);

        // SR11, SR15: `filteredOutMost` caps visible rows failing the filter on both direct and index roads:
        // early match met before the bound is returned with `more: true`; cap above all failing rows returns all matches with `more: false`.
        const keepEarly = (await k2.create({ parent_id: sub, doc: { name: "sr15filter", type: "sr15.base" } })).id;
        // Failing rows matching "sr15filter" under `top`: 1005 + 8 ("atom") + 1 ("sr15.sub") + 1 (oldBase) = 1015.
        const foDirect = await withSearchBounds({ placesMost: 2000, filteredOutMost: 5 }, () =>
          k2.findAs(alice, "atom.get", "sr15filter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15.base",
            updatedSince: tExact,
          }),
        );
        expect(foDirect.more).toBe(true);
        expect(foDirect.atoms.map(a => a.id)).toEqual([keepEarly]);
        const foDirectAll = await withSearchBounds({ placesMost: 2000, filteredOutMost: 1016 }, () =>
          k2.findAs(alice, "atom.get", "sr15filter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15.base",
            updatedSince: tExact,
          }),
        );
        expect(foDirectAll.more).toBe(false);
        expect(foDirectAll.atoms.map(a => a.id).sort()).toEqual([keepEarly, keepExact, keepAfter].sort());
        const foIndex = await withSearchBounds({ placesMost: 0, filteredOutMost: 5 }, () =>
          k2.findAs(alice, "atom.get", "sr15filter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15.base",
            updatedSince: tExact,
          }),
        );
        expect(foIndex.more).toBe(true);
        expect(foIndex.atoms.map(a => a.id)).toEqual([keepEarly]);
        const foIndexAll = await withSearchBounds({ placesMost: 0, filteredOutMost: 1016 }, () =>
          k2.findAs(alice, "atom.get", "sr15filter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15.base",
            updatedSince: tExact,
          }),
        );
        expect(foIndexAll.more).toBe(false);
        expect(foIndexAll.atoms.map(a => a.id).sort()).toEqual([keepEarly, keepExact, keepAfter].sort());
      } finally {
        await k2.close();
      }
    } finally {
      rmSync(file, { force: true });
    }
  });

  test("SR16: 5-band order, own-dir weak band vs elsewhere heading phrase, doc/byte caps, shared first_in budget, and hidden invariance", async () => {
    const file = join(folder, "sr16-ranking.sqlite");
    const k = await Kernel.open(file, { unindexed: UNINDEXED });
    try {
      await loadSnapshot(asModel(k), await readSnapshot(join(import.meta.dir, "..", "..", "seed", "system.yaml")));
      const urn = async (name: string) => (await k.byUrn(name))!.id;
      const alice = (await k.create({ parent_id: await urn("users"), doc: { name: "alice-sr16@example.com", type: "atom.user" } })).id;
      const bob = (await k.create({ parent_id: await urn("users"), doc: { name: "bob-sr16@example.com", type: "atom.user" } })).id;
      const ownDir = (await k.create({ parent_id: await urn("userdirs"), doc: { name: alice, type: "atom.user.directory" } })).id;
      const shared = (await k.create({ parent_id: null, doc: { name: "sr16-shared", type: "atom.folder" } })).id;
      const hiddenDir = (await k.create({ parent_id: null, doc: { name: "sr16-hidden", type: "atom.folder" } })).id;
      const role = (await k.create({ parent_id: await urn("roles"), doc: { name: "sr16-reader", type: "atom.role" } })).id;
      await k.create({ parent_id: role, doc: { name: await urn("permission/atom.get"), type: "atom.role.permission" } });
      await k.create({ parent_id: role, doc: { name: await urn("permission/atom.list"), type: "atom.role.permission" } });
      for (const target of [ownDir, shared]) {
        const list = (await k.create({ parent_id: await urn("rbac"), doc: { name: target, type: "atom.rbac" } })).id;
        await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: role } });
      }
      const hiddenList = (await k.create({ parent_id: await urn("rbac"), doc: { name: hiddenDir, type: "atom.rbac" } })).id;
      await k.create({ parent_id: hiddenList, doc: { name: bob, type: "atom.rbac.user", role_id: role } });

      const md = (parent: string, name: string, text: string) =>
        k.create({
          parent_id: parent,
          doc: {
            name,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });
      const tick = async () => { await Bun.sleep(2); };
      const far = "pad ".repeat(14);

      // 1. All 5 bands override recency: oldest is band 0, newest is band 4.
      const b0 = (await md(shared, "b0.md", "## Velvet Sonar\n\nBody.")).id;
      await tick();
      const b1 = (await md(shared, "b1.md", "## Sonar Notes for Velvet\n\nBody.")).id;
      await tick();
      const b2 = (await md(shared, "b2.md", "Paragraph mentioning velvet sonar inline.")).id;
      await tick();
      const b3 = (await md(shared, "b3.md", "velvet one two three sonar.")).id;
      await tick();
      const b4 = (await md(shared, "b4.md", `velvet ${far} sonar.`)).id;

      const bandsRes = await k.findAs(alice, "atom.get", "velvet sonar", 10, undefined, ownDir, "text");
      expect(bandsRes.atoms.map(a => a.id)).toEqual([b0, b1, b2, b3, b4]);

      // 2. SR3 own directory + weak band (4) beats elsewhere + phrase in heading (0).
      const ownWeak = (await md(ownDir, "own-weak.md", `velvet ${far} sonar.`)).id;
      const ownRes = await k.findAs(alice, "atom.get", "velvet sonar", 10, undefined, ownDir, "text");
      expect(ownRes.atoms.map(a => a.id)).toEqual([ownWeak, b0, b1, b2, b3, b4]);

      // 3. rankDocsMost cap: scored prefix reordered by band, unscored tail in recency order.
      const cap1 = (await md(shared, "c1.md", "## Copper Gyro\n\nBody.")).id;
      await tick();
      const cap2 = (await md(shared, "c2.md", `copper ${far} gyro.`)).id;
      await tick();
      const cap3 = (await md(shared, "c3.md", "## Copper Gyro\n\nNewer heading.")).id;
      await tick();
      const cap4 = (await md(shared, "c4.md", `copper ${far} gyro newer.`)).id;
      // With rankDocsMost: 2, only newest 2 (cap4=band4, cap3=band0) are scored -> [cap3, cap4],
      // then unscored tail (cap2, cap1) follows in recency order!
      const capped = await withSearchBounds({ rankDocsMost: 2 }, () =>
        k.findAs(alice, "atom.get", "copper gyro", 10, undefined, ownDir, "text"),
      );
      expect(capped.atoms.map(a => a.id)).toEqual([cap3, cap4, cap2, cap1]);
      expect(capped.more).toBe(false);
      // Same rankDocsMost: 2 check on the index road (`placesMost: 0`).
      const cappedIdx = await withSearchBounds({ placesMost: 0, rankDocsMost: 2 }, () =>
        k.findAs(alice, "atom.get", "copper gyro", 10, undefined, ownDir, "text"),
      );
      expect(cappedIdx.atoms.map(a => a.id)).toEqual([cap3, cap4, cap2, cap1]);
      expect(cappedIdx.more).toBe(false);

      // 4. rankBytesMost stops immediately at the first oversized candidate (never skips to score smaller ones).
      const sOld = (await md(shared, "s-old.md", "## Amber Plume\n\nSmall heading.")).id;
      await tick();
      const sMid = (await md(shared, "s-mid.md", `amber ${far} plume ${"x".repeat(4000)}`)).id;
      await tick();
      const sNew = (await md(shared, "s-new.md", `amber ${far} plume.`)).id;
      const smallBytes = Buffer.byteLength(JSON.stringify((await k.get(sNew))!.doc), "utf8");
      const byteCapped = await withSearchBounds({ rankBytesMost: smallBytes + 10 }, () =>
        k.findAs(alice, "atom.get", "amber plume", 10, undefined, ownDir, "text"),
      );
      // sNew fits (scored band 4), sMid exceeds remaining bytes -> STOP (sOld is NOT scored).
      expect(byteCapped.atoms.map(a => a.id)).toEqual([sNew, sMid, sOld]);

      // 5. Shared rankBudget across first_in (`under` + `outside`): never doubles budget.
      const sub = (await k.create({ parent_id: shared, doc: { name: "sr16-sub", type: "atom.folder" } })).id;
      await md(sub, "in-1.md", "## Mica Valve\n\nInside.");
      await tick();
      const outOld = (await md(shared, "out-old.md", "## Mica Valve\n\nOutside old heading.")).id;
      await tick();
      const outNew = (await md(shared, "out-new.md", `mica ${far} valve.`)).id;
      const budget = { docsLeft: 1, bytesLeft: 1024 * 1024 };
      const insideRes = await k.findAs(alice, "atom.get", "mica valve", 10, undefined, ownDir, "text", { under: sub }, { rankBudget: budget });
      expect(insideRes.atoms).toHaveLength(1);
      expect(budget.docsLeft).toBe(0);
      const outsideRes = await k.findAs(alice, "atom.get", "mica valve", 10, undefined, ownDir, "text", { outside: sub }, { rankBudget: budget });
      // Budget exhausted by part 1 -> part 2 stays in recency order [outNew, outOld].
      expect(outsideRes.atoms.map(a => a.id)).toEqual([outNew, outOld]);

      // 6. Hidden-atom invariance of order and `more` within PLACES_MOST.
      const before = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
      const hid = (await md(hiddenDir, "hid-velvet.md", "# Velvet Sonar\n\nHidden heading.")).id;
      const withHid = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
      await k.remove(hid);
      const after = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
      expect(withHid.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
      expect(withHid.more).toBe(before.more);
      expect(after.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
      expect(after.more).toBe(before.more);
    } finally {
      await k.close();
      rmSync(file, { force: true });
    }
  });
});

describe("SR2 (E1): multi-word 1-edit name typos on existing name_del", () => {
  test("matches multi-word queries with exactly one edited word (4..24 cp) across places and index roads with exact matched ranges and strict rejections", async () => {
    const file = join(folder, "e1-multiword.sqlite");
    const k = await Kernel.open(file);
    try {
      const seed = await readSnapshot(join(import.meta.dir, "../../seed/system.yaml"));
      await loadSnapshot(asModel(k), seed);
      const users = (await k.byUrn("users"))!;
      const alice = (await k.create({ parent_id: users.id, doc: { name: "alice@e1.test", type: "atom.user" } })).id;
      const shared = (await k.create({ parent_id: null, doc: { name: "e1-shared", type: "atom.folder" } })).id;
      const role = (await reader(k)).id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const list = (await k.create({ parent_id: rbac, doc: { name: shared, type: "atom.rbac" } })).id;
      await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: role } });

      const len25 = "abcdefghijklmnopqrstuvwxy"; // exactly 25 code points
      const docSqlite = (await k.create({ parent_id: shared, doc: { name: "SQLite WAL Concurrency Guide", type: "atom" } })).id;
      const docGo = (await k.create({ parent_id: shared, doc: { name: "Go Compression Spec", type: "atom" } })).id;
      const docOps = (await k.create({ parent_id: shared, doc: { name: "Ops Playbook Guide", type: "atom" } })).id;
      const docLen25 = (await k.create({ parent_id: shared, doc: { name: `${len25} Backup Plan`, type: "atom" } })).id;
      const docCafe = (await k.create({ parent_id: shared, doc: { name: "Café Schedule Notes", type: "atom" } })).id;
      const docOrder = (await k.create({ parent_id: shared, doc: { name: "Alpha Beta", type: "atom" } })).id;
      const docSingleDup = (await k.create({ parent_id: shared, doc: { name: "Zeta", type: "atom" } })).id;
      const docLen3 = (await k.create({ parent_id: shared, doc: { name: "Foo Barz", type: "atom" } })).id;

      const checkBothRoads = async (
        q: string,
        expectIds: string[],
        expectPieces?: string[],
        within: "all" | "names" | "text" = "all",
        expectFound: "near" | "name" = "near",
      ) => {
        const direct = await k.findAs(alice, "atom.get", q, 20, undefined, undefined, within);
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          k.findAs(alice, "atom.get", q, 20, undefined, undefined, within),
        );
        expect([q, "direct", direct.atoms.map(a => a.id)]).toEqual([q, "direct", expectIds]);
        expect([q, "index", index.atoms.map(a => a.id)]).toEqual([q, "index", expectIds]);
        if (expectPieces !== undefined && direct.atoms.length === 1) {
          const hit = direct.atoms[0]!;
          expect(hit.found).toBe(expectFound);
          expect(hit.matched.map(([s, e]) => hit.name.slice(s, e))).toEqual(expectPieces);
        }
      };

      // 2-word & 3-word 1-edit matches with exact + edited UTF-16 ranges.
      await checkBothRoads("sqlite concurrncy", [docSqlite], ["SQLite", "Concurrency"]);
      await checkBothRoads("go compresion", [docGo], ["Go", "Compression"]);
      await checkBothRoads("ops playbok guide", [docOps], ["Ops", "Playbook", "Guide"]);
      // Len-25 word stays exact while editable word has 1 edit.
      await checkBothRoads(`${len25} backp`, [docLen25], [len25, "Backup"]);
      // Accented query strips accents for near tier.
      await checkBothRoads("café schedle", [docCafe], ["Café", "Schedule"]);

      // Strict rejections:
      // 1) 2 edited words
      await checkBothRoads("sqlit concurrncy", []);
      // 2) 2 edits in 1 word
      await checkBothRoads("sqlite concurrcy", []);
      // 3) SR1: 0-edit out-of-order exact words match in the fifth name tier (`found: "name"`, never `"near"`)
      await checkBothRoads("beta alpha", [docOrder], ["Alpha", "Beta"], "all", "name");
      // 4) len-3 word typo (len 3 is exact-only)
      await checkBothRoads("fop barz", []);
      // 5) duplicate query word against single name word
      await checkBothRoads("zeta zeta", []);
      // 6) `in: "text"` skips near tier
      await checkBothRoads("sqlite concurrncy", [], undefined, "text");

      // Sanity: exact targets still unused/present
      expect([docOrder, docSingleDup, docLen3].every(id => typeof id === "string")).toBe(true);
    } finally {
      await k.close();
      rmSync(file, { force: true });
    }
  });

  test("SR17: English word forms stay within SR16 budget, respect exact-first order, and keep in:names untouched", async () => {
    const file = join(folder, "e2-english-forms.sqlite");
    const k = await Kernel.open(file);
    try {
      const seed = await readSnapshot(join(import.meta.dir, "../../seed/system.yaml"));
      await loadSnapshot(asModel(k), seed);
      const users = (await k.byUrn("users"))!;
      const alice = (await k.create({ parent_id: users.id, doc: { name: "alice@e2.test", type: "atom.user" } })).id;
      const shared = (await k.create({ parent_id: null, doc: { name: "e2-shared", type: "atom.folder" } })).id;
      const role = (await reader(k)).id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const list = (await k.create({ parent_id: rbac, doc: { name: shared, type: "atom.rbac" } })).id;
      await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: role } });

      const md = (nameStr: string, text: string) =>
        k.create({
          parent_id: shared,
          doc: {
            name: nameStr,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });

      const exactDoc = (await md("e2-exact.md", "Deploying guide.")).id;
      const formDoc = (await md("e2-form.md", "## Deployments\n\nRollout notes.")).id;
      const mixedDoc = (await md("e2-mixed.md", "Automated deployment with mapTextRange helper.")).id;

      // SR6, SR16, SR17: heading form (band 0) beats body exact (band 2); same-band exact beats form.
      const res = await k.findAs(alice, "atom.get", "deploying", 10, undefined, undefined, "text");
      expect(res.atoms.map(a => a.id)).toEqual([formDoc, exactDoc, mixedDoc]);
      expect(res.atoms.every(a => a.found === "text")).toBe(true);

      // Mixed query (English word + camelCase identifier) matches derived English form and exact identifier.
      const mix = await k.findAs(alice, "atom.get", "deploying mapTextRange", 10, undefined, undefined, "text");
      expect(mix.atoms.map(a => a.id)).toEqual([mixedDoc]);

      // in: "names" does not apply English word-form expansion.
      const namesOnly = await k.findAs(alice, "atom.get", "deploying", 10, undefined, undefined, "names");
      expect(namesOnly.atoms).toEqual([]);
    } finally {
      await k.close();
      rmSync(file, { force: true });
    }
  });
});

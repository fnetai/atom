// SR4, SR5, SR7, SR12 (the-search.md): searchable type paths, 64 KiB UTF-8 text extraction,
// kernel-maintained FTS5 word index, savepoint safety, post-commit chunked sweeps across
// > 1,000 atoms with concurrent writes and secret-folder guards, word/prefix/operator query
// semantics, last-written-first ordering, and zero hidden-atom ordering leaks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom } from "../../contract/model";
import { loadSnapshot, readSnapshot, type Snapshot } from "../../contract/snapshot";
import { asModel, Kernel } from "./kernel";
import { cutUtf8, extractText, TEXT_LIMIT } from "./text";

const folder = mkdtempSync(join(tmpdir(), "atom-text-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const seedFile = join(import.meta.dir, "..", "..", "seed", "system.yaml");

const codeOf = (work: () => unknown): string => {
  try {
    work();
    return "nothing";
  } catch (error) {
    return error instanceof AtomError ? error.code : String(error);
  }
};

/** Waits deterministically until Date.now() advances past `iso` so timestamps never tie under CI jitter. */
async function afterTime(iso: string): Promise<void> {
  const target = Date.parse(iso);
  while (Date.now() <= target) await Bun.sleep(1);
}

function reader(k: Kernel): Atom {
  const made = k.child(k.byUrn("roles")!.id, "text-finder");
  if (made) return made;
  const role = k.create({ parent_id: k.byUrn("roles")!.id, doc: { name: "text-finder", type: "atom.role" } });
  k.create({ parent_id: role.id, doc: { name: k.byUrn("permission/atom.get")!.id, type: "atom.role.permission" } });
  return role;
}

function grant(k: Kernel, place: Atom, ...users: Atom[]): void {
  const lists = k.byUrn("rbac")!;
  const list = k.child(lists.id, place.id) ?? k.create({ parent_id: lists.id, doc: { name: place.id, type: "atom.rbac" } });
  for (const user of users) k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: reader(k).id } });
}

describe("kernel: searchable text index and sweeps (SR4, SR5, SR7, SR12)", () => {
  let kernel: Kernel;
  let storeFile: string;
  let root: Atom;
  let alice: Atom;
  let work: Atom;
  let hidden: Atom;

  beforeAll(async () => {
    storeFile = join(folder, "text.sqlite");
    kernel = Kernel.open(storeFile, { unindexed: ["sessions", "vault", "secret-box"] });
    await loadSnapshot(asModel(kernel), await readSnapshot(seedFile));
    root = kernel.byUrn("user/root")!;
    alice = kernel.create({ parent_id: kernel.byUrn("users")!.id, doc: { name: "alice", type: "atom.user" } });
    work = kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } });
    hidden = kernel.create({ parent_id: null, doc: { name: "hidden", type: "atom.folder" } });
    grant(kernel, work, alice, root);
    grant(kernel, hidden, root);
  });

  afterAll(() => kernel.close());

  test("SR4 a type's search paths and its parent's in chain order (string & list), and 64 KiB cut at a UTF-8 character boundary", () => {
    const types = kernel.byUrn("types")!;
    const baseType = kernel.create({
      parent_id: types.id,
      doc: {
        name: "base.doc",
        type: "atom.type",
        paths: [
          { name: "summary", type: "string", optional: true, search: true },
          { name: "tags", type: "list", optional: true, search: true },
          { name: "secretCode", type: "string", optional: true },
        ],
      },
    });
    const childType = kernel.create({
      parent_id: types.id,
      doc: {
        name: "child.doc",
        type: "atom.type",
        extends: "base.doc",
        paths: [
          { name: "meta.headline", type: "string", optional: true, search: true },
          { name: "body", type: "string", optional: true, search: true },
        ],
      },
    });

    const paths = kernel.searchPathsOf("child.doc");
    expect(paths.map(p => p.name)).toEqual(["meta.headline", "body", "summary", "tags"]);

    const extracted = extractText(
      {
        name: "x",
        type: "child.doc",
        meta: { headline: "Headline One" },
        body: "Body Two",
        summary: "Summary Three",
        tags: ["alpha", 42, "beta"],
        secretCode: "NEVERINDEX",
      },
      paths,
    );
    expect(extracted).toBe("Headline One\n\nBody Two\n\nSummary Three\n\nalpha\nbeta");

    // 64 KiB UTF-8 cut at a character boundary (4-byte emoji straddling 65536 bytes).
    const prefix = "a".repeat(TEXT_LIMIT - 2);
    const straddling = `${prefix}🎉tailword`;
    const cut = cutUtf8(straddling);
    expect(Buffer.byteLength(cut, "utf8")).toBe(TEXT_LIMIT - 2);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.endsWith("a")).toBe(true);

    const bigAtom = kernel.create({
      parent_id: work.id,
      doc: { name: "big-note", type: "child.doc", body: `firstmarker ${"b".repeat(TEXT_LIMIT)} afterlimitmarker` },
    });
    expect(kernel.findAs(alice.id, "atom.get", "firstmarker", 20, undefined, undefined, "text").atoms.map(a => a.id)).toEqual([bigAtom.id]);
    expect(kernel.findAs(alice.id, "atom.get", "afterlimitmarker", 20, undefined, undefined, "text").atoms).toEqual([]);

    // Non-search path is never indexed; list strings and nested paths are indexed.
    const docAtom = kernel.create({
      parent_id: work.id,
      doc: { name: "doc-one", type: "child.doc", meta: { headline: "zephyr" }, body: "café", summary: "meadow", tags: ["orchid", "fern"], secretCode: "topsecretcode" },
    });
    for (const word of ["zephyr", "cafe", "café", "meadow", "orchid", "fern"]) {
      expect(kernel.findAs(alice.id, "atom.get", word, 20, undefined, undefined, "text").atoms.map(a => a.id)).toEqual([docAtom.id]);
    }
    expect(kernel.findAs(alice.id, "atom.get", "topsecretcode", 20, undefined, undefined, "text").atoms).toEqual([]);

    kernel.remove(bigAtom.id);
    kernel.remove(docAtom.id);
    kernel.remove(childType.id);
    kernel.remove(baseType.id);
  });

  test("SR5 written, changed, emptied, removed, snapshot-loaded, secret-folder-excluded, and savepoint-safe; Devanagari and Thai words kept whole", async () => {
    const types = kernel.byUrn("types")!;
    const noteType = kernel.create({
      parent_id: types.id,
      doc: { name: "journal", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });

    // Created, updated, emptied, removed
    const a = kernel.create({ parent_id: work.id, doc: { name: "entry-1", type: "journal", body: "copper lantern" } });
    expect(kernel.findAs(alice.id, "atom.get", "copper", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([a.id]);
    kernel.update(a.id, { doc: { name: "entry-1", type: "journal", body: "silver compass" } });
    expect(kernel.findAs(alice.id, "atom.get", "copper", 20, undefined, undefined, "text").atoms).toEqual([]);
    expect(kernel.findAs(alice.id, "atom.get", "silver", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([a.id]);
    // Write that leaves no text removes row from atom_text / atom_text_row
    kernel.update(a.id, { doc: { name: "entry-1", type: "journal", body: "" } });
    expect(kernel.findAs(alice.id, "atom.get", "silver", 20, undefined, undefined, "text").atoms).toEqual([]);
    const dbCheck = new Database(storeFile, { readonly: true });
    try {
      expect(dbCheck.query("select count(*) as n from atom_text_row where id = ?").get(a.id)).toEqual({ n: 0 });
    } finally {
      dbCheck.close();
    }
    kernel.remove(a.id);

    // Snapshot write indexes text too (fresh store loaded via loadSnapshot)
    const snapKernel = Kernel.open(":memory:");
    try {
      const baseSeed = await readSnapshot(seedFile);
      const typesAtom = baseSeed.atoms.find(x => x.urn === "types")!;
      const extendedSnap: Snapshot = {
        version: baseSeed.version,
        atoms: [
          ...baseSeed.atoms,
          { id: "t-snap-journal", parent_id: typesAtom.id, doc: { name: "snap.journal", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] }, config: null, urn: null, dependsOn: [typesAtom.id], deferredDependsOn: [] },
          { id: "s-root", parent_id: null, doc: { name: "snap-root", type: "atom.folder" }, config: null, urn: null, dependsOn: [], deferredDependsOn: [] },
          { id: "s-entry", parent_id: "s-root", doc: { name: "snap-entry", type: "snap.journal", body: "snapshot quartz" }, config: null, urn: null, dependsOn: ["s-root", "t-snap-journal"], deferredDependsOn: [] },
        ],
      };
      await loadSnapshot(asModel(snapKernel), extendedSnap);
      const snapRoot = snapKernel.child(null, "snap-root")!;
      const snapAdmin = snapKernel.byUrn("user/root")!;
      grant(snapKernel, snapRoot, snapAdmin);
      expect(snapKernel.findAs(snapAdmin.id, "atom.get", "quartz", 20, undefined, undefined, "text").atoms.map(x => x.name)).toEqual(["snap-entry"]);
    } finally {
      snapKernel.close();
    }

    // Secret folder: nothing at or below it has text, including simultaneous rename + secret-URN toggle (0 orphans!)
    const inSessions = kernel.create({ parent_id: kernel.byUrn("sessions")!.id, doc: { name: "sess-note", type: "journal", body: "secretwordxyz" } });
    expect(kernel.findAs(root.id, "atom.get", "secretwordxyz", 20, undefined, undefined, "text").atoms).toEqual([]);
    const toggleFolder = kernel.create({ parent_id: work.id, doc: { name: "toggle-dir", type: "atom.folder" } });
    const underToggle = kernel.create({ parent_id: toggleFolder.id, doc: { name: "toggle-note", type: "journal", body: "togglewordabc" } });
    expect(kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([underToggle.id]);
    // Simultaneous rename + secret-folder URN assignment leaves zero orphaned keys of the old name
    kernel.update(toggleFolder.id, { doc: { name: "toggle-dir-renamed", type: "atom.folder" }, urn: "secret-box" });
    expect(kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text").atoms).toEqual([]);
    expect(kernel.findAs(root.id, "atom.get", "toggle-dir").atoms).toEqual([]);
    const dbOrphan = new Database(storeFile, { readonly: true });
    try {
      expect(dbOrphan.query("select count(*) as n from name_key where id = ?").get(toggleFolder.id)).toEqual({ n: 0 });
      expect(dbOrphan.query("select count(*) as n from name_del where id = ?").get(toggleFolder.id)).toEqual({ n: 0 });
    } finally {
      dbOrphan.close();
    }
    kernel.update(toggleFolder.id, { urn: null });
    expect(kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([underToggle.id]);
    kernel.remove(toggleFolder.id);
    kernel.remove(inSessions.id);

    // Undone savepoint leaves nothing in atom_text / atom_text_row, and does not bump rowid of an existing atom
    const existingPre = kernel.create({ parent_id: work.id, doc: { name: "pre-existing", type: "journal", body: "preexistingword" } });
    const dbRowBefore = new Database(storeFile, { readonly: true });
    let preRowBefore = 0;
    try {
      preRowBefore = (dbRowBefore.query("select row from atom_text_row where id = ?").get(existingPre.id) as { row: number }).row;
    } finally {
      dbRowBefore.close();
    }
    kernel.transaction(() => {
      const kept = kernel.create({ parent_id: work.id, doc: { name: "tx-kept", type: "journal", body: "txkeptword" } });
      expect(kernel.findAs(alice.id, "atom.get", "txkeptword", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([kept.id]);
      try {
        kernel.transaction(() => {
          kernel.create({ parent_id: work.id, doc: { name: "tx-undone", type: "journal", body: "txundoneword" } });
          kernel.update(existingPre.id, { doc: { name: "pre-existing", type: "journal", body: "undoneexisting" } });
          expect(kernel.findAs(alice.id, "atom.get", "txundoneword", 20, undefined, undefined, "text").atoms).toHaveLength(1);
          throw new Error("rollback inner");
        });
      } catch {
        // inner savepoint undone
      }
    });
    expect(kernel.findAs(alice.id, "atom.get", "txkeptword", 20, undefined, undefined, "text").atoms.map(x => x.name)).toEqual(["tx-kept"]);
    expect(kernel.findAs(alice.id, "atom.get", "txundoneword", 20, undefined, undefined, "text").atoms).toEqual([]);
    const dbAfterTx = new Database(storeFile, { readonly: true });
    try {
      expect(dbAfterTx.query("select (select count(*) from atom_text) - (select count(*) from atom_text_row) as n").get()).toEqual({ n: 0 });
      expect((dbAfterTx.query("select row from atom_text_row where id = ?").get(existingPre.id) as { row: number }).row).toBe(preRowBefore);
    } finally {
      dbAfterTx.close();
    }
    kernel.remove(existingPre.id);
    kernel.remove(kernel.child(work.id, "tx-kept")!.id);

    // Kernel ignores `search: true` on Atom's own `type/` types (SR5)
    const builtInFolderType = kernel.byUrn("type/atom.folder")!;
    const origDoc = builtInFolderType.doc;
    kernel.update(builtInFolderType.id, { doc: { ...origDoc, paths: [{ name: "note", type: "string", optional: true, search: true }] } });
    try {
      expect(kernel.searchPathsOf("atom.folder")).toEqual([]);
    } finally {
      kernel.update(builtInFolderType.id, { doc: origDoc });
    }

    // Devanagari and Thai words kept whole (combining marks stay part of the word in unicode61 categories 'L* N* Co M*')
    const scripts = kernel.create({ parent_id: work.id, doc: { name: "scripts-note", type: "journal", body: "हिन्दी भाषा กิน ข้าว" } });
    expect(kernel.findAs(alice.id, "atom.get", "हिन्दी", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([scripts.id]);
    expect(kernel.findAs(alice.id, "atom.get", "กิน", 20, undefined, undefined, "text").atoms.map(x => x.id)).toEqual([scripts.id]);
    expect(kernel.findAs(alice.id, "atom.get", "ก", 20, undefined, undefined, "text").atoms).toEqual([]);
    kernel.remove(scripts.id);
    kernel.remove(noteType.id);
  });

  test("SR7 words, prefix on last >= 3 chars, whole on 1-2 chars, quotes/operators safe, >8 words refused (with in:names too), last-written-first, and SR12 hidden-atom order invariance", async () => {
    const types = kernel.byUrn("types")!;
    const t = kernel.create({
      parent_id: types.id,
      doc: { name: "memo", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });

    const first = kernel.create({ parent_id: work.id, doc: { name: "memo-1", type: "memo", body: "orbit harbor to go" } });
    await afterTime(first.updated_at);
    const second = kernel.create({ parent_id: work.id, doc: { name: "memo-2", type: "memo", body: "orbit lighthouse OR NOT NEAR" } });
    await afterTime(second.updated_at);
    const third = kernel.create({ parent_id: work.id, doc: { name: "memo-3", type: "memo", body: 'orbit harbor say "hello"' } });

    try {
      // Every word needed; one of two not finding
      expect(kernel.findAs(alice.id, "atom.get", "orbit harbor", 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-3", "memo-1"]);
      expect(kernel.findAs(alice.id, "atom.get", "orbit missing", 20, undefined, undefined, "text").atoms).toEqual([]);

      // Last word >= 3 chars matched as prefix; non-last word must match whole
      expect(kernel.findAs(alice.id, "atom.get", "orbit har", 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-3", "memo-1"]);
      expect(kernel.findAs(alice.id, "atom.get", "orb harbor", 20, undefined, undefined, "text").atoms).toEqual([]);

      // 1- and 2-character words match whole ONLY (not as prefix: "ha" does not match "harbor", "to" matches "to")
      expect(kernel.findAs(alice.id, "atom.get", "ha", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(kernel.findAs(alice.id, "atom.get", "to", 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-1"]);

      // Quotes and FTS operators matched as plain words
      expect(kernel.findAs(alice.id, "atom.get", 'OR NOT NEAR', 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-2"]);
      expect(kernel.findAs(alice.id, "atom.get", '"hello"', 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-3"]);

      // More than 8 words refused, with `in: "names"` too
      const nine = "one two three four five six seven eight nine";
      expect(codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "text"))).toBe("input.invalid");
      expect(codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "names"))).toBe("input.invalid");
      expect(codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "all"))).toBe("input.invalid");
      // Exactly 8 words is accepted
      expect(codeOf(() => kernel.findAs(alice.id, "atom.get", "one two three four five six seven eight", 20, undefined, undefined, "text"))).toBe("nothing");

      // Last written first: updating memo-1 moves it ahead of memo-3
      await afterTime(third.updated_at);
      kernel.update(first.id, { doc: { name: "memo-1", type: "memo", body: "orbit harbor updated" } });
      expect(kernel.findAs(alice.id, "atom.get", "orbit harbor", 20, undefined, undefined, "text").atoms.map(a => a.name)).toEqual(["memo-1", "memo-3"]);

      // SR12: the order of what is answered is the same whatever hidden atoms hold (no BM25/IDF oracle)
      const visA = kernel.create({ parent_id: work.id, doc: { name: "vis-a", type: "memo", body: "raretoken commonprobe" } });
      await afterTime(visA.updated_at);
      const visB = kernel.create({ parent_id: work.id, doc: { name: "vis-b", type: "memo", body: "commonprobe raretoken" } });
      const before = kernel.findAs(alice.id, "atom.get", "commonprobe raretoken", 20, undefined, undefined, "text").atoms.map(a => a.id);
      const hiddenIds: string[] = [];
      kernel.transaction(() => {
        for (let i = 0; i < 60; i++) {
          hiddenIds.push(kernel.create({ parent_id: hidden.id, doc: { name: `h-${i}`, type: "memo", body: "commonprobe ".repeat(10) } }).id);
        }
      });
      const after = kernel.findAs(alice.id, "atom.get", "commonprobe raretoken", 20, undefined, undefined, "text").atoms.map(a => a.id);
      expect(after).toEqual(before);
      expect(after).toEqual([visB.id, visA.id]);
      kernel.transaction(() => {
        for (const id of hiddenIds) kernel.remove(id);
        kernel.remove(visA.id);
        kernel.remove(visB.id);
      });
    } finally {
      kernel.remove(first.id);
      kernel.remove(second.id);
      kernel.remove(third.id);
      kernel.remove(t.id);
    }
  });

  test("SR5 type path change sweeps >1,000 atoms and subtypes in bounded transactions, passes over changed/removed/secret atoms mid-sweep, and another Atom finishes an unfinished sweep", async () => {
    const file = join(folder, "sweep.sqlite");
    const k1 = Kernel.open(file, { unindexed: ["sessions", "vault", "secret-box", "unsecret-box"] });
    let k2: Kernel | null = null;
    try {
      await loadSnapshot(asModel(k1), await readSnapshot(seedFile));
      const admin = k1.byUrn("user/root")!;
      const dir = k1.create({ parent_id: null, doc: { name: "bulk", type: "atom.folder" } });
      const moveTarget = k1.create({ parent_id: null, doc: { name: "moved-dest", type: "atom.folder" } });
      grant(k1, dir, admin);
      grant(k1, moveTarget, admin);
      const types = k1.byUrn("types")!;

      const parentType = k1.create({
        parent_id: types.id,
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true }] },
      });
      const subType = k1.create({
        parent_id: types.id,
        doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "b", type: "string", optional: true }] },
      });

      // Create 1,050 atoms of sweep.base + 5 atoms of sweep.sub before enabling search: true
      const baseIds: string[] = [];
      const subIds: string[] = [];
      k1.transaction(() => {
        for (let i = 0; i < 1050; i++) {
          baseIds.push(k1.create({ parent_id: dir.id, doc: { name: `b-${String(i).padStart(4, "0")}`, type: "sweep.base", a: `needlebatch item${String(i).padStart(4, "0")}x` } }).id);
        }
        for (let i = 0; i < 5; i++) {
          subIds.push(k1.create({ parent_id: dir.id, doc: { name: `s-${i}`, type: "sweep.sub", a: `subneedle sub${i}x`, b: "extra" } }).id);
        }
      });

      // Also place an atom in an initially secret folder that will become un-secreted mid-sweep
      const unsecFolder = k1.create({ parent_id: dir.id, doc: { name: "initially-secret", type: "atom.folder" }, urn: "unsecret-box" });
      const unsecAtom = k1.create({ parent_id: unsecFolder.id, doc: { name: "unsec-1", type: "sweep.base", a: "unsecretedkeepme" } });

      // Change parentType to mark `a` as search: true — atoms are NOT rewritten in this transaction
      k1.update(parentType.id, {
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true, search: true }] },
      });
      expect(k1.findAs(admin.id, "atom.get", "needlebatch", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k1.sweepPending()).toEqual(["sweep.base", "sweep.sub"]);

      // An atom written before the sweep is indexed immediately on its write
      k1.update(baseIds[0]!, { doc: { name: "b-0000", type: "sweep.base", a: "needlebatch writtenearly" } });
      expect(k1.findAs(admin.id, "atom.get", "writtenearly", 20, undefined, undefined, "text").atoms.map(a => a.id)).toEqual([baseIds[0]!]);

      // Open a second Atom on the same store to interleave writes between read and write of a sweep batch!
      k2 = Kernel.open(file, { unindexed: ["sessions", "vault", "secret-box", "unsecret-box"] });
      const changedMid = baseIds[1]!;
      const removedMid = baseIds[2]!;
      const retypedMid = baseIds[3]!;
      const secretFolder = k1.create({ parent_id: dir.id, doc: { name: "to-secret", type: "atom.folder" } });
      const secretAtom = k1.create({ parent_id: secretFolder.id, doc: { name: "sec-1", type: "sweep.base", a: "secretmid" } });

      // First batch sweeps at most 1,000 atoms of sweep.base; between read and write, k2 mutates atoms!
      const step1 = k1.sweepBatch({
        beforeWrite() {
          k2!.update(changedMid, { doc: { name: "b-0001", type: "sweep.base", a: "freshermidwrite" } });
          k2!.remove(removedMid);
          k2!.update(retypedMid, { doc: { name: "b-0003", type: "atom" } });
          k2!.update(secretFolder.id, { urn: "secret-box" });
          k2!.update(unsecFolder.id, { urn: null });
        },
      });
      expect(step1.type).toBe("sweep.base");
      expect(step1.more).toBe(true);
      expect(step1.swept).toBeLessThanOrEqual(1000);
      // Changed kept newer text; removed, retyped, and newly-secret atoms passed over; newly un-secreted atom kept its indexed text!
      expect(k1.findAs(admin.id, "atom.get", "freshermidwrite", 20, undefined, undefined, "text").atoms.map(a => a.id)).toEqual([changedMid]);
      expect(k1.findAs(admin.id, "atom.get", "item0001x", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k1.findAs(admin.id, "atom.get", "item0002x", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k1.findAs(admin.id, "atom.get", "item0003x", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k1.findAs(admin.id, "atom.get", "secretmid", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k1.findAs(admin.id, "atom.get", "unsecretedkeepme", 20, undefined, undefined, "text").atoms.map(a => a.id)).toEqual([unsecAtom.id]);

      // Close k1 mid-sweep: k2 (another Atom) finishes the unfinished sweep!
      k1.close();
      expect(k2.sweepPending()).toEqual(["sweep.base", "sweep.sub"]);
      await k2.sweep();
      expect(k2.sweepPending()).toEqual([]);

      // Both the tail of sweep.base (item1049x) and the subtype sweep.sub (sub4x) are now indexed!
      expect(k2.findAs(admin.id, "atom.get", "item1049x", 20, undefined, undefined, "text").atoms).toHaveLength(1);
      expect(k2.findAs(admin.id, "atom.get", "sub4x", 20, undefined, undefined, "text").atoms).toHaveLength(1);

      // Removing search: true + mid-sweep move() and config-only update() must NOT leave stale removed-field words indexed!
      const movedAtom = subIds[0]!;
      const configAtom = subIds[1]!;
      k2.update(parentType.id, {
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true }] },
      });
      await k2.sweepBatch({
        beforeWrite() {
          // Concurrent type change on sweep.sub? Here test move + config-only update on subIds while removing search
          k2!.move(movedAtom, moveTarget.id);
          k2!.update(configAtom, { config: { touched: true } });
        },
      });
      await k2.sweep();
      expect(k2.findAs(admin.id, "atom.get", "sub0x", 20, undefined, undefined, "text").atoms).toEqual([]);
      expect(k2.findAs(admin.id, "atom.get", "sub1x", 20, undefined, undefined, "text").atoms).toEqual([]);

      // Concurrent type change during sweep triggers a re-sweep because `type_search` records the fingerprint read with
      k2.update(subType.id, {
        doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "a", type: "string", optional: true, search: true }] },
      });
      k2.sweepBatch({
        beforeWrite() {
          // While sweep.sub is being swept for `a`, switch it to `b`!
          k2!.update(subType.id, {
            doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "b", type: "string", optional: true, search: true }] },
          });
        },
      });
      expect(k2.sweepPending()).toEqual(["sweep.sub"]);
      await k2.sweep();
      expect(k2.sweepPending()).toEqual([]);
      expect(k2.findAs(admin.id, "atom.get", "extra", 20, undefined, undefined, "text").atoms.length).toBeGreaterThanOrEqual(5);

      // Format-7 store with `search: true` on a `ref` path passes it over
      const f7 = join(folder, "f7-ref.sqlite");
      copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-7.sqlite", import.meta.url)), f7);
      const k7 = Kernel.open(f7, { unindexed: ["sessions", "vault"] });
      try {
        expect(k7.searchPathsOf("note").map(p => p.name)).toEqual(["body"]);
      } finally {
        k7.close();
      }
    } finally {
      try { k1.close(); } catch {}
      k2?.close();
    }
  }, 30_000);
});

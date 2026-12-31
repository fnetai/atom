// SR4, SR5, SR7, SR12 (the-search.md): searchable type paths, 64 KiB UTF-8 text extraction,
// kernel-maintained FTS5 word index, savepoint safety, post-commit chunked sweeps across
// > 1,000 atoms with concurrent writes and secret-folder guards, word/prefix/operator query
// semantics, last-written-first ordering, and zero hidden-atom ordering leaks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom, type JsonObject } from "../../contract/model";
import { loadSnapshot, readSnapshot, type Snapshot } from "../../contract/snapshot";
import { asModel, Kernel } from "./kernel";
import { englishFormQueryPlan } from "./english";
import { strip, wordsOf } from "./fold";
import {
  buildPassage,
  cutUtf8,
  extractText,
  HEADING_LIMIT,
  compilePartialNameMatcher,
  matchPartialNameIn,
  parseMarkdownHeadings,
  PASSAGE_LIMIT,
  popcount8,
  projectFieldsText,
  scorePartialMatch,
  scoreTextDoc,
  scoreTextMatch,
  TEXT_LIMIT,
  TF_AVG_WORDS,
  TF_B,
  TF_K1,
  type SearchPath,
} from "./text";
import { comparePartialTextHits, compareRankedTextHits, mergeRankedTextBatches, partialNeedOf } from "./search-rank";

const folder = mkdtempSync(join(tmpdir(), "atom-text-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const seedFile = join(import.meta.dir, "..", "..", "seed", "system.yaml");

const codeOf = async (work: () => unknown): Promise<string> => {
  try {
    await work();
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

async function reader(k: Kernel): Promise<Atom> {
  const roles = (await k.byUrn("roles"))!;
  const made = await k.child(roles.id, "text-finder");
  if (made) return made;
  const role = await k.create({ parent_id: roles.id, doc: { name: "text-finder", type: "atom.role" } });
  await k.create({ parent_id: role.id, doc: { name: (await k.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
  return role;
}

async function grant(k: Kernel, place: Atom, ...users: Atom[]): Promise<void> {
  const lists = (await k.byUrn("rbac"))!;
  const list = (await k.child(lists.id, place.id)) ?? (await k.create({ parent_id: lists.id, doc: { name: place.id, type: "atom.rbac" } }));
  const role = await reader(k);
  for (const user of users) await k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });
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
    kernel = await Kernel.open(storeFile, { unindexed: ["sessions", "vault", "secret-box"] });
    await loadSnapshot(asModel(kernel), await readSnapshot(seedFile));
    root = (await kernel.byUrn("user/root"))!;
    alice = await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "alice", type: "atom.user" } });
    work = await kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } });
    hidden = await kernel.create({ parent_id: null, doc: { name: "hidden", type: "atom.folder" } });
    await grant(kernel, work, alice, root);
    await grant(kernel, hidden, root);
  });

  afterAll(async () => {
    await kernel.close();
  });

  test("SR4 a type's search paths and its parent's in chain order (string & list), and 64 KiB cut at a UTF-8 character boundary", async () => {
    const types = (await kernel.byUrn("types"))!;
    const baseType = await kernel.create({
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
    const childType = await kernel.create({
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

    const paths = await kernel.searchPathsOf("child.doc");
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

    const bigAtom = await kernel.create({
      parent_id: work.id,
      doc: { name: "big-note", type: "child.doc", body: `firstmarker ${"b".repeat(TEXT_LIMIT)} afterlimitmarker` },
    });
    expect((await kernel.findAs(alice.id, "atom.get", "firstmarker", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([bigAtom.id]);
    expect((await kernel.findAs(alice.id, "atom.get", "afterlimitmarker", 20, undefined, undefined, "text")).atoms).toEqual([]);

    // Non-search path is never indexed; list strings and nested paths are indexed.
    const docAtom = await kernel.create({
      parent_id: work.id,
      doc: { name: "doc-one", type: "child.doc", meta: { headline: "zephyr" }, body: "café", summary: "meadow", tags: ["orchid", "fern"], secretCode: "topsecretcode" },
    });
    for (const word of ["zephyr", "cafe", "café", "meadow", "orchid", "fern"]) {
      expect((await kernel.findAs(alice.id, "atom.get", word, 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([docAtom.id]);
    }
    expect((await kernel.findAs(alice.id, "atom.get", "topsecretcode", 20, undefined, undefined, "text")).atoms).toEqual([]);

    await kernel.remove(bigAtom.id);
    await kernel.remove(docAtom.id);
    await kernel.remove(childType.id);
    await kernel.remove(baseType.id);
  });

  test("SR5 written, changed, emptied, removed, snapshot-loaded, secret-folder-excluded, and savepoint-safe; Devanagari and Thai words kept whole", async () => {
    const types = (await kernel.byUrn("types"))!;
    const noteType = await kernel.create({
      parent_id: types.id,
      doc: { name: "journal", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });

    // Created, updated, emptied, removed
    const a = await kernel.create({ parent_id: work.id, doc: { name: "entry-1", type: "journal", body: "copper lantern" } });
    expect((await kernel.findAs(alice.id, "atom.get", "copper", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([a.id]);
    await kernel.update(a.id, { doc: { name: "entry-1", type: "journal", body: "silver compass" } });
    expect((await kernel.findAs(alice.id, "atom.get", "copper", 20, undefined, undefined, "text")).atoms).toEqual([]);
    expect((await kernel.findAs(alice.id, "atom.get", "silver", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([a.id]);
    // Write that leaves no text removes row from atom_text / atom_text_row
    await kernel.update(a.id, { doc: { name: "entry-1", type: "journal", body: "" } });
    expect((await kernel.findAs(alice.id, "atom.get", "silver", 20, undefined, undefined, "text")).atoms).toEqual([]);
    const dbCheck = new Database(storeFile, { readonly: true });
    try {
      expect(dbCheck.query("select count(*) as n from atom_text_row where id = ?").get(a.id)).toEqual({ n: 0 });
    } finally {
      dbCheck.close();
    }
    await kernel.remove(a.id);

    // Snapshot write indexes text too (fresh store loaded via loadSnapshot)
    const snapKernel = await Kernel.open(":memory:");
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
      const snapRoot = (await snapKernel.child(null, "snap-root"))!;
      const snapAdmin = (await snapKernel.byUrn("user/root"))!;
      await grant(snapKernel, snapRoot, snapAdmin);
      expect((await snapKernel.findAs(snapAdmin.id, "atom.get", "quartz", 20, undefined, undefined, "text")).atoms.map(x => x.name)).toEqual(["snap-entry"]);
    } finally {
      await snapKernel.close();
    }

    // Secret folder: nothing at or below it has text, including simultaneous rename + secret-URN toggle (0 orphans!)
    const inSessions = await kernel.create({ parent_id: (await kernel.byUrn("sessions"))!.id, doc: { name: "sess-note", type: "journal", body: "secretwordxyz" } });
    expect((await kernel.findAs(root.id, "atom.get", "secretwordxyz", 20, undefined, undefined, "text")).atoms).toEqual([]);
    const toggleFolder = await kernel.create({ parent_id: work.id, doc: { name: "toggle-dir", type: "atom.folder" } });
    const underToggle = await kernel.create({ parent_id: toggleFolder.id, doc: { name: "toggle-note", type: "journal", body: "togglewordabc" } });
    expect((await kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([underToggle.id]);
    // Simultaneous rename + secret-folder URN assignment leaves zero orphaned keys of the old name
    await kernel.update(toggleFolder.id, { doc: { name: "toggle-dir-renamed", type: "atom.folder" }, urn: "secret-box" });
    expect((await kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text")).atoms).toEqual([]);
    expect((await kernel.findAs(root.id, "atom.get", "toggle-dir")).atoms).toEqual([]);
    const dbOrphan = new Database(storeFile, { readonly: true });
    try {
      expect(dbOrphan.query("select count(*) as n from name_key where id = ?").get(toggleFolder.id)).toEqual({ n: 0 });
      expect(dbOrphan.query("select count(*) as n from name_del where id = ?").get(toggleFolder.id)).toEqual({ n: 0 });
    } finally {
      dbOrphan.close();
    }
    await kernel.update(toggleFolder.id, { urn: null });
    expect((await kernel.findAs(root.id, "atom.get", "togglewordabc", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([underToggle.id]);
    await kernel.remove(toggleFolder.id);
    await kernel.remove(inSessions.id);

    // Undone savepoint leaves nothing in atom_text / atom_text_row, and does not bump rowid of an existing atom
    const existingPre = await kernel.create({ parent_id: work.id, doc: { name: "pre-existing", type: "journal", body: "preexistingword" } });
    const dbRowBefore = new Database(storeFile, { readonly: true });
    let preRowBefore = 0;
    try {
      preRowBefore = (dbRowBefore.query("select row from atom_text_row where id = ?").get(existingPre.id) as { row: number }).row;
    } finally {
      dbRowBefore.close();
    }
    await kernel.transaction(async tx => {
      const kept = await tx.create({ parent_id: work.id, doc: { name: "tx-kept", type: "journal", body: "txkeptword" } });
      expect((await tx.findAs(alice.id, "atom.get", "txkeptword", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([kept.id]);
      try {
        await tx.transaction(async inner => {
          await inner.create({ parent_id: work.id, doc: { name: "tx-undone", type: "journal", body: "txundoneword" } });
          await inner.update(existingPre.id, { doc: { name: "pre-existing", type: "journal", body: "undoneexisting" } });
          expect((await inner.findAs(alice.id, "atom.get", "txundoneword", 20, undefined, undefined, "text")).atoms).toHaveLength(1);
          throw new Error("rollback inner");
        });
      } catch {
        // inner savepoint undone
      }
    });
    expect((await kernel.findAs(alice.id, "atom.get", "txkeptword", 20, undefined, undefined, "text")).atoms.map(x => x.name)).toEqual(["tx-kept"]);
    expect((await kernel.findAs(alice.id, "atom.get", "txundoneword", 20, undefined, undefined, "text")).atoms).toEqual([]);
    const dbAfterTx = new Database(storeFile, { readonly: true });
    try {
      expect(dbAfterTx.query("select (select count(*) from atom_text) - (select count(*) from atom_text_row) as n").get()).toEqual({ n: 0 });
      expect((dbAfterTx.query("select row from atom_text_row where id = ?").get(existingPre.id) as { row: number }).row).toBe(preRowBefore);
    } finally {
      dbAfterTx.close();
    }
    await kernel.remove(existingPre.id);
    await kernel.remove((await kernel.child(work.id, "tx-kept"))!.id);

    // Kernel ignores `search: true` on Atom's own `type/` types (SR5)
    const builtInFolderType = (await kernel.byUrn("type/atom.folder"))!;
    const origDoc = builtInFolderType.doc;
    await kernel.update(builtInFolderType.id, { doc: { ...origDoc, paths: [{ name: "note", type: "string", optional: true, search: true }] } });
    try {
      expect(await kernel.searchPathsOf("atom.folder")).toEqual([]);
    } finally {
      await kernel.update(builtInFolderType.id, { doc: origDoc });
    }

    // Devanagari and Thai words kept whole (combining marks stay part of the word in unicode61 categories 'L* N* Co M*')
    const scripts = await kernel.create({ parent_id: work.id, doc: { name: "scripts-note", type: "journal", body: "हिन्दी भाषा กิน ข้าว" } });
    expect((await kernel.findAs(alice.id, "atom.get", "हिन्दी", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([scripts.id]);
    expect((await kernel.findAs(alice.id, "atom.get", "กิน", 20, undefined, undefined, "text")).atoms.map(x => x.id)).toEqual([scripts.id]);
    expect((await kernel.findAs(alice.id, "atom.get", "ก", 20, undefined, undefined, "text")).atoms).toEqual([]);
    await kernel.remove(scripts.id);
    await kernel.remove(noteType.id);
  });

  test("SR7 words, prefix on last >= 3 chars, whole on 1-2 chars, quotes/operators safe, >8 words ignored past the eighth, last-written-first, and SR12 hidden-atom order invariance", async () => {
    const types = (await kernel.byUrn("types"))!;
    const t = await kernel.create({
      parent_id: types.id,
      doc: { name: "memo", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });

    const first = await kernel.create({ parent_id: work.id, doc: { name: "memo-1", type: "memo", body: "orbit harbor to go" } });
    await afterTime(first.updated_at);
    const second = await kernel.create({ parent_id: work.id, doc: { name: "memo-2", type: "memo", body: "orbit lighthouse OR NOT NEAR" } });
    await afterTime(second.updated_at);
    const third = await kernel.create({ parent_id: work.id, doc: { name: "memo-3", type: "memo", body: 'orbit harbor say "hello"' } });

    try {
      // Every word needed; one of two not finding
      expect((await kernel.findAs(alice.id, "atom.get", "orbit harbor", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-3", "memo-1"]);
      expect((await kernel.findAs(alice.id, "atom.get", "orbit missing", 20, undefined, undefined, "text")).atoms).toEqual([]);

      // Last word >= 3 chars matched as prefix; non-last word must match whole
      expect((await kernel.findAs(alice.id, "atom.get", "orbit har", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-3", "memo-1"]);
      expect((await kernel.findAs(alice.id, "atom.get", "orb harbor", 20, undefined, undefined, "text")).atoms).toEqual([]);

      // 1- and 2-character words match whole ONLY (not as prefix: "ha" does not match "harbor", "to" matches "to")
      expect((await kernel.findAs(alice.id, "atom.get", "ha", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await kernel.findAs(alice.id, "atom.get", "to", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-1"]);

      // Quotes and FTS operators matched as plain words
      expect((await kernel.findAs(alice.id, "atom.get", 'OR NOT NEAR', 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-2"]);
      expect((await kernel.findAs(alice.id, "atom.get", '"hello"', 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-3"]);

      // SR7: literal typed phrase scores band 0/2 ahead of reduced-only band 1/3
      const mdPaths = [{ name: "text", parts: ["text"], kind: "string" as const }];
      expect(scoreTextDoc({ text: "You can cancel a run anytime." }, mdPaths, ["cancel", "run"], true, null, ["cancel", "a", "run"])).toBe(2);
      expect(scoreTextDoc({ text: "You can cancel the run anytime." }, mdPaths, ["cancel", "run"], true, null, ["cancel", "a", "run"])).toBe(3);
      expect(scoreTextDoc({ text: "# Cancel a run\n\nBody." }, mdPaths, ["cancel", "run"], true, null, ["cancel", "a", "run"])).toBe(0);
      expect(scoreTextDoc({ text: "# Cancel the run\n\nBody." }, mdPaths, ["cancel", "run"], true, null, ["cancel", "a", "run"])).toBe(1);

      // SR7: words beyond the eighth content word are ignored
      const nine = "one two three four five six seven eight nine";
      expect(await codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "text"))).toBe("nothing");
      expect(await codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "names"))).toBe("nothing");
      expect(await codeOf(() => kernel.findAs(alice.id, "atom.get", nine, 20, undefined, undefined, "all"))).toBe("nothing");
      // Exactly 8 words is accepted
      expect(await codeOf(() => kernel.findAs(alice.id, "atom.get", "one two three four five six seven eight", 20, undefined, undefined, "text"))).toBe("nothing");

      // Last written first: updating memo-1 moves it ahead of memo-3
      await afterTime(third.updated_at);
      await kernel.update(first.id, { doc: { name: "memo-1", type: "memo", body: "orbit harbor updated" } });
      expect((await kernel.findAs(alice.id, "atom.get", "orbit harbor", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["memo-1", "memo-3"]);

      // SR12: the order of what is answered is the same whatever hidden atoms hold (no BM25/IDF oracle)
      const visA = await kernel.create({ parent_id: work.id, doc: { name: "vis-a", type: "memo", body: "raretoken commonprobe" } });
      await afterTime(visA.updated_at);
      const visB = await kernel.create({ parent_id: work.id, doc: { name: "vis-b", type: "memo", body: "commonprobe raretoken" } });
      const before = (await kernel.findAs(alice.id, "atom.get", "commonprobe raretoken", 20, undefined, undefined, "text")).atoms.map(a => a.id);
      const hiddenIds: string[] = [];
      await kernel.transaction(async tx => {
        for (let i = 0; i < 60; i++) {
          hiddenIds.push((await tx.create({ parent_id: hidden.id, doc: { name: `h-${i}`, type: "memo", body: "commonprobe ".repeat(10) } })).id);
        }
      });
      const after = (await kernel.findAs(alice.id, "atom.get", "commonprobe raretoken", 20, undefined, undefined, "text")).atoms.map(a => a.id);
      expect(after).toEqual(before);
      expect(after).toEqual([visB.id, visA.id]);
      await kernel.transaction(async tx => {
        for (const id of hiddenIds) await tx.remove(id);
        await tx.remove(visA.id);
        await tx.remove(visB.id);
      });
    } finally {
      await kernel.remove(first.id);
      await kernel.remove(second.id);
      await kernel.remove(third.id);
      await kernel.remove(t.id);
    }
  });

  test("SR5 type path change sweeps >1,000 atoms and subtypes in bounded transactions, passes over changed/removed/secret atoms mid-sweep, and another Atom finishes an unfinished sweep", async () => {
    const file = join(folder, "sweep.sqlite");
    const k1 = await Kernel.open(file, { unindexed: ["sessions", "vault", "secret-box", "unsecret-box"] });
    let k2: Kernel | null = null;
    try {
      await loadSnapshot(asModel(k1), await readSnapshot(seedFile));
      await k1.sweep();
      const admin = (await k1.byUrn("user/root"))!;
      const dir = await k1.create({ parent_id: null, doc: { name: "bulk", type: "atom.folder" } });
      const moveTarget = await k1.create({ parent_id: null, doc: { name: "moved-dest", type: "atom.folder" } });
      await grant(k1, dir, admin);
      await grant(k1, moveTarget, admin);
      const types = (await k1.byUrn("types"))!;

      const parentType = await k1.create({
        parent_id: types.id,
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true }] },
      });
      const subType = await k1.create({
        parent_id: types.id,
        doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "b", type: "string", optional: true }] },
      });

      // Create 1,050 atoms of sweep.base + 5 atoms of sweep.sub before enabling search: true
      const baseIds: string[] = [];
      const subIds: string[] = [];
      await k1.transaction(async tx => {
        for (let i = 0; i < 1050; i++) {
          baseIds.push((await tx.create({ parent_id: dir.id, doc: { name: `b-${String(i).padStart(4, "0")}`, type: "sweep.base", a: `needlebatch item${String(i).padStart(4, "0")}x` } })).id);
        }
        for (let i = 0; i < 5; i++) {
          subIds.push((await tx.create({ parent_id: dir.id, doc: { name: `s-${i}`, type: "sweep.sub", a: `subneedle sub${i}x`, b: "extra" } })).id);
        }
      });

      // Also place an atom in an initially secret folder that will become un-secreted mid-sweep
      const unsecFolder = await k1.create({ parent_id: dir.id, doc: { name: "initially-secret", type: "atom.folder" }, urn: "unsecret-box" });
      const unsecAtom = await k1.create({ parent_id: unsecFolder.id, doc: { name: "unsec-1", type: "sweep.base", a: "unsecretedkeepme" } });

      // Change parentType to mark `a` as search: true — atoms are NOT rewritten in this transaction
      await k1.update(parentType.id, {
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true, search: true }] },
      });
      expect((await k1.findAs(admin.id, "atom.get", "needlebatch", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect(await k1.sweepPending()).toEqual(["sweep.base", "sweep.sub"]);

      // An atom written before the sweep is indexed immediately on its write
      await k1.update(baseIds[0]!, { doc: { name: "b-0000", type: "sweep.base", a: "needlebatch writtenearly" } });
      expect((await k1.findAs(admin.id, "atom.get", "writtenearly", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([baseIds[0]!]);

      // Open a second Atom on the same store to interleave writes between read and write of a sweep batch!
      k2 = await Kernel.open(file, { unindexed: ["sessions", "vault", "secret-box", "unsecret-box"] });
      const changedMid = baseIds[1]!;
      const removedMid = baseIds[2]!;
      const retypedMid = baseIds[3]!;
      const secretFolder = await k1.create({ parent_id: dir.id, doc: { name: "to-secret", type: "atom.folder" } });
      const secretAtom = await k1.create({ parent_id: secretFolder.id, doc: { name: "sec-1", type: "sweep.base", a: "secretmid" } });

      // First batch sweeps at most 1,000 atoms of sweep.base; between read and write, k2 mutates atoms!
      const step1 = await k1.sweepBatch({
        async beforeWrite() {
          await k2!.update(changedMid, { doc: { name: "b-0001", type: "sweep.base", a: "freshermidwrite" } });
          await k2!.remove(removedMid);
          await k2!.update(retypedMid, { doc: { name: "b-0003", type: "atom" } });
          await k2!.update(secretFolder.id, { urn: "secret-box" });
          await k2!.update(unsecFolder.id, { urn: null });
        },
      });
      expect(step1.type).toBe("sweep.base");
      expect(step1.more).toBe(true);
      expect(step1.swept).toBeLessThanOrEqual(1000);
      // Changed kept newer text; removed, retyped, and newly-secret atoms passed over; newly un-secreted atom kept its indexed text!
      expect((await k1.findAs(admin.id, "atom.get", "freshermidwrite", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([changedMid]);
      expect((await k1.findAs(admin.id, "atom.get", "item0001x", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await k1.findAs(admin.id, "atom.get", "item0002x", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await k1.findAs(admin.id, "atom.get", "item0003x", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await k1.findAs(admin.id, "atom.get", "secretmid", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await k1.findAs(admin.id, "atom.get", "unsecretedkeepme", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([unsecAtom.id]);

      // Close k1 mid-sweep: k2 (another Atom) finishes the unfinished sweep!
      await k1.close();
      expect(await k2.sweepPending()).toEqual(["sweep.base", "sweep.sub"]);
      await k2.sweep();
      expect(await k2.sweepPending()).toEqual([]);

      // Both the tail of sweep.base (item1049x) and the subtype sweep.sub (sub4x) are now indexed!
      expect((await k2.findAs(admin.id, "atom.get", "item1049x", 20, undefined, undefined, "text")).atoms).toHaveLength(1);
      expect((await k2.findAs(admin.id, "atom.get", "sub4x", 20, undefined, undefined, "text")).atoms).toHaveLength(1);

      // Removing search: true + mid-sweep move() and config-only update() must NOT leave stale removed-field words indexed!
      const movedAtom = subIds[0]!;
      const configAtom = subIds[1]!;
      await k2.update(parentType.id, {
        doc: { name: "sweep.base", type: "atom.type", paths: [{ name: "a", type: "string", optional: true }] },
      });
      await k2.sweepBatch({
        async beforeWrite() {
          // Concurrent type change on sweep.sub? Here test move + config-only update on subIds while removing search
          await k2!.move(movedAtom, moveTarget.id);
          await k2!.update(configAtom, { config: { touched: true } });
        },
      });
      await k2.sweep();
      expect((await k2.findAs(admin.id, "atom.get", "sub0x", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await k2.findAs(admin.id, "atom.get", "sub1x", 20, undefined, undefined, "text")).atoms).toEqual([]);

      // Concurrent type change during sweep triggers a re-sweep because `type_search` records the fingerprint read with
      await k2.update(subType.id, {
        doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "a", type: "string", optional: true, search: true }] },
      });
      await k2.sweepBatch({
        async beforeWrite() {
          // While sweep.sub is being swept for `a`, switch it to `b`!
          await k2!.update(subType.id, {
            doc: { name: "sweep.sub", type: "atom.type", extends: "sweep.base", paths: [{ name: "b", type: "string", optional: true, search: true }] },
          });
        },
      });
      expect(await k2.sweepPending()).toEqual(["sweep.sub"]);
      await k2.sweep();
      expect(await k2.sweepPending()).toEqual([]);
      expect((await k2.findAs(admin.id, "atom.get", "extra", 20, undefined, undefined, "text")).atoms.length).toBeGreaterThanOrEqual(5);

      // Format-7 store with `search: true` on a `ref` path passes it over
      const f7 = join(folder, "f7-ref.sqlite");
      copyFileSync(Bun.fileURLToPath(new URL("./fixtures/format-7.sqlite", import.meta.url)), f7);
      const k7 = await Kernel.open(f7, { unindexed: ["sessions", "vault"] });
      try {
        expect((await k7.searchPathsOf("note")).map(p => p.name)).toEqual(["body"]);
      } finally {
        await k7.close();
      }
    } finally {
      try { await k1.close(); } catch {}
      await k2?.close();
    }
  }, 30_000);

  test("FL9: closed 5-URN type/atom.file* allowlist indexes text and bounded doc.fields in sorted key order, blocks other type/* extends leakage, and respects W3/W14", async () => {
    // 1. All 5 built-in file types expose expected search paths; markdown emits `fields` BEFORE inherited `text`.
    expect(await kernel.searchPathsOf("atom.file")).toEqual([{ name: "text", parts: ["text"], kind: "string" }]);
    expect(await kernel.searchPathsOf("atom.file.text")).toEqual([{ name: "text", parts: ["text"], kind: "string" }]);
    expect(await kernel.searchPathsOf("atom.file.json")).toEqual([{ name: "text", parts: ["text"], kind: "string" }]);
    expect(await kernel.searchPathsOf("atom.file.yaml")).toEqual([{ name: "text", parts: ["text"], kind: "string" }]);
    expect(await kernel.searchPathsOf("atom.file.markdown")).toEqual([
      { name: "fields", parts: ["fields"], kind: "fields" },
      { name: "text", parts: ["text"], kind: "string" },
    ]);

    // 2. Non-file built-in `type/*` atoms mark no search paths AND never inherit search paths even via `extends`.
    const types = (await kernel.byUrn("types"))!;
    const sneakyBuiltin = await kernel.create({
      parent_id: types.id,
      doc: {
        name: "sneaky.builtin",
        type: "atom.type",
        extends: "atom.file.markdown",
        paths: [{ name: "secret_field", type: "string", optional: true, search: true }],
      },
      urn: "type/sneaky.builtin",
    });
    const customNote = await kernel.create({
      parent_id: types.id,
      doc: {
        name: "custom.md.note",
        type: "atom.type",
        extends: "atom.file.markdown",
        paths: [{ name: "summary", type: "string", optional: true, search: true }],
      },
    });

    const createdIds: string[] = [sneakyBuiltin.id, customNote.id];
    try {
      expect(await kernel.searchPathsOf("sneaky.builtin")).toEqual([]);
      expect(await kernel.searchPathsOf("custom.md.note")).toEqual([
        { name: "summary", parts: ["summary"], kind: "string" },
        { name: "fields", parts: ["fields"], kind: "fields" },
        { name: "text", parts: ["text"], kind: "string" },
      ]);

      // 3. Deterministic sorted own-key projection of `doc.fields` BEFORE `doc.text`, shared identically with SR8 buildPassage.
      const mdDoc = {
        name: "guide.md",
        type: "atom.file.markdown",
        content_type: "text/markdown",
        encoding: "utf-8",
        size: 32,
        sha256: "0".repeat(64),
        fields: {
          zeta: "lastword",
          alpha: ["firsttag", "secondtag"],
          count: 42,
          nested: { author: "AdaLovelace", flag: true },
        },
        text: "Body paragraph mentioning bodytoken here.",
      };
      const mdPaths = await kernel.searchPathsOf("atom.file.markdown");
      const extracted = extractText(mdDoc, mdPaths);
      expect(extracted).toBe("firsttag\nsecondtag\nAdaLovelace\nlastword\n\nBody paragraph mentioning bodytoken here.");

      const passageRes = buildPassage(mdDoc, mdPaths, ["adalovelace"]);
      expect(passageRes.passage).toContain("AdaLovelace");
      expect(passageRes.matched.length).toBe(1);

      // 4. Live search finds markdown by frontmatter fields AND body text, JSON/YAML/text by text, and user subtype extending markdown.
      const mdAtom = await kernel.create({ parent_id: work.id, doc: mdDoc });
      createdIds.push(mdAtom.id);
      const customAtom = await kernel.create({
        parent_id: work.id,
        doc: {
          name: "subnote.md",
          type: "custom.md.note",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: 16,
          sha256: "0".repeat(64),
          summary: "customsummarykw",
          fields: { topic: "customfrontkw" },
          text: "custombodykw",
        },
      });
      createdIds.push(customAtom.id);
      const yamlAtom = await kernel.create({
        parent_id: work.id,
        doc: {
          name: "config.yaml",
          type: "atom.file.yaml",
          content_type: "application/yaml",
          encoding: "utf-8",
          size: 20,
          sha256: "0".repeat(64),
          text: "service: yamlsearchneedle",
        },
      });
      createdIds.push(yamlAtom.id);
      // Sneaky built-in atom must NEVER enter atom_text.
      const sneakyAtom = await kernel.create({
        parent_id: work.id,
        doc: { name: "sneaky-inst", type: "sneaky.builtin", secret_field: "sneakyforbiddenkw", text: "sneakyforbiddenkw" },
      });
      createdIds.push(sneakyAtom.id);
      // File inside a W14 secret folder (`sessions`) must NEVER enter atom_text.
      const sessions = (await kernel.byUrn("sessions"))!;
      const secretMd = await kernel.create({
        parent_id: sessions.id,
        doc: {
          name: "secret-note.md",
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: 20,
          sha256: "0".repeat(64),
          fields: { tag: "secretfrontneedle" },
          text: "secretbodyneedle",
        },
      });
      createdIds.push(secretMd.id);

      expect((await kernel.findAs(alice.id, "atom.get", "adalovelace", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([mdAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "bodytoken", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([mdAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "customsummarykw", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([customAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "customfrontkw", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([customAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "custombodykw", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([customAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "yamlsearchneedle", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([yamlAtom.id]);
      expect((await kernel.findAs(alice.id, "atom.get", "sneakyforbiddenkw", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await kernel.findAs(alice.id, "atom.get", "secretfrontneedle", 20, undefined, undefined, "text")).atoms).toEqual([]);
      expect((await kernel.findAs(alice.id, "atom.get", "secretbodyneedle", 20, undefined, undefined, "text")).atoms).toEqual([]);

      // 5. Iterative bounded `projectFieldsText` handles extreme depth (>16) and huge node counts (>1,000) safely without throwing.
      let deep: Record<string, unknown> = { leaf: "tooDeepHidden" };
      for (let i = 0; i < 30; i++) deep = { next: deep };
      expect(projectFieldsText(deep)).toBe("");

      const wide: Record<string, string> = {};
      for (let i = 0; i < 1500; i++) wide[`k${String(i).padStart(4, "0")}`] = `v${i}`;
      const wideProjected = projectFieldsText(wide);
      expect(wideProjected).toContain("v0");
      expect(wideProjected.split("\n").length).toBeLessThanOrEqual(1000);
    } finally {
      for (const id of createdIds.reverse()) {
        try { await kernel.remove(id); } catch {}
      }
    }
  });
});

describe("SR16: Markdown heading parser, 5-band scorer, and section-following passages", () => {
  const mdPaths: SearchPath[] = [
    { name: "fields", parts: ["fields"], kind: "fields" },
    { name: "text", parts: ["text"], kind: "string" },
  ];
  const plainPaths: SearchPath[] = [{ name: "text", parts: ["text"], kind: "string" }];

  test("parseMarkdownHeadings handles ATX headings and skips YAML front matter and fenced code blocks", () => {
    const md = [
      "---",
      "# Frontmatter Not A Heading",
      "title: Example",
      "---",
      "",
      "# Title One",
      "   ## Indented Two ##   ",
      "    ### Four Spaces Code Not Heading",
      "```markdown",
      "# Backtick Fence Not Heading",
      "```",
      "~~~md",
      "## Tilde Fence Not Heading",
      "~~~",
      "###### Level Six\tWith Tab",
      "####### Seven Hashes Not Heading",
      "#NoSpaceNotHeading",
      "###   ",
      "",
    ].join("\n");
    expect(parseMarkdownHeadings(md).map(h => h.text)).toEqual([
      "Title One",
      "Indented Two",
      "Level Six With Tab",
    ]);

    // Front matter closing with `...` is also skipped.
    const dotClose = "---\n# Inside Dot Close\n...\n\n## Real Heading\n\nBody text.\n";
    expect(parseMarkdownHeadings(dotClose).map(h => h.text)).toEqual(["Real Heading"]);

    // Leading UTF-8 BOM before front matter is skipped properly.
    const bomFm = "\uFEFF---\n# Inside BOM FM\n---\n\n# After BOM\n";
    expect(parseMarkdownHeadings(bomFm).map(h => h.text)).toEqual(["After BOM"]);
  });

  test("scoreTextDoc assigns all 5 bands plus stale band 5 and supports 1-word and prefix queries", () => {
    const doc = (text: string, fields?: Record<string, string>): JsonObject =>
      fields ? { name: "n.md", type: "atom.file.markdown", fields, text } : { name: "n.md", type: "atom.file.markdown", text };
    const pad12 = "a1 a2 a3 a4 a5 a6 a7 a8 a9 a10 a11 a12";

    // Band 0: consecutive phrase in Markdown heading
    expect(scoreTextDoc(doc("# Alpha Beta\n\nUnrelated."), mdPaths, ["alpha", "beta"], true)).toBe(0);
    // Band 0: single-word prefix (>= 3 chars) in heading
    expect(scoreTextDoc(doc("## Telemetry Guide\n\nBody."), mdPaths, ["telem"], true)).toBe(0);
    // Band 1: all words in one heading (not consecutive phrase)
    expect(scoreTextDoc(doc("## Beta Notes for Alpha\n\nBody."), mdPaths, ["alpha", "beta"], true)).toBe(1);
    // Band 2: consecutive phrase in body
    expect(scoreTextDoc(doc("# Intro\n\nWe use alpha beta here."), mdPaths, ["alpha", "beta"], true)).toBe(2);
    // Band 3: within 10-word window
    expect(scoreTextDoc(doc("# Intro\n\nalpha one two three four beta."), mdPaths, ["alpha", "beta"], true)).toBe(3);
    // Band 4: all words beyond 10-word window
    expect(scoreTextDoc(doc(`# Intro\n\nalpha ${pad12} beta.`), mdPaths, ["alpha", "beta"], true)).toBe(4);
    // Band 5: stale/unswept (missing word)
    expect(scoreTextDoc(doc("# Intro\n\nOnly alpha remains."), mdPaths, ["alpha", "beta"], true)).toBe(5);
    // `#` inside doc.fields or fenced code block or YAML front matter never scores as heading band 0/1.
    expect(scoreTextDoc(doc("alpha beta", { note: "# alpha beta" }), mdPaths, ["alpha", "beta"], true)).toBe(2);
    expect(scoreTextDoc(doc("```\n# alpha beta\n```\nalpha " + pad12 + " beta"), mdPaths, ["alpha", "beta"], true)).toBe(2);
    expect(scoreTextDoc(doc("---\n# alpha beta\n---\nalpha " + pad12 + " beta"), mdPaths, ["alpha", "beta"], true)).toBe(2);
    expect(buildPassage(doc("```\n# alpha beta\n```\nalpha " + pad12 + " beta"), mdPaths, ["alpha", "beta"], { isMarkdown: true }).heading).toBeUndefined();
    expect(buildPassage(doc("---\n# alpha beta\n---\nalpha " + pad12 + " beta"), mdPaths, ["alpha", "beta"], { isMarkdown: true }).heading).toBeUndefined();
    // Truncated YAML front matter at TEXT_LIMIT never treats YAML `#` comments as headings.
    const bigFields = { pad: "a".repeat(65_500) };
    const truncDoc = doc("---\n# YAML comment in truncated FM\n---\n# Real", bigFields);
    expect(scoreTextDoc(truncDoc, mdPaths, ["yaml", "comment"], true)).not.toBe(0);
    expect(scoreTextDoc(truncDoc, mdPaths, ["yaml", "comment"], true)).not.toBe(1);
    expect(buildPassage(truncDoc, mdPaths, ["yaml", "comment"], { isMarkdown: true }).heading).toBeUndefined();
    // Non-Markdown never treats `#` lines as headings.
    expect(scoreTextDoc({ name: "n.txt", type: "atom.file.text", text: "# Alpha Beta\n\nBody." }, plainPaths, ["alpha", "beta"], false)).toBe(2);
  });

  test("buildPassage follows winning section, omits heading line from passage, returns heading_matched, and handles empty/split/>160-cp headings", () => {
    // Winning section anchor does not bleed into preceding section text and never repeats the heading line in passage.
    const prior = "PRIOR_SECTION_MARKER ".repeat(12);
    const md = `# Earlier\n\n${prior}\n\n## Target Section\n\nDetails about amber drift here.\n`;
    const res = buildPassage({ name: "a.md", type: "atom.file.markdown", text: md }, mdPaths, ["amber", "drift"], { isMarkdown: true });
    expect(res.heading).toBe("Target Section");
    expect(res.heading_matched).toEqual([]);
    expect(res.passage.includes("PRIOR_SECTION_MARKER")).toBe(false);
    expect(res.passage.includes("Target Section")).toBe(false);
    expect(res.passage.includes("##")).toBe(false);
    expect(res.passage).toBe("Details about amber drift here.");
    expect(res.matched.map(([s, e]) => res.passage.slice(s, e))).toEqual(["amber", "drift"]);

    // Heading holds all words, body does not -> passage is section's first words, matched: [], heading_matched marks heading.
    const headOnlyMd = "## Nightly Backup Rotation\n\nKeep thirty daily snapshots and verify checksums.\n";
    const hoRes = buildPassage({ name: "ho.md", type: "atom.file.markdown", text: headOnlyMd }, mdPaths, ["backup", "rotation"], { isMarkdown: true });
    expect(hoRes.heading).toBe("Nightly Backup Rotation");
    expect(hoRes.heading_matched?.map(([s, e]) => hoRes.heading!.slice(s, e))).toEqual(["Backup", "Rotation"]);
    expect(hoRes.passage).toBe("Keep thirty daily snapshots and verify checksums.");
    expect(hoRes.matched).toEqual([]);

    // Section with no body before the next heading (and at EOF) -> passage: "", matched: [], heading & heading_matched populated.
    const emptySecMd = "# Overview\n\n## Empty Backup Section\n\n## Next Section\n\nLater words.\n";
    const emptyRes = buildPassage({ name: "e.md", type: "atom.file.markdown", text: emptySecMd }, mdPaths, ["backup"], { isMarkdown: true });
    expect(emptyRes.heading).toBe("Empty Backup Section");
    expect(emptyRes.heading_matched?.map(([s, e]) => emptyRes.heading!.slice(s, e))).toEqual(["Backup"]);
    expect(emptyRes.passage).toBe("");
    expect(emptyRes.matched).toEqual([]);

    const eofEmptyMd = "# Overview\n\nIntro.\n\n## Final Empty Backup\n   \n";
    const eofRes = buildPassage({ name: "eof.md", type: "atom.file.markdown", text: eofEmptyMd }, mdPaths, ["backup"], { isMarkdown: true });
    expect(eofRes.heading).toBe("Final Empty Backup");
    expect(eofRes.heading_matched?.map(([s, e]) => eofRes.heading!.slice(s, e))).toEqual(["Backup"]);
    expect(eofRes.passage).toBe("");
    expect(eofRes.matched).toEqual([]);

    // Band 4 split across heading and body: anchor in body on the remaining word, preserving exact original lastIsPrefix.
    const deepPad = "filler ".repeat(55);
    const splitMd = `## Alpha Guide\n\n${deepPad}beta testing details.\n`;
    const splitRes = buildPassage({ name: "sp.md", type: "atom.file.markdown", text: splitMd }, mdPaths, ["alpha", "beta"], { isMarkdown: true });
    expect(splitRes.heading).toBe("Alpha Guide");
    expect(splitRes.heading_matched?.map(([s, e]) => splitRes.heading!.slice(s, e))).toEqual(["Alpha"]);
    expect(splitRes.passage.startsWith("…")).toBe(true);
    expect(splitRes.passage.includes("Alpha Guide")).toBe(false);
    expect(splitRes.matched.map(([s, e]) => splitRes.passage.slice(s, e))).toEqual(["beta"]);

    // Original last word in heading: remaining word in body must still match whole word only (not prefix).
    const prefixCheckMd = `## Gamma Plan\n\n${deepPad}betray beta exact.\n`;
    const pfxRes = buildPassage({ name: "px.md", type: "atom.file.markdown", text: prefixCheckMd }, mdPaths, ["beta", "gam"], { isMarkdown: true });
    expect(pfxRes.heading).toBe("Gamma Plan");
    expect(pfxRes.heading_matched?.map(([s, e]) => pfxRes.heading!.slice(s, e))).toEqual(["Gam"]);
    expect(pfxRes.matched.map(([s, e]) => pfxRes.passage.slice(s, e))).toEqual(["beta"]);

    // Combining marks, BiDi override, and emoji in heading -> exact UTF-16 heading_matched slices.
    const uniMd = "## 🚀 \u202ecafe\u0301 Backup\n\nBody text.\n";
    const uniRes = buildPassage({ name: "u.md", type: "atom.file.markdown", text: uniMd }, mdPaths, ["cafe", "backup"], { isMarkdown: true });
    expect(uniRes.heading).toBe("🚀 \u202ecafe\u0301 Backup");
    expect(uniRes.heading_matched?.map(([s, e]) => uniRes.heading!.slice(s, e))).toEqual(["cafe\u0301", "Backup"]);
    expect(uniRes.passage).toBe("Body text.");
    expect(uniRes.matched).toEqual([]);

    // Non-Markdown returns neither heading nor heading_matched.
    const txtRes = buildPassage({ name: "a.txt", type: "atom.file.text", text: "# Target Section\n\nBody." }, plainPaths, ["target"], { isMarkdown: false });
    expect(txtRes.heading).toBeUndefined();
    expect(txtRes.heading_matched).toBeUndefined();

    // Preamble before first heading returns neither heading nor heading_matched.
    const preRes = buildPassage({ name: "p.md", type: "atom.file.markdown", text: "Preamble cobalt text.\n\n## Later\n\nBody." }, mdPaths, ["cobalt"], { isMarkdown: true });
    expect(preRes.heading).toBeUndefined();
    expect(preRes.heading_matched).toBeUndefined();

    // Stale atom returns leading 160 cp, matched: [], heading/heading_matched: undefined.
    const staleRes = buildPassage({ name: "s.md", type: "atom.file.markdown", text: "## Heading\n\nWords missing." }, mdPaths, ["absent"], { isMarkdown: true });
    expect(staleRes.heading).toBeUndefined();
    expect(staleRes.heading_matched).toBeUndefined();
    expect(staleRes.matched).toEqual([]);

    // Heading > 160 code points with matched words near the end: heading frames the late match <= 160 cp
    // with heading_matched into the framed heading; passage starts strictly after the heading line.
    const filler = "intro ".repeat(34);
    const longMd = `# Before\n\nEARLIER_MARK\n\n## ${filler}Quartz Beacon\n\nSection body.\n`;
    const longRes = buildPassage({ name: "long.md", type: "atom.file.markdown", text: longMd }, mdPaths, ["quartz", "beacon"], { isMarkdown: true });
    expect(longRes.heading).toBeDefined();
    expect([...longRes.heading!].length).toBeLessThanOrEqual(HEADING_LIMIT);
    expect(longRes.heading!.startsWith("…")).toBe(true);
    expect(longRes.heading!.includes("Quartz Beacon")).toBe(true);
    expect(longRes.heading_matched?.map(([s, e]) => longRes.heading!.slice(s, e))).toEqual(["Quartz", "Beacon"]);
    expect([...longRes.passage].length).toBeLessThanOrEqual(PASSAGE_LIMIT);
    expect(longRes.passage.includes("EARLIER_MARK")).toBe(false);
    expect(longRes.passage).toBe("Section body.");
    expect(longRes.matched).toEqual([]);

    // 16,000 headings under 64 KiB cap stay O(N) linear and match the short form's heading and passage.
    const shortMany = buildPassage(
      { name: "m.md", type: "atom.file.markdown", text: "# a\nx backup far away y z schedule end" },
      mdPaths,
      ["backup", "schedule"],
      { isMarkdown: true },
    );
    const manyText = "# a\n".repeat(16_000) + "x backup far away y z schedule end";
    expect(Buffer.byteLength(manyText, "utf8")).toBeLessThan(TEXT_LIMIT);
    const manyRes = buildPassage(
      { name: "m.md", type: "atom.file.markdown", text: manyText },
      mdPaths,
      ["backup", "schedule"],
      { isMarkdown: true },
    );
    expect(manyRes.heading).toBe(shortMany.heading);
    expect(manyRes.heading_matched).toEqual([]);
    expect(manyRes.passage).toBe("x backup far away y z schedule end");
    expect(manyRes.matched.map(([s, e]) => manyRes.passage.slice(s, e))).toEqual(["backup", "schedule"]);

    // Many fenced code blocks under 64 KiB cap stay O(N) linear and never surface fake fence headings.
    const fenceText = "```\n# fake\n```\n".repeat(4_000) + "x backup far away y z schedule end";
    expect(Buffer.byteLength(fenceText, "utf8")).toBeLessThan(TEXT_LIMIT);
    const fenceRes = buildPassage(
      { name: "f.md", type: "atom.file.markdown", text: fenceText },
      mdPaths,
      ["backup", "schedule"],
      { isMarkdown: true },
    );
    expect(fenceRes.heading).toBeUndefined();
    expect(fenceRes.heading_matched).toBeUndefined();
    expect(fenceRes.matched.map(([s, e]) => fenceRes.passage.slice(s, e))).toEqual(["backup", "schedule"]);
  });

  test("SR17: scoreTextDoc and buildPassage support formPlan with exact-first preference and full written-word highlights", () => {
    const mdPaths: SearchPath[] = [{ name: "text", parts: ["text"], kind: "string" }];
    const md = (text: string): JsonObject => ({ name: "a.md", type: "atom.file.markdown", text });
    const planOf = (q: string) => englishFormQueryPlan(q, wordsOf(strip(q)));

    // 5-band ranking on inflected/derived forms.
    const q1 = "deploying pipeline";
    const w1 = wordsOf(strip(q1));
    const p1 = planOf(q1);
    expect(scoreTextDoc(md("## Deployment Pipeline\n\nDetails."), mdPaths, w1, true, p1)).toBe(0);
    expect(scoreTextDoc(md("## Pipeline Deployment Guide\n\nDetails."), mdPaths, w1, true, p1)).toBe(1);
    expect(scoreTextDoc(md("Automated deployments pipelines run daily."), mdPaths, w1, true, p1)).toBe(2);
    expect(scoreTextDoc(md("Automated deployed steps feed the pipeline."), mdPaths, w1, true, p1)).toBe(3);
    expect(scoreTextDoc(md("Deployed early. " + "filler ".repeat(15) + "pipeline later."), mdPaths, w1, true, p1)).toBe(4);
    // Stale doc missing the word stays band 5.
    expect(scoreTextDoc(md("Unrelated notes only."), mdPaths, w1, true, p1)).toBe(5);
    // Exact-only (no formPlan) treats inflected doc as stale band 5.
    expect(scoreTextDoc(md("## Deployment Pipeline\n\nDetails."), mdPaths, w1, true, null)).toBe(5);

    // buildPassage highlights full real written words in heading and passage.
    const hRes = buildPassage(md("## Deployment Pipeline\n\nWe deployed the pipelines smoothly."), mdPaths, w1, {
      isMarkdown: true,
      formPlan: p1,
    });
    expect(hRes.heading).toBe("Deployment Pipeline");
    expect(hRes.heading_matched?.map(([s, e]) => hRes.heading!.slice(s, e))).toEqual(["Deployment", "Pipeline"]);
    expect(hRes.passage).toBe("We deployed the pipelines smoothly.");
    expect(hRes.matched.map(([s, e]) => hRes.passage.slice(s, e))).toEqual(["deployed", "pipelines"]);

    // Exact-first preference: when exact words already match somewhere, exact wins over earlier form match.
    const mixed = "Earlier deployment pipeline notes. " + "filler ".repeat(30) + "Later deploying pipeline exact anchor.";
    const exactWin = buildPassage(md(mixed), mdPaths, w1, { isMarkdown: true, formPlan: p1 });
    expect(exactWin.passage).toContain("deploying pipeline");
    expect(exactWin.matched.map(([s, e]) => exactWin.passage.slice(s, e))).toEqual(["deploying", "pipeline"]);

    // Mixed exact + form query (identifier stays exact, English word matches derived form).
    const qMixed = "deploying mapTextRange";
    const wMixed = wordsOf(strip(qMixed));
    const pMixed = planOf(qMixed);
    const mixedRes = buildPassage(md("See deployments calling mapTextRange today."), mdPaths, wMixed, {
      isMarkdown: true,
      formPlan: pMixed,
    });
    expect(mixedRes.matched.map(([s, e]) => mixedRes.passage.slice(s, e))).toEqual(["deployments", "mapTextRange"]);

    // Stale doc with formPlan returns leading passage and empty matched.
    const staleRes = buildPassage(md("## Heading\n\nNothing matches here."), mdPaths, w1, {
      isMarkdown: true,
      formPlan: p1,
    });
    expect(staleRes.heading).toBeUndefined();
    expect(staleRes.matched).toEqual([]);
  });

  test("SR16: scoreTextMatch computes nameHits and BM25 length-normalised TF, and mergeRankedTextBatches orders ties cleanly", () => {
    const mdPaths: SearchPath[] = [{ name: "text", parts: ["text"], kind: "string" }];
    const md = (text: string): JsonObject => ({ name: "doc.md", type: "atom.file.markdown", text });
    const q = "deploying pipeline";
    const w = wordsOf(strip(q));
    const plan = englishFormQueryPlan(q, w)!;

    expect(TF_K1).toBe(1.2);
    expect(TF_B).toBe(0.75);
    expect(TF_AVG_WORDS).toBe(500);

    // Distinct nameHits across form slots; repeated query words are deduplicated.
    expect(scoreTextMatch(md("body"), "deployment-pipeline.md", mdPaths, w, true, plan).nameHits).toBe(2);
    expect(scoreTextMatch(md("body"), "deployment-notes.md", mdPaths, w, true, plan).nameHits).toBe(1);
    expect(scoreTextMatch(md("body"), "notes.md", mdPaths, w, true, null).nameHits).toBe(0);
    expect(scoreTextMatch(md("deploy deploy"), "deploy-guide.md", mdPaths, ["deploy", "deploy"], true, null).nameHits).toBe(1);

    // Higher TF beats lower TF at equal length; shorter doc beats longer doc at equal raw count.
    const tfLow = scoreTextMatch(md("alpha beta " + "filler ".repeat(20)), "n.md", mdPaths, ["alpha", "beta"], true).tfScore;
    const tfHigh = scoreTextMatch(md("alpha beta alpha alpha beta " + "filler ".repeat(17)), "n.md", mdPaths, ["alpha", "beta"], true).tfScore;
    expect(tfHigh).toBeGreaterThan(tfLow);

    const tfShort = scoreTextMatch(md("alpha beta " + "pad ".repeat(10)), "n.md", mdPaths, ["alpha", "beta"], true).tfScore;
    const tfLong = scoreTextMatch(md("alpha beta " + "pad ".repeat(200)), "n.md", mdPaths, ["alpha", "beta"], true).tfScore;
    expect(tfShort).toBeGreaterThan(tfLong);

    // Exact BM25 TF formula spot-check: 2 occurrences in 500 words (checks k1 and avg) and in 1,000 words (checks b).
    const doc500 = md("alpha alpha " + "pad ".repeat(498));
    expect(scoreTextMatch(doc500, "x.md", mdPaths, ["alpha"], true).tfScore).toBeCloseTo((2 * 2.2) / (2 + 1.2), 10);
    const doc1000 = md("alpha alpha " + "pad ".repeat(998));
    expect(scoreTextMatch(doc1000, "x.md", mdPaths, ["alpha"], true).tfScore).toBeCloseTo(4.4 / 4.1, 10);

    // Heading match still computes tfScore instead of returning early.
    const headingScore = scoreTextMatch(md("# Alpha\n\nalpha alpha"), "x.md", mdPaths, ["alpha"], true);
    expect(headingScore.band).toBe(0);
    expect(headingScore.tfScore).toBeGreaterThan(0);

    // Empty / stale doc returns tfScore 0 (while keeping nameHits).
    const emptyScore = scoreTextMatch(md(""), "alpha.md", mdPaths, ["alpha"], true);
    expect(emptyScore).toEqual({ band: 5, nameHits: 1, tfScore: 0 });

    // compareRankedTextHits + mergeRankedTextBatches order: own > band > exact-before-form > nameHits > tfScore > updated_at DESC > id ASC.
    const mk = (id: string, path: string, updated_at: string) => ({ id, path, name: id, updated_at });
    const ownHit = { row: mk("own", "u/own", "2020-01-01T00:00:00.000Z"), ...mk("own", "u/own", "2020-01-01T00:00:00.000Z"), band: 4 as const, isForm: true, nameHits: 0, tfScore: 0 };
    const formB2 = { row: mk("f2", "s/f2", "2020-01-01T00:00:00.000Z"), ...mk("f2", "s/f2", "2020-01-01T00:00:00.000Z"), band: 2 as const, isForm: true, nameHits: 0, tfScore: 2 };
    const exactB3 = { row: mk("e3", "s/e3", "2025-01-01T00:00:00.000Z"), ...mk("e3", "s/e3", "2025-01-01T00:00:00.000Z"), band: 3 as const, isForm: false, nameHits: 2, tfScore: 3 };
    const exactB2 = { row: mk("e2", "s/e2", "2020-01-01T00:00:00.000Z"), ...mk("e2", "s/e2", "2020-01-01T00:00:00.000Z"), band: 2 as const, isForm: false, nameHits: 0, tfScore: 0 };
    const formB3Name = { row: mk("f3n", "s/f3n", "2020-01-01T00:00:00.000Z"), ...mk("f3n", "s/f3n", "2020-01-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 2, tfScore: 1 };
    const formB3Tf = { row: mk("f3t", "s/f3t", "2020-01-01T00:00:00.000Z"), ...mk("f3t", "s/f3t", "2020-01-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 2 };
    const formB3Low = { row: mk("f3l", "s/f3l", "2025-01-01T00:00:00.000Z"), ...mk("f3l", "s/f3l", "2025-01-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 1 };
    // Time tie-break: newer with greater id beats older with smaller id.
    const tNew = { row: mk("z-new", "s/z-new", "2025-06-01T00:00:00.000Z"), ...mk("z-new", "s/z-new", "2025-06-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 0.5 };
    const tOld = { row: mk("a-old", "s/a-old", "2024-06-01T00:00:00.000Z"), ...mk("a-old", "s/a-old", "2024-06-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 0.5 };
    // Id tie-break: equal in everything else, given in reverse order.
    const idZ = { row: mk("z-id", "s/z-id", "2023-06-01T00:00:00.000Z"), ...mk("z-id", "s/z-id", "2023-06-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 0.5 };
    const idA = { row: mk("a-id", "s/a-id", "2023-06-01T00:00:00.000Z"), ...mk("a-id", "s/a-id", "2023-06-01T00:00:00.000Z"), band: 3 as const, isForm: true, nameHits: 1, tfScore: 0.5 };
    const ovExactOld = mk("oe", "s/oe", "2020-01-01T00:00:00.000Z");
    const ovFormNew = mk("of", "s/of", "2026-01-01T00:00:00.000Z");
    const ovOwnOld = mk("oo", "u/oo", "2019-01-01T00:00:00.000Z");

    // When exact.unscored is empty, scored exact and forms merge together; unscored forms follow (own first).
    const mergedAllScored = mergeRankedTextBatches(
      { scored: [exactB3, exactB2], unscored: [] },
      { scored: [ownHit, formB2, formB3Low, formB3Tf, formB3Name, tOld, tNew, idZ, idA], unscored: [ovFormNew, ovOwnOld] },
      "u",
    );
    expect(mergedAllScored.map(r => r.id)).toEqual([
      "own", "e2", "f2", "e3", "f3n", "f3t", "f3l", "z-new", "a-old", "a-id", "z-id", "oo", "of",
    ]);
    expect(compareRankedTextHits(exactB2, formB2, "u")).toBeLessThan(0);

    // When exact.unscored is non-empty, ALL exact hits (scored then unscored) precede ALL word forms.
    const mergedExactCap = mergeRankedTextBatches(
      { scored: [exactB3], unscored: [ovExactOld] },
      { scored: [formB2], unscored: [ovFormNew] },
      "u",
    );
    expect(mergedExactCap.map(r => r.id)).toEqual(["e3", "oe", "f2", "of"]);
  });

  test("SR6, SR16, SC7: partialNeedOf, compilePartialNameMatcher, popcount8, scorePartialMatch, comparePartialTextHits, and buildPassage partial", () => {
    expect(partialNeedOf(0)).toBeNull();
    expect(partialNeedOf(1)).toBeNull();
    expect(partialNeedOf(2)).toBeNull();
    expect(partialNeedOf(3)).toBe(2);
    expect(partialNeedOf(4)).toBe(2);
    expect(partialNeedOf(5)).toBe(3);
    expect(partialNeedOf(6)).toBe(3);
    expect(partialNeedOf(7)).toBe(4);
    expect(partialNeedOf(8)).toBe(4);

    // Deduplication keeps each word's last occurrence so last-word prefix applies cleanly.
    const dupMatcher = compilePartialNameMatcher(["alpha", "beta", "gamma", "alpha"],);
    expect(dupMatcher.uniqueSlots).toEqual([1, 2, 3]);
    expect(dupMatcher.uniqueWords).toEqual(["beta", "gamma", "alpha"]);
    expect(popcount8(dupMatcher.nameMaskOf("alphabet-beta.md"))).toBe(2);
    const trMatcher = compilePartialNameMatcher(["ogrenci", "isik", "yedek"]);
    expect(popcount8(trMatcher.nameMaskOf("Öğrenci Işık.md"))).toBe(2);

    const mdPaths: SearchPath[] = [{ name: "text", parts: ["text"], kind: "string" }];
    const md = (text: string): JsonObject => ({ name: "doc.md", type: "atom.file.markdown", text });
    const q = "offline backup schedule restore playbook";
    const w = wordsOf(strip(q));
    const plan = englishFormQueryPlan(q, w);

    // Name + text union counts distinct words once (backup in name AND text counts once).
    const sAll = scorePartialMatch(md("## Offline backup\n\nTest restore weekly."), "backup-runbook.md", mdPaths, w, true, {
      includeName: true,
      includeText: true,
      formPlan: plan,
    });
    expect(sAll.matchedWords).toBe(3);
    expect(sAll.nameMatchedWords).toBe(1);
    expect(sAll.bodyMatchedWords).toBe(3);

    // Name-only vs text-only scoping.
    const sTextOnly = scorePartialMatch(md("Offline restore only."), "backup-schedule.md", mdPaths, w, true, {
      includeName: false,
      includeText: true,
      formPlan: plan,
    });
    expect(sTextOnly.matchedWords).toBe(2);
    expect(sTextOnly.nameMatchedWords).toBe(0);

    const sNameOnly = scorePartialMatch(md("Offline restore schedule."), "backup-schedule.md", mdPaths, w, true, {
      includeName: true,
      includeText: false,
      formPlan: plan,
    });
    expect(sNameOnly.matchedWords).toBe(2);
    expect(sNameOnly.bodyMatchedWords).toBe(0);

    // More matched words wins over better band.
    const mk = (id: string, updated_at: string) => ({ id, path: `s/${id}`, name: id, updated_at });
    const moreWords = { ...mk("mw", "2020-01-01T00:00:00.000Z"), matchedWords: 4, band: 4 as const, isForm: true, nameHits: 0, tfScore: 0 };
    const fewerHeading = { ...mk("fh", "2025-01-01T00:00:00.000Z"), matchedWords: 3, band: 0 as const, isForm: false, nameHits: 2, tfScore: 5 };
    expect(comparePartialTextHits(moreWords, fewerHeading, "u")).toBeLessThan(0);

    // buildPassage partial highlights matched subset and ignores missing word.
    const pRes = buildPassage(md("## Offline backup\n\nVerify restore drills weekly."), mdPaths, w, {
      isMarkdown: true,
      formPlan: plan,
      partial: true,
    });
    expect(pRes.heading).toBe("Offline backup");
    expect(pRes.heading_matched?.map(([s, e]) => pRes.heading!.slice(s, e))).toEqual(["Offline", "backup"]);
    expect(pRes.matched.map(([s, e]) => pRes.passage.slice(s, e))).toEqual(["restore"]);
    expect(matchPartialNameIn("backup-runbook.md", w).map(([s, e]) => "backup-runbook.md".slice(s, e))).toEqual(["backup"]);
    expect(matchPartialNameIn("café_backup.md", ["cafe", "backup"]).map(([s, e]) => "café_backup.md".slice(s, e))).toEqual(["café", "backup"]);
  });
});

// SM1, SM2c, SM3, SM4, SM5a, SR14, SR16, SR17: unit and integration tests for `query` any-of
// content-word passage planning, local BM25 ranking, `SM3` words certainty, and SQLite/PG parity.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strip, wordsOf } from "./fold";
import { Kernel } from "./kernel";
import { bestQueryDoorMatch, buildQueryDoorMatcher, extractQueryWordPlan, rankQueryWordPassages } from "./query-words";
import { PostgresKernel } from "./postgres";
import { withSearchBounds } from "./search-rank";
import { loadSeedFresh } from "../server/seed/upgrade";
import { snapshotOf } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { SECRET_FOLDERS } from "../server/atoms";

const SEED = snapshotOf(seedText as unknown as string, "seed/system.yaml");

const silentLog = { info() {}, error() {} };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES;
const pgTest = PG_URL ? test : test.skip;

async function setupSqlite() {
  const dir = mkdtempSync(join(tmpdir(), "atom-ask-words-"));
  const kernel = await Kernel.open(join(dir, "atom.db"), { unindexed: SECRET_FOLDERS });
  await loadSeedFresh(kernel, SEED, silentLog);
  const rootUser = (await kernel.byUrn("user/root"))!.id;
  const types = (await kernel.byUrn("types"))!;
  await kernel.create(
    {
      parent_id: types.id,
      doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
    },
    rootUser,
  );
  const userdirs = (await kernel.byUrn("userdirs"))!;
  const cleanup = async () => {
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { kernel, rootUser, userdirs, cleanup };
}

describe("ask-words pure planner and BM25 scorer (SM3, SM5a)", () => {
  test("drops common stopwords, keeps 12 longest content words in original order, and expands English forms", () => {
    const q =
      "How do we configure an automatic backup rotation policy for postgresql databases across multiple regional clusters without losing historical snapshots?";
    const plan = extractQueryWordPlan(q);
    expect(plan.contentWords.length).toBe(12);
    // Longest words kept (short words like "we", "do", "for" dropped; "lose" dropped before longer terms).
    expect(plan.contentWords).toContain("postgresql");
    expect(plan.contentWords).toContain("historical");
    expect(plan.contentWords).toContain("configure");
    expect(plan.contentWords).toContain("snapshots");
    expect(plan.contentWords).not.toContain("how");
    expect(plan.contentWords).not.toContain("the");
    expect(plan.contentWords).not.toContain("for");

    const formsPlan = extractQueryWordPlan("What about rotating backups?");
    const rotSlot = formsPlan.slots.find(s => s.word === "rotating")!;
    expect(rotSlot.forms.has("rotate") || rotSlot.forms.has("rotated") || rotSlot.forms.has("rotating")).toBe(true);
  });

  test("SM3 words certainty: exact name=high, >=2 all words in passage=middling, 1 word in body=low vs name/heading=middling", () => {
    const paths = [{ name: "text", parts: ["text"], kind: "string" as const }];
    const base = { path: ["root", "a"], type: "atom.file.markdown", updated_at: "2026-01-01T00:00:00.000Z", paths, nameEqualsQuery: false };

    // Exact name match -> high (even with empty text).
    const planEq = extractQueryWordPlan("Deployment Guide");
    const eqHits = rankQueryWordPassages(
      [{ ...base, id: "eq1", name: "Deployment Guide", doc: { name: "Deployment Guide", type: "atom.file.markdown", text: "" } }],
      planEq,
    );
    expect(eqHits[0]?.sure).toBe("high");
    expect(eqHits[0]?.score).toBeNull();

    // 2+ content words all in one passage -> middling.
    const plan2 = extractQueryWordPlan("How is the database backup done?");
    const twoHits = rankQueryWordPassages(
      [
        {
          ...base,
          id: "d1",
          name: "Ops Notes",
          doc: {
            name: "Ops Notes",
            type: "atom.file.markdown",
            text: "# Storage\n\nRun the database backup every night.\n\n# Other\n\nUnrelated text about bicycles.",
          },
        },
        {
          ...base,
          id: "d2",
          name: "Partial Note",
          doc: {
            name: "Partial Note",
            type: "atom.file.markdown",
            text: "# Storage\n\nOnly mentions database here.",
          },
        },
      ],
      plan2,
    );
    expect(twoHits.find(h => h.id === "d1")?.sure).toBe("middling");
    expect(twoHits.find(h => h.id === "d2")?.sure).toBe("low");

    // Single content word alone: low if only in body, middling if in name or heading.
    const plan1 = extractQueryWordPlan("What about deployment?");
    const oneHits = rankQueryWordPassages(
      [
        { ...base, id: "bodyOnly", name: "Weekly", doc: { name: "Weekly", type: "atom.file.markdown", text: "# Friday\n\nWe finished the deployment cleanly." } },
        { ...base, id: "inHeading", name: "Weekly", doc: { name: "Weekly", type: "atom.file.markdown", text: "# Deployment\n\nEverything went fine." } },
        { ...base, id: "inName", name: "Deployment Checklist", doc: { name: "Deployment Checklist", type: "atom.file.markdown", text: "# Steps\n\nVerify health." } },
      ],
      plan1,
    );
    expect(oneHits.find(h => h.id === "bodyOnly")?.sure).toBe("low");
    expect(oneHits.find(h => h.id === "inHeading")?.sure).toBe("middling");
    expect(oneHits.find(h => h.id === "inName")?.sure).toBe("middling");
  });

  test("strips frontmatter queries:, skips link-only bullet lists, and caps at 1 passage per atom", () => {
    const plan = extractQueryWordPlan("tulip garden maintenance schedule");
    const paths = [{ name: "text", parts: ["text"], kind: "string" as const }];
    const md = [
      "---",
      "queries:",
      '  - "tulip garden maintenance schedule secret query line"',
      "---",
      "# Links",
      "- [[Tulip]]",
      "- [[Garden]]",
      "- [[Schedule]]",
      "# First",
      "Tulip garden maintenance schedule starts in early autumn.",
      "# Second",
      "Tulip garden maintenance continues with dry bulb storage.",
      "# Third",
      "Tulip maintenance repeats every single spring season.",
    ].join("\n");

    const hits = rankQueryWordPassages(
      [
        {
          id: "n1",
          path: ["u", "n1"],
          name: "Flowers",
          type: "atom.file.markdown",
          updated_at: "2026-01-01T00:00:00.000Z",
          doc: { name: "Flowers", type: "atom.file.markdown", text: md },
          paths,
          nameEqualsQuery: false,
        },
      ],
      plan,
      { limit: 10 },
    );
    expect(hits.length).toBe(1);
    expect(hits.every(h => !h.text.includes("secret query line"))).toBe(true);
    expect(hits.every(h => h.heading !== "Links")).toBe(true);
  });

  test("SM13: skips raw fields passages while matching date/from/state metadata beside body passages only", () => {
    const paths = [
      { name: "fields", parts: ["fields"], kind: "fields" as const },
      { name: "text", parts: ["text"], kind: "string" as const },
    ];
    const doc = {
      name: "StatusNote.md",
      type: "atom.file.markdown",
      text: "# Body\nQuarterly launch checklist for the mobile client.",
      fields: {
        tags: ["secret-tag-only"],
        queries: ["raw frontmatter query only"],
        summary: "raw summary only",
        date: "2027-03-14",
        from: "Elena",
        state: "approved",
      },
    };

    // Raw tags/queries/summary in `doc.fields` never produce a passage hit.
    const tagHits = rankQueryWordPassages(
      [{ id: "n1", path: ["u", "n1"], name: doc.name, type: doc.type, updated_at: "2027-01-01T00:00:00.000Z", doc, paths, nameEqualsQuery: false }],
      extractQueryWordPlan("secret-tag-only"),
      { limit: 5 },
    );
    expect(tagHits).toEqual([]);

    // `date`, `from`, and `state` match body passages without leaking metadata text into `hit.text`.
    const metaHits = rankQueryWordPassages(
      [{ id: "n1", path: ["u", "n1"], name: doc.name, type: doc.type, updated_at: "2027-01-01T00:00:00.000Z", doc, paths, nameEqualsQuery: false }],
      extractQueryWordPlan("Elena approved launch"),
      { limit: 5 },
    );
    expect(metaHits.length).toBe(1);
    expect(metaHits[0]!.heading).toBe("Body");
    expect(metaHits[0]!.text).toContain("Quarterly launch checklist");
    expect(metaHits[0]!.text).not.toContain("Elena");
    expect(metaHits[0]!.text).not.toContain("approved");
    expect(metaHits[0]!.text).not.toContain("secret-tag-only");
    expect(metaHits[0]!.allWordsInPassage).toBe(true);

    // Literal frontmatter key labels (`date`, `state`) never trigger false BM25 hits on body passages.
    const keyLabelHits = rankQueryWordPassages(
      [{ id: "n1", path: ["u", "n1"], name: doc.name, type: doc.type, updated_at: "2027-01-01T00:00:00.000Z", doc, paths, nameEqualsQuery: false }],
      extractQueryWordPlan("date state"),
      { limit: 5 },
    );
    expect(keyLabelHits).toEqual([]);
  });

  test("SM13: a note with only properties falls back to doc.fields excluding tags and queries only", () => {
    const paths = [
      { name: "fields", parts: ["fields"], kind: "fields" as const },
      { name: "text", parts: ["text"], kind: "string" as const },
    ];
    const doc = {
      name: "ContactCard.md",
      type: "atom.file.markdown",
      text: "---\ntags:\n  - secret-tag\nqueries:\n  - hidden door prompt\nsummary: Primary vendor contact for EU logistics\nemail: elena@example.test\n---\n",
      fields: {
        tags: ["secret-tag"],
        queries: ["hidden door prompt"],
        summary: "Primary vendor contact for EU logistics",
        email: "elena@example.test",
        state: "active",
      },
    };
    const cand = { id: "c1", path: ["u", "c1"], name: doc.name, type: doc.type, updated_at: "2027-01-01T00:00:00.000Z", doc, paths, nameEqualsQuery: false };

    // Matches `summary` and other properties as real passage text.
    const summaryHits = rankQueryWordPassages([cand], extractQueryWordPlan("EU logistics vendor"), { limit: 5 });
    expect(summaryHits.length).toBe(1);
    expect(summaryHits[0]!.isFieldsFallback).toBe(true);
    expect(summaryHits[0]!.text).toContain("Primary vendor contact for EU logistics");
    expect(summaryHits[0]!.text).toContain("elena@example.test");
    expect(summaryHits[0]!.text).not.toContain("secret-tag");
    expect(summaryHits[0]!.text).not.toContain("hidden door prompt");

    // `tags` are excluded completely; under SM15, `queries:` match at `low` certainty returning fallback properties (never the query text).
    expect(rankQueryWordPassages([cand], extractQueryWordPlan("secret-tag"), { limit: 5 })).toEqual([]);
    const doorWordHits = rankQueryWordPassages([cand], extractQueryWordPlan("hidden door prompt"), { limit: 5 });
    expect(doorWordHits.length).toBe(1);
    expect(doorWordHits[0]!.sure).toBe("low");
    expect(doorWordHits[0]!.text).toContain("Primary vendor contact for EU logistics");
    expect(doorWordHits[0]!.text).not.toContain("hidden door prompt");

    // Does not double-count `state` when already present in the fallback passage:
    // its BM25 score matches a single-occurrence non-metadata token (`Rotterdam` / `logistics`).
    const stateHits = rankQueryWordPassages([cand], extractQueryWordPlan("active"), { limit: 5 });
    const nonMetaHits = rankQueryWordPassages([cand], extractQueryWordPlan("logistics"), { limit: 5 });
    expect(stateHits.length).toBe(1);
    expect(stateHits[0]!.text).toContain("active");
    expect(stateHits[0]!.bm25).toBeCloseTo(nonMetaHits[0]!.bm25, 10);
  });

  test("keeps content-like words (two, work, find, keep) so short questions keep >=2 words for middling", () => {
    expect(extractQueryWordPlan("two jobs").contentWords).toEqual(["two", "jobs"]);
    expect(extractQueryWordPlan("how we work").contentWords).toEqual(["work"]);
    expect(extractQueryWordPlan("find my keys").contentWords).toEqual(["find", "keys"]);
    expect(extractQueryWordPlan("keep secrets safe").contentWords).toEqual(["keep", "secrets", "safe"]);
  });

  test("SM15: reads up to 256 queries (32 KiB cap) at low certainty returning body text, ignoring 257+", () => {
    const qs: string[] = [];
    for (let i = 1; i <= 257; i++) {
      if (i === 200) qs.push(`  - "amberqtwohundred unique phrase"`);
      else if (i === 257) qs.push(`  - "beyondlimitqtwofiveseven phrase"`);
      else qs.push(`  - "fillerquery_${i}"`);
    }
    const text = `---\nqueries:\n${qs.join("\n")}\n---\n\n# Overview\n\nActual body paragraph for the reader.\n`;
    const doc = { name: "Doors.md", type: "atom.file.markdown", text };
    const paths = [{ name: "text", parts: ["text"], kind: "string" as const }];
    const cand = { id: "d1", path: ["u", "d1"], name: doc.name, type: doc.type, updated_at: "2027-01-01T00:00:00.000Z", doc, paths, nameEqualsQuery: false };

    // 200th query finds the note via opening body passage at `low` certainty, zero frontmatter leak.
    const hit200 = rankQueryWordPassages([cand], extractQueryWordPlan("amberqtwohundred unique phrase"), { limit: 5 });
    expect(hit200.length).toBe(1);
    expect(hit200[0]!.sure).toBe("low");
    expect(hit200[0]!.text).toContain("Actual body paragraph for the reader.");
    expect(hit200[0]!.text).not.toContain("amberqtwohundred");
    expect(hit200[0]!.text).not.toContain("fillerquery_");

    // 257th query is ignored.
    expect(rankQueryWordPassages([cand], extractQueryWordPlan("beyondlimitqtwofiveseven"), { limit: 5 })).toEqual([]);

    // Byte ceiling (32 KiB): entry after a 32 KiB prefix is not read even when index < 256.
    const byteQs = Array.from({ length: 85 }, (_, i) => `  - "${"x".repeat(390)}_${i}"`); // 85 unique entries (~33.4 KiB > 32 KiB)
    byteQs.push(`  - "pastbyteceilingtoken"`);
    const byteDoc = { name: "BigDoors.md", type: "atom.file.markdown", text: `---\nqueries:\n${byteQs.join("\n")}\n---\n\n# Body\n\nSafe body.\n` };
    const byteCand = { id: "d2", path: ["u", "d2"], name: byteDoc.name, type: byteDoc.type, updated_at: "2027-01-01T00:00:00.000Z", doc: byteDoc, paths, nameEqualsQuery: false };
    expect(rankQueryWordPassages([byteCand], extractQueryWordPlan("pastbyteceilingtoken"), { limit: 5 })).toEqual([]);

    // Existing body `middling` certainty is never downgraded when a frontmatter query also matches.
    const bodyMatch = rankQueryWordPassages([cand], extractQueryWordPlan("actual body paragraph"), { limit: 5 });
    expect(bodyMatch[0]!.sure).toBe("middling");
    const bothMatch = rankQueryWordPassages([cand], extractQueryWordPlan("actual body amberqtwohundred"), { limit: 5 });
    expect(bothMatch[0]!.sure).toBe("low");
    const bodyWithBonus = {
      ...cand,
      doc: { ...doc, text: `---\nqueries:\n  - "actual body"\n---\n\n# Overview\n\nActual body paragraph for the reader.\n` },
    };
    const bodyBoth = rankQueryWordPassages([bodyWithBonus], extractQueryWordPlan("actual body"), { limit: 5 });
    expect(bodyBoth[0]!.sure).toBe("middling");

    // Mixed ASCII/uppercase (`I` -> `i`) and non-ASCII/Turkish/accented doors match identically.
    const intlDoc = {
      name: "Intl.md",
      type: "atom.file.markdown",
      text: `---\nqueries:\n  - "INVENTORY sync CHECK"\n  - "İstanbul café rehberi"\n---\n\n# Info\n\nGeneral note body.\n`,
    };
    const intlCand = { id: "d3", path: ["u", "d3"], name: intlDoc.name, type: intlDoc.type, updated_at: "2027-01-01T00:00:00.000Z", doc: intlDoc, paths, nameEqualsQuery: false };
    const asciiUpperHit = rankQueryWordPassages([intlCand], extractQueryWordPlan("inventory check"), { limit: 5 });
    expect(asciiUpperHit.length).toBe(1);
    expect(asciiUpperHit[0]!.sure).toBe("low");
    expect(asciiUpperHit[0]!.matchedWords).toBe(2);
    expect(asciiUpperHit[0]!.text).toContain("General note body.");
    const trHit = rankQueryWordPassages([intlCand], extractQueryWordPlan("istanbul cafe"), { limit: 5 });
    expect(trHit.length).toBe(1);
    expect(trHit[0]!.sure).toBe("low");
    expect(trHit[0]!.matchedWords).toBe(2);
    expect(trHit[0]!.doorOnly).toBe(true);
    expect(trHit[0]!.text).toContain("General note body.");
    // Single line mixing an ASCII token before a non-ASCII token resets cleanly to full Unicode fallback.
    const mixedDoc = {
      name: "Mixed.md",
      type: "atom.file.markdown",
      text: `---\nqueries:\n  - "inventory café"\n---\n\n# Info\n\nMixed line body.\n`,
    };
    const mixedCand = { id: "d4", path: ["u", "d4"], name: mixedDoc.name, type: mixedDoc.type, updated_at: "2027-01-01T00:00:00.000Z", doc: mixedDoc, paths, nameEqualsQuery: false };
    const mixedHit = rankQueryWordPassages([mixedCand], extractQueryWordPlan("inventory cafe"), { limit: 5 });
    expect(mixedHit.length).toBe(1);
    expect(mixedHit[0]!.matchedWords).toBe(2);
    expect(mixedHit[0]!.doorOnly).toBe(true);
    expect(mixedHit[0]!.text).toContain("Mixed line body.");
  });
});

async function runCommonAndInvarianceSuite(
  kernel: Kernel,
  rootUser: string,
  userdirsId: string,
  engine: "sqlite" | "postgres",
) {
  const users = (await kernel.byUrn("users"))!;
  const rbac = (await kernel.byUrn("rbac"))!;
  const roles = (await kernel.byUrn("roles"))!;
  const roleReader = await kernel.create({ parent_id: roles.id, doc: { name: `ask-inv-reader-${engine}`, type: "atom.role" } }, rootUser);
  for (const perm of ["atom.get", "atom.list", "system.get", "system.list"]) {
    await kernel.create(
      { parent_id: roleReader.id, doc: { name: (await kernel.byUrn(`permission/${perm}`))!.id, type: "atom.role.permission" } },
      rootUser,
    );
  }
  const alice = await kernel.create({ parent_id: users.id, doc: { name: `inv-alice-${engine}`, type: "atom.user" } }, rootUser);
  const bob = await kernel.create({ parent_id: users.id, doc: { name: `inv-bob-${engine}`, type: "atom.user" } }, rootUser);
  const aliceRoot = await kernel.create({ parent_id: null, doc: { name: `AliceRoot-${engine}`, type: "atom.folder" } }, rootUser);
  const aliceList = await kernel.create({ parent_id: rbac.id, doc: { name: aliceRoot.id, type: "atom.rbac" } }, rootUser);
  await kernel.create({ parent_id: aliceList.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
  await kernel.create({ parent_id: aliceList.id, doc: { name: rootUser, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);

  const bobRoot = await kernel.create({ parent_id: null, doc: { name: `BobRoot-${engine}`, type: "atom.folder" } }, rootUser);
  const bobList = await kernel.create({ parent_id: rbac.id, doc: { name: bobRoot.id, type: "atom.rbac" } }, rootUser);
  await kernel.create({ parent_id: bobList.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
  await kernel.create({ parent_id: bobList.id, doc: { name: rootUser, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);

  const userdirsList =
    (await kernel.child(rbac.id, userdirsId)) ??
    (await kernel.create({ parent_id: rbac.id, doc: { name: userdirsId, type: "atom.rbac" } }, rootUser));
  await kernel.create({ parent_id: userdirsList.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
  const aliceInUd = await kernel.create({ parent_id: userdirsId, doc: { name: `AliceUD-${engine}`, type: "atom.folder" } }, rootUser);
  const closedInUd = await kernel.create({ parent_id: userdirsId, doc: { name: `BobUD-${engine}`, type: "atom.folder" } }, rootUser);
  const closedUdList = await kernel.create({ parent_id: rbac.id, doc: { name: closedInUd.id, type: "atom.rbac" } }, rootUser);
  await kernel.create({ parent_id: closedUdList.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
  await kernel.create({ parent_id: closedUdList.id, doc: { name: rootUser, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);

  // Batch helper for fast SQLite & PG setup.
  const insertNotes = async (parentId: string, prefix: string, count: number, textOf: (i: number) => string) => {
    const batch = 250;
    for (let b = 0; b < count; b += batch) {
      await kernel.transaction(async tx => {
        const end = Math.min(count, b + batch);
        for (let i = b; i < end; i++) {
          await tx.create(
            { parent_id: parentId, doc: { name: `${prefix}-${String(i).padStart(5, "0")}`, type: "atom.file.markdown", text: textOf(i) } },
            rootUser,
          );
        }
      });
    }
  };

  // --- Test 2 (SR16 hidden-note invariance): 1,500 own notes vs +3,000 closed notes ---
  await insertNotes(aliceInUd.id, "own-ud", 1_500, i => `# Entry\n\nCommon alpha note entry number ${i}.`);
  const beforeUd = await kernel.queryWordSearchAs(alice.id, "atom.get", "alpha", { limit: 10 });
  expect(beforeUd.hits.length).toBe(10);

  // Add 3,000 closed notes in Bob's folder under `userdirs` (same visible root -> places road)
  // AND 3,000 closed notes in Bob's sibling root (separate root -> spans exclude Bob on every road).
  await insertNotes(closedInUd.id, "closed-ud", 3_000, i => `# Secret\n\nCommon alpha secret entry number ${i}.`);
  const afterUd = await kernel.queryWordSearchAs(alice.id, "atom.get", "alpha", { limit: 10 });
  expect(JSON.stringify(afterUd.hits)).toBe(JSON.stringify(beforeUd.hits));

  // Sibling root under `placesMost: 0` (index road): Bob's 3,000 closed notes in BobRoot must not affect Alice.
  await insertNotes(aliceRoot.id, "own-root", 1_500, i => `# Entry\n\nCommon beta note entry number ${i}.`);
  const beforeIdx = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(alice.id, "atom.get", "beta", { limit: 10 }),
  );
  expect(beforeIdx.hits.length).toBe(10);
  await insertNotes(bobRoot.id, "closed-root", 3_000, i => `# Secret\n\nCommon beta secret entry number ${i}.`);
  const afterIdx = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(alice.id, "atom.get", "beta", { limit: 10 }),
  );
  expect(JSON.stringify(afterIdx.hits)).toBe(JSON.stringify(beforeIdx.hits));

  // --- Test 1a (all-common intersection) ---
  // 2,200 notes with "project", 2,200 with "meeting", 2,200 with "budget", plus 1 newer note with all three.
  const icFolder = await kernel.create({ parent_id: userdirsId, doc: { name: `IC-${engine}`, type: "atom.folder" } }, rootUser);
  await insertNotes(icFolder.id, "proj", 2_200, i => `# P\n\nQuarterly project status item ${i}.`);
  await insertNotes(icFolder.id, "meet", 2_200, i => `# M\n\nWeekly meeting agenda item ${i}.`);
  await insertNotes(icFolder.id, "budg", 2_200, i => `# B\n\nAnnual budget sheet item ${i}.`);
  const allThree = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "AllThree", type: "atom.file.markdown", text: "# Summary\n\nThe project meeting budget alignment is finalized." } },
    rootUser,
  );
  // Default places road:
  const icPlaces = await kernel.queryWordSearchAs(rootUser, "atom.get", "project meeting budget", {
    limit: 5,
    place: { under: icFolder.id },
  });
  expect(icPlaces.hits[0]?.id).toBe(allThree.id);
  expect(icPlaces.hits[0]?.sure).toBe("middling");
  // Index road (`placesMost: 0`):
  const icIndex = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "project meeting budget", {
      limit: 5,
      place: { under: icFolder.id },
    }),
  );
  expect(icIndex.hits[0]?.id).toBe(allThree.id);
  expect(icIndex.hits[0]?.sure).toBe("middling");

  // --- Test 1b (rare + common cut-word re-check) ---
  // Under `placesMost: 0`: `icFolder` already has >2,000 notes holding "item" (so ONLY ONE slot
  // is over cap and the "together" intersection query does NOT start). Add an older note with
  // BOTH "zephyrquasar" and "item", and a newer note with ONLY "zephyrquasar".
  const bothRareCommon = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "RarePlusItem", type: "atom.file.markdown", text: "# Both\n\nMentions zephyrquasar and item together." } },
    rootUser,
  );
  // Ensure `rareOnly` has a strictly newer updated_at / higher rowid.
  await Bun.sleep(5);
  await kernel.create(
    { parent_id: icFolder.id, doc: { name: "RareOnly", type: "atom.file.markdown", text: "# Only\n\nMentions zephyrquasar alone." } },
    rootUser,
  );
  const rcRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "zephyrquasar item", {
      limit: 5,
      place: { under: icFolder.id },
    }),
  );
  expect(rcRes.hits[0]?.id).toBe(bothRareCommon.id);
  expect(rcRes.hits[0]?.sure).toBe("middling");

  // --- Test 1b (other side): two words where only ONE is over cap ("item"), several rare-only
  // decoys are newer, and a third note holds both; still found and ranked #1 (no "together" query). ---
  const thirdBoth = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "ThirdBoth", type: "atom.file.markdown", text: "# Pair\n\nHolds quasarzeta and item together." } },
    rootUser,
  );
  await Bun.sleep(5);
  for (let i = 0; i < 5; i++) {
    await kernel.create(
      { parent_id: icFolder.id, doc: { name: `QuasarDecoy-${i}`, type: "atom.file.markdown", text: `# Decoy\n\nOnly quasarzeta decoy ${i}.` } },
      rootUser,
    );
  }
  const oneOverRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "quasarzeta item", {
      limit: 5,
      place: { under: icFolder.id },
    }),
  );
  expect(oneOverRes.hits[0]?.id).toBe(thirdBoth.id);
  expect(oneOverRes.hits[0]?.sure).toBe("middling");

  // --- Test 1c (one common word alone) ---
  await Bun.sleep(5);
  const newestItem = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "NewestItem", type: "atom.file.markdown", text: "# Fresh\n\nNew item." } },
    rootUser,
  );
  const oneCommon = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "item", {
      limit: 5,
      place: { under: icFolder.id },
    }),
  );
  expect(oneCommon.more).toBe(true);
  expect(oneCommon.hits.length).toBe(5);
  if (engine === "sqlite") {
    expect(oneCommon.hits[0]?.id).toBe(newestItem.id);
  }

  // --- Test SR12 closed-notes-only parity ---
  // Words sitting ONLY in closed notes return `hits: []` and the same `more` as a word nobody wrote
  // (matching `SR12`: within `PLACES_MOST` hidden notes change neither results nor `more`).
  await kernel.create(
    { parent_id: closedInUd.id, doc: { name: "HiddenOnlyUd", type: "atom.file.markdown", text: "# Hidden\n\nUnique closedonlyudtoken phrase." } },
    rootUser,
  );
  const closedOnlyUd = await kernel.queryWordSearchAs(alice.id, "atom.get", "closedonlyudtoken", { limit: 5 });
  const absentUd = await kernel.queryWordSearchAs(alice.id, "atom.get", "nobodywrotethistoken", { limit: 5 });
  expect(closedOnlyUd.hits).toEqual([]);
  expect(closedOnlyUd.more).toBe(absentUd.more);

  await kernel.create(
    { parent_id: bobRoot.id, doc: { name: "HiddenOnlyRoot", type: "atom.file.markdown", text: "# Hidden\n\nUnique closedonlyroottoken phrase." } },
    rootUser,
  );
  const closedOnlyIdx = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(alice.id, "atom.get", "closedonlyroottoken", { limit: 5 }),
  );
  const absentIdx = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(alice.id, "atom.get", "nobodywrotethistoken", { limit: 5 }),
  );
  expect(closedOnlyIdx.hits).toEqual([]);
  expect(closedOnlyIdx.more).toBe(absentIdx.more);

  // --- Road 3 name-matching edge cases (Kernel Reviewer fixes) ---
  // Accented exact name ("Café" queried as "cafe"), punctuation-joined names ("Plan: Q1",
  // "Plan—notes", "foo:bar"), short 2-char name ("AI Guide"), and substring trap ("education plan").
  const cafeNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "Café", type: "atom.file.markdown", text: "# Drink\n\nEspresso." } },
    rootUser,
  );
  const colonNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "Plan: Q1", type: "atom.file.markdown", text: "# Notes\n\nSummary." } },
    rootUser,
  );
  const emdashNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "Schedule—notes", type: "atom.file.markdown", text: "# Body\n\nBlank." } },
    rootUser,
  );
  const joinNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "alpha:barbaz", type: "atom.file.markdown", text: "# Body\n\nBlank." } },
    rootUser,
  );
  const shortNameNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "AI Guide", type: "atom.file.markdown", text: "# Body\n\nOverview." } },
    rootUser,
  );
  const eduNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "Education Zyxwv", type: "atom.file.markdown", text: "# Body\n\nNo feline." } },
    rootUser,
  );
  const catNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: "Cat Zyxwv", type: "atom.file.markdown", text: "# Body\n\nFeline." } },
    rootUser,
  );

  const cafeRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "cafe", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(cafeRes.hits.some(h => h.id === cafeNote.id && h.sure === "high")).toBe(true);

  const colonRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "plan", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(colonRes.hits.some(h => h.id === colonNote.id && h.sure === "middling")).toBe(true);

  const emdashRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "schedule", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(emdashRes.hits.some(h => h.id === emdashNote.id && h.sure === "middling")).toBe(true);

  if (engine === "postgres") {
    const joinRes = await withSearchBounds({ placesMost: 0 }, () =>
      kernel.queryWordSearchAs(rootUser, "atom.get", "barbaz", { limit: 5, place: { under: icFolder.id } }),
    );
    expect(joinRes.hits.some(h => h.id === joinNote.id && h.sure === "middling")).toBe(true);
  }

  const aiRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "ai", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(aiRes.hits.some(h => h.id === shortNameNote.id && h.sure === "middling")).toBe(true);

  const catRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "cat zyxwv", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(catRes.hits[0]?.id).toBe(catNote.id);
  expect(catRes.hits.find(h => h.id === eduNote.id)?.matchedWords).toBe(1);

  // --- SM15 parity: 200th query found at low certainty with body text; 257th finds nothing ---
  const doorLines = Array.from({ length: 257 }, (_, i) => {
    const n = i + 1;
    if (n === 200) return `  - "sm15twohundred${engine}"`;
    if (n === 257) return `  - "sm15twofiveseven${engine}"`;
    return `  - "sm15pad${n}"`;
  });
  const doorNote = await kernel.create(
    {
      parent_id: icFolder.id,
      doc: {
        name: `SM15Doors-${engine}.md`,
        type: "atom.file.markdown",
        text: `---\nqueries:\n${doorLines.join("\n")}\n---\n\n# Guide\n\nVisible SM15 body content.\n`,
      },
    },
    rootUser,
  );
  const hit200 = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", `sm15twohundred${engine}`, { limit: 5, place: { under: icFolder.id } }),
  );
  expect(hit200.hits.length).toBe(1);
  expect(hit200.hits[0]!.id).toBe(doorNote.id);
  expect(hit200.hits[0]!.sure).toBe("low");
  expect(hit200.hits[0]!.text).toContain("Visible SM15 body content.");
  expect(hit200.hits[0]!.text).not.toContain("sm15twohundred");

  const miss257 = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", `sm15twofiveseven${engine}`, { limit: 5, place: { under: icFolder.id } }),
  );
  expect(miss257.hits).toEqual([]);

  // --- Supplementary-plane prefix upper bound (`\u{10FFFF}`) ---
  const emojiNote = await kernel.create(
    { parent_id: icFolder.id, doc: { name: `zz😀 ${engine}`, type: "atom.file.markdown", text: "# E\n\nPlain." } },
    rootUser,
  );
  const emojiRes = await withSearchBounds({ placesMost: 0 }, () =>
    kernel.queryWordSearchAs(rootUser, "atom.get", "zz", { limit: 5, place: { under: icFolder.id } }),
  );
  expect(emojiRes.hits.some(h => h.id === emojiNote.id)).toBe(true);
}

describe("queryWordSearchAs integration (SQLite + PostgreSQL parity)", () => {
  test("SQLite finds >100-char questions, respects permissions/filters, and hides secret folders", async () => {
    const { kernel, rootUser, userdirs, cleanup } = await setupSqlite();
    try {
      const users = (await kernel.byUrn("users"))!;
      const rbac = (await kernel.byUrn("rbac"))!;
      const roles = (await kernel.byUrn("roles"))!;
      const roleReader = await kernel.create({ parent_id: roles.id, doc: { name: "ask-reader", type: "atom.role" } }, rootUser);
      for (const perm of ["atom.get", "atom.list"]) {
        await kernel.create(
          { parent_id: roleReader.id, doc: { name: (await kernel.byUrn(`permission/${perm}`))!.id, type: "atom.role.permission" } },
          rootUser,
        );
      }
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice", type: "atom.user" } }, rootUser);
      const bob = await kernel.create({ parent_id: users.id, doc: { name: "bob", type: "atom.user" } }, rootUser);

      const userdirsList =
        (await kernel.child(rbac.id, userdirs.id)) ??
        (await kernel.create({ parent_id: rbac.id, doc: { name: userdirs.id, type: "atom.rbac" } }, rootUser));
      await kernel.create({ parent_id: userdirsList.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
      await kernel.create({ parent_id: userdirsList.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);

      const publicFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "Public", type: "atom.folder" } }, rootUser);
      const secretFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "Private", type: "atom.folder" } }, rootUser);
      const privList = await kernel.create({ parent_id: rbac.id, doc: { name: secretFolder.id, type: "atom.rbac" } }, rootUser);
      await kernel.create({ parent_id: privList.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);

      const target = await kernel.create(
        {
          parent_id: publicFolder.id,
          doc: {
            name: "Cluster Rotation",
            type: "atom.file.markdown",
            text: "# Credentials\n\nRotate the postgresql replication certificate every ninety days before expiry during maintenance windows.",
          },
        },
        rootUser,
      );
      await kernel.create(
        {
          parent_id: secretFolder.id,
          doc: {
            name: "Secret Credentials",
            type: "atom.file.markdown",
            text: "# Credentials\n\nRotate the postgresql replication certificate every ninety days before expiry with bob's hidden key.",
          },
        },
        rootUser,
      );

      // > 100 code-point question succeeds (unlike findAs which caps at 100 cp).
      const longQ =
        "Please explain our standard operating procedure for rotating the postgresql replication certificate before expiry during scheduled maintenance windows?";
      expect([...longQ].length).toBeGreaterThan(100);

      const res = await kernel.queryWordSearchAs(alice.id, "atom.get", longQ, {
        limit: 5,
        from: publicFolder.id,
      });
      expect(res.hits.length).toBeGreaterThan(0);
      expect(res.hits[0]?.id).toBe(target.id);
      expect(res.hits.some(h => h.name === "Secret Credentials")).toBe(false);
      expect(res.hits[0]?.score).toBeNull();

      // `under` filter limits scope properly.
      const scoped = await kernel.queryWordSearchAs(alice.id, "atom.get", longQ, {
        limit: 5,
        from: publicFolder.id,
        place: { under: secretFolder.id },
      });
      expect(scoped.hits.length).toBe(0);

      // `bob` with `from: secretFolder.id` sees Secret Credentials.
      const bobRes = await kernel.queryWordSearchAs(bob.id, "atom.get", longQ, {
        limit: 5,
        from: secretFolder.id,
      });
      expect(bobRes.hits.length).toBe(1);
      expect(bobRes.hits[0]?.name).toBe("Secret Credentials");

      // Without a grant on `secretFolder`'s own `atom.rbac` list, even `rootUser` only sees `target`.
      const rootBefore = await kernel.queryWordSearchAs(rootUser, "atom.get", longQ, { limit: 5 });
      expect(rootBefore.hits.length).toBe(1);
      expect(rootBefore.hits[0]?.id).toBe(target.id);

      // Once granted on `privList`, `rootUser` sees both.
      await kernel.create({ parent_id: privList.id, doc: { name: rootUser, type: "atom.rbac.user", role_id: roleReader.id } }, rootUser);
      const rootRes = await kernel.queryWordSearchAs(rootUser, "atom.get", longQ, { limit: 5 });
      expect(rootRes.hits.length).toBe(2);

      // Narrow road (`under: smallFolder.id`) finds a note by a common word and matches English forms in atom names.
      const smallFolder = await kernel.create({ parent_id: publicFolder.id, doc: { name: "Small", type: "atom.folder" } }, rootUser);
      const nameFormNote = await kernel.create(
        {
          parent_id: smallFolder.id,
          doc: {
            name: "Rotation Guide",
            type: "atom.file.markdown",
            text: "# Overview\n\nSimple note inside a narrow folder.",
          },
        },
        rootUser,
      );
      const underCommon = await kernel.queryWordSearchAs(alice.id, "atom.get", "note", {
        limit: 5,
        from: publicFolder.id,
        place: { under: smallFolder.id },
      });
      expect(underCommon.hits.length).toBe(1);
      expect(underCommon.hits[0]?.id).toBe(nameFormNote.id);

      const formNameRes = await kernel.queryWordSearchAs(alice.id, "atom.get", "rotating", {
        limit: 5,
        from: publicFolder.id,
      });
      expect(formNameRes.hits.some(h => h.id === nameFormNote.id && h.sure === "middling")).toBe(true);

      // Validation: > 1,000 cp rejected cleanly.
      await expect(kernel.queryWordSearchAs(alice.id, "atom.get", "a".repeat(1_001))).rejects.toThrow(/query/);
    } finally {
      await cleanup();
    }
  });

  test("ASCII fast path in bestQueryDoorMatch equals wordsOf(strip(q)) across 5,000 seeded lines", () => {
    const plans = [
      extractQueryWordPlan("How do I rotate postgresql TLS certificates before 2027?"),
      extractQueryWordPlan("backup 7 cafe inventory"),
      extractQueryWordPlan("single"),
      extractQueryWordPlan(
        "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu",
      ),
    ];
    const matchers = plans.map(p => ({
      slots: p.slots,
      matcher: buildQueryDoorMatcher(p.slots),
    }));

    const slowMatch = (q: string, slots: typeof plans[number]["slots"]): { matched: number; ratio: number } => {
      const toks = wordsOf(strip(q));
      if (toks.length === 0) return { matched: 0, ratio: 0 };
      let matched = 0;
      for (const slot of slots) {
        if (toks.some(t => slot.forms.has(t))) matched++;
      }
      if (matched === 0) return { matched: 0, ratio: 0 };
      return { matched, ratio: Math.min(1, matched / toks.length) };
    };

    // Deterministic xorshift32 PRNG.
    let state = 0x5eed15a1;
    const next = () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x100000000;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;

    const vocab = [
      "rotate", "rotating", "rotated", "ROTATE", "Rotation",
      "postgresql", "PostgreSQL", "TLS", "tls", "cert", "certificates", "certificate",
      "2027", "7", "0", "42", "backup", "backups", "cafe", "inventory", "single",
      "alpha", "BETA", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu",
      "don't", "v2_final", "foo.bar", "x-y-z", "`code`", "a", "B", "zz", "unmatched",
    ];
    const seps = [" ", "  ", "\t", "'", "_", ".", "-", "`", " - ", ", ", ": ", "/", "!", "?", "(", ")", ""];

    // Targeted edge lines plus 5,000 generated ASCII lines (letters, digits, apostrophes,
    // underscores, dots, hyphens, backquotes, tabs).
    const lines: string[] = [
      "",
      "   \t  ",
      "'_.-`\t",
      "don't_rotate.v2-2027\t`TLS`",
      "7\t7\t7",
      "SINGLE's.`certificates`-backup_inventory",
      "a_b.c-d'e`f\t7",
      "Rotate\tROTATING\trotated",
    ];
    for (let i = 0; i < 5_000; i++) {
      const nParts = 1 + Math.floor(next() * 8);
      let line = next() < 0.25 ? pick(seps) : "";
      for (let j = 0; j < nParts; j++) {
        if (next() < 0.12) {
          const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'_.-`\t ";
          const len = 1 + Math.floor(next() * 10);
          for (let k = 0; k < len; k++) line += chars[Math.floor(next() * chars.length)]!;
        } else {
          line += pick(vocab);
        }
        line += pick(seps);
      }
      lines.push(line);
    }

    for (const line of lines) {
      for (let idx = 0; idx < line.length; idx++) {
        expect(line.charCodeAt(idx)).toBeLessThan(0x80);
      }
      for (const { slots, matcher } of matchers) {
        const fast = bestQueryDoorMatch([line], matcher);
        const slow = slowMatch(line, slots);
        expect(fast.matched).toBe(slow.matched);
        expect(fast.ratio).toBe(slow.ratio);
      }
    }

    // Also verify non-ASCII and mixed ASCII+non-ASCII lines match the slow path.
    const mixedLines = ["inventory café", "café backup", "İzmir rotate", "zz😀 7", "TLS\tcafé's_backup"];
    for (const line of mixedLines) {
      for (const { slots, matcher } of matchers) {
        const fast = bestQueryDoorMatch([line], matcher);
        const slow = slowMatch(line, slots);
        expect(fast.matched).toBe(slow.matched);
        expect(fast.ratio).toBe(slow.ratio);
      }
    }
  });

  pgTest("PostgreSQL parity: queryWordSearchAs returns matching passages and enforces permissions and filters", async () => {
    const dbName = `atom_ask_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const base = new URL(PG_URL!);
    const admin = new Bun.SQL(base.toString());
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(PG_URL!);
    u.pathname = `/${dbName}`;
    const kernel = await PostgresKernel.open(u.toString(), { unindexed: SECRET_FOLDERS });
    try {
      await loadSeedFresh(kernel, SEED, silentLog);
      const rootUser = (await kernel.byUrn("user/root"))!.id;
      const userdirs = (await kernel.byUrn("userdirs"))!;
      const target = await kernel.create(
        {
          parent_id: userdirs.id,
          doc: {
            name: "Postgres Backup",
            type: "atom.file.markdown",
            text: "# Nightly Snapshots\n\nTake encrypted postgresql snapshots every night and verify restoration weekly.",
          },
        },
        rootUser,
      );
      const q = "How should we verify our encrypted postgresql snapshots and restoration schedule each week in production?";
      expect([...q].length).toBeGreaterThan(100);
      const res = await kernel.queryWordSearchAs(rootUser, "atom.get", q, { limit: 5 });
      expect(res.hits.length).toBeGreaterThan(0);
      expect(res.hits[0]?.id).toBe(target.id);
      expect(res.hits[0]?.score).toBeNull();

      // English form in atom name (`name_key` B-tree lookup: "rotating" matches "Rotation Guide").
      const rotNote = await kernel.create(
        {
          parent_id: userdirs.id,
          doc: {
            name: "Rotation Guide",
            type: "atom.file.markdown",
            text: "# Overview\n\nSimple note with no matching body word.",
          },
        },
        rootUser,
      );
      const rotRes = await kernel.queryWordSearchAs(rootUser, "atom.get", "rotating", { limit: 5 });
      expect(rotRes.hits.some(h => h.id === rotNote.id && h.sure === "middling")).toBe(true);
    } finally {
      await kernel.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.close();
    }
  });

  test("SQLite 1a/1b/1c + SR16 hidden-note invariance past FIND_READS=1,000", async () => {
    const { kernel, rootUser, userdirs, cleanup } = await setupSqlite();
    try {
      await runCommonAndInvarianceSuite(kernel, rootUser, userdirs.id, "sqlite");
    } finally {
      await cleanup();
    }
  }, 60_000);

  pgTest("PostgreSQL 1a/1b/1c + SR16 hidden-note invariance past FIND_READS=1,000", async () => {
    const dbName = `atom_ask_inv_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const base = new URL(PG_URL!);
    const admin = new Bun.SQL(base.toString());
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(PG_URL!);
    u.pathname = `/${dbName}`;
    const kernel = await PostgresKernel.open(u.toString(), { unindexed: SECRET_FOLDERS });
    try {
      await loadSeedFresh(kernel, SEED, silentLog);
      const rootUser = (await kernel.byUrn("user/root"))!.id;
      const userdirs = (await kernel.byUrn("userdirs"))!;
      await runCommonAndInvarianceSuite(kernel, rootUser, userdirs.id, "postgres");
    } finally {
      await kernel.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.close();
    }
  }, 120_000);
});

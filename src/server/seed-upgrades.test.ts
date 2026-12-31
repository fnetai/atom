// The rules of the seed's upgrades (SU1 to SU9).
// .justai/expert/contract/the-seed-upgrades.md

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type JsonObject } from "../../contract/model";
import { loadSnapshot, snapshotOf, type Snapshot, type SnapshotAtom } from "../../contract/snapshot";
import { asModel, Kernel } from "../kernel/kernel";
import { FORMAT } from "../kernel/store";
import { fingerprintOf } from "./key";
import { seedAtomDigest, validateSeed, type SeedRevisionFixture, type SeedWideningsFile } from "./seed/check";
import { inferRevision, upgradeSeed } from "./seed/upgrade";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { guardOf } from "./secrets";
import { hashOf, keepPassword } from "./store/passwords";
import { makeSession } from "./store/sessions";
import { SEED, start } from "./start";

const tempRoot = mkdtempSync(join(tmpdir(), "atom-seed-upgrades-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

let storeSeq = 0;
const newStorePath = (label: string) => join(tempRoot, `${label}-${++storeSeq}.sqlite`);
const newFilesDir = (label: string) => join(tempRoot, `files-${label}-${++storeSeq}`);

const fixturePath = (name: string) => Bun.fileURLToPath(new URL(`../kernel/fixtures/${name}`, import.meta.url));
const seedText = readFileSync(SEED, "utf8");
const actualSeed = snapshotOf(seedText, "seed/system.yaml");
const actualFixture = JSON.parse(
  readFileSync(Bun.fileURLToPath(new URL("./fixtures/seed-revision.json", import.meta.url)), "utf8"),
) as SeedRevisionFixture;
const actualWidenings = (
  Bun.YAML.parse(readFileSync(Bun.fileURLToPath(new URL("../../seed/widenings.yaml", import.meta.url)), "utf8")) as SeedWideningsFile
).widenings;

const TEST_KEY = "11".repeat(32);
const WRONG_KEY = "22".repeat(32);

function captureLog(): { log: Log; lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    log: {
      info: line => lines.push(line),
      error: line => errors.push(line),
    },
  };
}

/** Cuts `actualSeed` to only atoms introduced at or before `rev`, clearing future `changed` marks. */
function seedAtRevision(rev: number): Snapshot {
  const atoms = actualSeed.atoms
    .filter(a => (a.since ?? 1) <= rev)
    .map(a => {
      const copy = structuredClone(a);
      if (copy.changed !== undefined && copy.changed > rev) delete copy.changed;
      return copy;
    });
  return { version: actualSeed.version, revision: rev, atoms };
}

/** Copies a kernel format fixture and re-fingerprints it with `TEST_KEY` so `start()` accepts it. */
async function copyFixtureWithKey(name: string, keyHex = TEST_KEY): Promise<string> {
  const file = newStorePath(name.replace(".sqlite", ""));
  copyFileSync(fixturePath(name), file);
  const k = await Kernel.open(file, { durability: "normal" });
  try {
    await k.setKeyFingerprint(fingerprintOf(Buffer.from(keyHex, "hex")));
  } finally {
    await k.close();
  }
  return file;
}

function cloneSeed(): Snapshot {
  return structuredClone(actualSeed);
}

describe("seed upgrades (SU1 to SU9)", () => {
  describe("SU1 and SU8: seed revisions, dependsOn, widenings, and fixture checks", () => {
    test("actual seed/system.yaml satisfies every SU1 and SU8 invariant", () => {
      const errors = validateSeed(actualSeed, actualFixture, actualWidenings, FORMAT);
      expect(errors).toEqual([]);
      expect(actualSeed.revision).toBe(17);
      expect(actualFixture.revision).toBe(17);
      expect(actualFixture.format).toBe(FORMAT);
      expect(actualSeed.atoms.every(a => typeof a.since === "number" && a.since >= 1 && a.since <= 17)).toBe(true);
    });

    test("SU1: snapshot loader ignores revision, since, and changed", async () => {
      const k = await Kernel.open();
      try {
        const res = await loadSnapshot(asModel(k), actualSeed);
        expect(res.created).toBe(actualSeed.atoms.length);
        expect(await k.seedRevision()).toBeNull();
      } finally {
        await k.close();
      }
    });

    test("SU8: refuses missing since, out-of-range since/changed, and file diff without higher revision", () => {
      const noSince = cloneSeed();
      delete noSince.atoms[0]!.since;
      expect(validateSeed(noSince, actualFixture, actualWidenings, FORMAT).some(e => e.includes("since"))).toBe(true);

      const badSince = cloneSeed();
      badSince.atoms[0]!.since = 99;
      expect(validateSeed(badSince, actualFixture, actualWidenings, FORMAT).some(e => e.includes("since"))).toBe(true);

      const badChanged = cloneSeed();
      const target = badChanged.atoms.find(a => a.urn === "type/vault")!;
      target.changed = target.since;
      expect(validateSeed(badChanged, actualFixture, actualWidenings, FORMAT).some(e => e.includes("changed"))).toBe(true);

      const noRevBump = cloneSeed();
      const typeAtom = noRevBump.atoms.find(a => a.urn === "type/vault")!;
      typeAtom.doc.note = "edited without revision bump";
      const errs = validateSeed(noRevBump, actualFixture, actualWidenings, FORMAT);
      expect(errs.some(e => e.includes("without a higher revision"))).toBe(true);

      const missingChangedMark = cloneSeed();
      missingChangedMark.revision = 18;
      const t2 = missingChangedMark.atoms.find(a => a.urn === "type/vault")!;
      t2.doc.note = "changed without changed mark";
      expect(validateSeed(missingChangedMark, actualFixture, actualWidenings, FORMAT).some(e => e.includes("without changed === 18"))).toBe(true);

      // Added atom without since === revision, and added atom without higher revision.
      const addedBadSince = cloneSeed();
      addedBadSince.revision = 18;
      const folderType = addedBadSince.atoms.find(a => a.urn === "type/atom.folder")!;
      addedBadSince.atoms.push({
        id: "904",
        parent_id: "1",
        doc: { name: "added-wrong-since", type: "atom.folder", system: true },
        config: null,
        urn: "app/added-wrong-since",
        dependsOn: ["1", folderType.id],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(addedBadSince, actualFixture, actualWidenings, FORMAT).some(e => e.includes("since === 18"))).toBe(true);

      const addedNoBump = cloneSeed();
      addedNoBump.atoms.push({
        id: "905",
        parent_id: "1",
        doc: { name: "added-no-bump", type: "atom.folder", system: true },
        config: null,
        urn: "app/added-no-bump",
        dependsOn: ["1", folderType.id],
        deferredDependsOn: [],
        since: 12,
      });
      expect(validateSeed(addedNoBump, actualFixture, actualWidenings, FORMAT).some(e => e.includes("without a higher revision"))).toBe(true);

      // Tampering with or removing `changed` on an unchanged atom is refused.
      const tamperedChanged = cloneSeed();
      const runEntry = tamperedChanged.atoms.find(a => a.urn === "type/run.entry")!;
      delete runEntry.changed;
      expect(validateSeed(tamperedChanged, actualFixture, actualWidenings, FORMAT).some(e => e.includes("changed mark altered"))).toBe(true);
    });

    test("SU8: refuses changed on people's kinds other than settings, rename, retype, move, and changed urn", () => {
      const changedUser = cloneSeed();
      changedUser.revision = 17;
      const rootUser = changedUser.atoms.find(a => a.urn === "user/root")!;
      rootUser.doc.note = "nope";
      rootUser.changed = 17;
      expect(validateSeed(changedUser, actualFixture, actualWidenings, FORMAT).some(e => e.includes("people's kind atom.user"))).toBe(true);

      const renamed = cloneSeed();
      renamed.revision = 17;
      const t = renamed.atoms.find(a => a.urn === "type/vault")!;
      t.doc.name = "vault.renamed";
      t.changed = 17;
      expect(validateSeed(renamed, actualFixture, actualWidenings, FORMAT).some(e => e.includes("renamed"))).toBe(true);

      const retyped = cloneSeed();
      retyped.revision = 17;
      const f = retyped.atoms.find(a => a.urn === "apps")!;
      f.doc.type = "atom.folder";
      f.changed = 17;
      expect(validateSeed(retyped, actualFixture, actualWidenings, FORMAT).some(e => e.includes("retyped"))).toBe(true);

      const moved = cloneSeed();
      moved.revision = 17;
      const m = moved.atoms.find(a => a.urn === "vault")!;
      m.parent_id = null;
      m.changed = 17;
      expect(validateSeed(moved, actualFixture, actualWidenings, FORMAT).some(e => e.includes("moved"))).toBe(true);

      const changedUrn = cloneSeed();
      changedUrn.revision = 17;
      const u = changedUrn.atoms.find(a => a.urn === "type/vault")!;
      u.urn = "type/vault2";
      u.changed = 17;
      expect(validateSeed(changedUrn, actualFixture, actualWidenings, FORMAT).some(e => e.includes("urn changed"))).toBe(true);

      // Giving a urn to an atom that had `urn: null` IS allowed (SU4, SU8).
      const givenUrn = cloneSeed();
      givenUrn.revision = 18;
      const legacy = givenUrn.atoms.find(a => a.id === "107")!;
      legacy.urn = "app/atom-legacy";
      legacy.changed = 18;
      expect(validateSeed(givenUrn, actualFixture, actualWidenings, FORMAT)).toEqual([]);
    });

    test("SU8: refuses missing type in dependsOn, W18-requestable urn, non-admin urn-less parent, and people's kind under older parent", () => {
      const missingDep = cloneSeed();
      const v = missingDep.atoms.find(a => a.urn === "vault")!;
      v.dependsOn = v.dependsOn.filter(d => d !== "180");
      expect(validateSeed(missingDep, actualFixture, actualWidenings, FORMAT).some(e => e.includes("must be in dependsOn"))).toBe(true);

      const badUrn = cloneSeed();
      badUrn.revision = 17;
      badUrn.atoms.push({
        id: "900",
        parent_id: "1",
        doc: { name: "custom", type: "atom.folder", system: true },
        config: null,
        urn: "custom/bad",
        dependsOn: ["1", "26"],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(badUrn, actualFixture, actualWidenings, FORMAT).some(e => e.includes("W18"))).toBe(true);

      const urnlessPublic = cloneSeed();
      urnlessPublic.revision = 17;
      const reg = urnlessPublic.atoms.find(a => a.urn === "registry")!;
      const folderType = urnlessPublic.atoms.find(a => a.urn === "type/atom.folder")!;
      urnlessPublic.atoms.push({
        id: "901",
        parent_id: reg.id,
        doc: { name: "public-thing", type: "atom.folder", system: true },
        config: null,
        urn: null,
        dependsOn: [reg.id, folderType.id],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(urnlessPublic, actualFixture, actualWidenings, FORMAT).some(e => e.includes("non-administrators may write"))).toBe(true);

      // Urn-less atom under dedicated/secret/userdirs places (`vault`, `userdirs`) also refused.
      const urnlessVault = cloneSeed();
      urnlessVault.revision = 17;
      const vaultParent = urnlessVault.atoms.find(a => a.urn === "vault")!;
      urnlessVault.atoms.push({
        id: "906",
        parent_id: vaultParent.id,
        doc: { name: "sneaky", type: "atom.folder", system: true },
        config: null,
        urn: null,
        dependsOn: [vaultParent.id, folderType.id],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(urnlessVault, actualFixture, actualWidenings, FORMAT).some(e => e.includes("non-administrators may write"))).toBe(true);

      const urnlessUserdirs = cloneSeed();
      urnlessUserdirs.revision = 17;
      const userdirsParent = urnlessUserdirs.atoms.find(a => a.urn === "userdirs")!;
      urnlessUserdirs.atoms.push({
        id: "907",
        parent_id: userdirsParent.id,
        doc: { name: "sneaky-dir", type: "atom.folder", system: true },
        config: null,
        urn: null,
        dependsOn: [userdirsParent.id, folderType.id],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(urnlessUserdirs, actualFixture, actualWidenings, FORMAT).some(e => e.includes("non-administrators may write"))).toBe(true);

      const userUnderOlder = cloneSeed();
      userUnderOlder.revision = 17;
      const usersFolder = userUnderOlder.atoms.find(a => a.urn === "users")!;
      const userType = userUnderOlder.atoms.find(a => a.urn === "type/atom.user")!;
      userUnderOlder.atoms.push({
        id: "902",
        parent_id: usersFolder.id,
        doc: { name: "bot", type: "atom.user", system: true },
        config: null,
        urn: "user/bot",
        dependsOn: [usersFolder.id, userType.id],
        deferredDependsOn: [],
        since: 17,
      });
      expect(validateSeed(userUnderOlder, actualFixture, actualWidenings, FORMAT).some(e => e.includes("older parent"))).toBe(true);
    });

    test("SU8: refuses new sign-in key that turns a way on or loosens tries, unlisted role widening, and new secret/kept folder without higher format", () => {
      const signInOn = cloneSeed();
      signInOn.revision = 17;
      const s1 = signInOn.atoms.find(a => a.urn === "settings/sign-in")!;
      (s1.doc.ways as JsonObject).magic = true;
      s1.changed = 17;
      expect(validateSeed(signInOn, actualFixture, actualWidenings, FORMAT).some(e => e.includes("ways.magic"))).toBe(true);

      const signInOff = cloneSeed();
      signInOff.revision = 18;
      const s2 = signInOff.atoms.find(a => a.urn === "settings/sign-in")!;
      (s2.doc.ways as JsonObject).magic = false;
      s2.changed = 18;
      expect(validateSeed(signInOff, actualFixture, actualWidenings, FORMAT)).toEqual([]);

      const looserTries = cloneSeed();
      looserTries.revision = 17;
      const s3 = looserTries.atoms.find(a => a.urn === "settings/sign-in")!;
      (s3.doc.tries as JsonObject).bonus_free = 10;
      s3.changed = 17;
      expect(validateSeed(looserTries, actualFixture, actualWidenings, FORMAT).some(e => e.includes("tries.bonus_free"))).toBe(true);

      // Existing sign-in keys cannot be turned on or loosened; non-boolean/empty-object new keys refused.
      const turnOnProvider = cloneSeed();
      turnOnProvider.revision = 17;
      const s4 = turnOnProvider.atoms.find(a => a.urn === "settings/sign-in")!;
      (s4.doc.ways as JsonObject).provider = true;
      s4.changed = 17;
      expect(validateSeed(turnOnProvider, actualFixture, actualWidenings, FORMAT).some(e => e.includes("ways.provider"))).toBe(true);

      const raiseFreeTries = cloneSeed();
      raiseFreeTries.revision = 17;
      const s5 = raiseFreeTries.atoms.find(a => a.urn === "settings/sign-in")!;
      (s5.doc.tries as JsonObject).free = 99;
      s5.changed = 17;
      expect(validateSeed(raiseFreeTries, actualFixture, actualWidenings, FORMAT).some(e => e.includes("tries.free"))).toBe(true);

      const lowerWait = cloneSeed();
      lowerWait.revision = 17;
      const s6 = lowerWait.atoms.find(a => a.urn === "settings/sign-in")!;
      (s6.doc.tries as JsonObject).longest_wait_seconds = 60;
      s6.changed = 17;
      expect(validateSeed(lowerWait, actualFixture, actualWidenings, FORMAT).some(e => e.includes("tries.longest_wait_seconds"))).toBe(true);

      const emptyObjWay = cloneSeed();
      emptyObjWay.revision = 17;
      const s7 = emptyObjWay.atoms.find(a => a.urn === "settings/sign-in")!;
      (s7.doc.ways as JsonObject).magic = {};
      s7.changed = 17;
      expect(validateSeed(emptyObjWay, actualFixture, actualWidenings, FORMAT).some(e => e.includes("ways.magic"))).toBe(true);

      const waitNamedTries = cloneSeed();
      waitNamedTries.revision = 17;
      const s8 = waitNamedTries.atoms.find(a => a.urn === "settings/sign-in")!;
      (s8.doc.tries as JsonObject).wait_free = 100;
      s8.changed = 17;
      expect(validateSeed(waitNamedTries, actualFixture, actualWidenings, FORMAT).some(e => e.includes("tries.wait_free"))).toBe(true);

      // Giving a secret/kept urn to an existing urn-less atom requires format > fixture.format.
      const giveSecretUrn = cloneSeed();
      giveSecretUrn.revision = 17;
      const legacyFolder = giveSecretUrn.atoms.find(a => a.id === "107")!;
      legacyFolder.urn = "vault";
      legacyFolder.changed = 17;
      expect(validateSeed(giveSecretUrn, actualFixture, actualWidenings, FORMAT).some(e => e.includes("secret or kept urn"))).toBe(true);

      // Unlisted widening of an earlier role refused; listed widening accepted.
      const widening = cloneSeed();
      widening.revision = 18;
      const ownerRole = widening.atoms.find(a => a.urn === "role/owner")!;
      const rpType = widening.atoms.find(a => a.urn === "type/atom.role.permission")!;
      const flowRunPerm = widening.atoms.find(a => a.urn === "permission/flow.run")!;
      widening.atoms.push({
        id: "903",
        parent_id: ownerRole.id,
        doc: { name: flowRunPerm.id, type: "atom.role.permission", system: true },
        config: null,
        urn: null,
        dependsOn: [ownerRole.id, flowRunPerm.id, rpType.id],
        deferredDependsOn: [],
        since: 18,
      });
      expect(validateSeed(widening, actualFixture, actualWidenings, FORMAT).some(e => e.includes("widenings.yaml"))).toBe(true);
      expect(
        validateSeed(
          widening,
          actualFixture,
          [...actualWidenings, { id: "903", role: "role/owner", permission: "permission/flow.run", revision: 18, rule: "F2" }],
          FORMAT,
        ),
      ).toEqual([]);

      // New secret/kept folder requires format > fixture.format.
      const prevFixtureWithoutVault: SeedRevisionFixture = {
        ...structuredClone(actualFixture),
        revision: 11,
        format: 6,
      };
      delete prevFixtureWithoutVault.atoms["183"]; // vault folder
      delete prevFixtureWithoutVault.atoms["188"];
      delete prevFixtureWithoutVault.atoms["189"];
      const seedForVaultCheck = seedAtRevision(12);
      expect(
        validateSeed(seedForVaultCheck, prevFixtureWithoutVault, actualWidenings, 6).some(e => e.includes("store format above 6")),
      ).toBe(true);
      expect(validateSeed(seedForVaultCheck, prevFixtureWithoutVault, actualWidenings, 7)).toEqual([]);
      // Ensure helper export is exercised cleanly.
      expect(seedAtomDigest(actualSeed.atoms[0]!)).toBe(actualFixture.atoms[actualSeed.atoms[0]!.id]!.digest);
    });
  });

  describe("SU2: fresh store, pre-A45 fingerprintless stores, and stores ahead of the seed", () => {
    test("kernel seedRevision/setSeedRevision persists and validates whole numbers", async () => {
      const file = newStorePath("kernel-rev");
      const k1 = await Kernel.open(file, { durability: "normal" });
      try {
        expect(await k1.seedRevision()).toBeNull();
        await k1.setSeedRevision(0);
        expect(await k1.seedRevision()).toBe(0);
        await k1.setSeedRevision(12);
        expect(await k1.seedRevision()).toBe(12);
        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(k1.setSeedRevision(bad)).rejects.toThrow(AtomError);
        }
      } finally {
        await k1.close();
      }
      const k2 = await Kernel.open(file, { durability: "normal" });
      try {
        expect(await k2.seedRevision()).toBe(12);
      } finally {
        await k2.close();
      }
    });

    test("new store starts at the seed's revision and logs nothing on restart", async () => {
      const store = newStorePath("fresh");
      const files = newFilesDir("fresh");
      const firstLog = captureLog();
      const a1 = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        firstLog.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await a1.kernel.seedRevision()).toBe(17);
        expect(firstLog.lines.some(l => /^the seed: \d+ atoms made/.test(l))).toBe(true);
      } finally {
        await a1.stop();
      }

      const secondLog = captureLog();
      const a2 = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        secondLog.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await a2.kernel.seedRevision()).toBe(17);
        expect(secondLog.lines.some(l => l.startsWith("the seed:"))).toBe(false);
      } finally {
        await a2.stop();
      }
    });

    test("fingerprintless store holding another user is inferred and upgraded, never given the seed whole", async () => {
      const store = newStorePath("no-fp-user");
      const files = newFilesDir("no-fp-user");
      const k = await Kernel.open(store, { durability: "normal" });
      try {
        await loadSnapshot(asModel(k), seedAtRevision(11));
        expect(await k.keyFingerprint()).toBeNull();
        expect(await k.seedRevision()).toBeNull();
        // Add another user (alice) and customize sign-in settings + remove root's admin membership.
        const users = (await k.byUrn("users"))!;
        await k.create({ parent_id: users.id, doc: { name: "alice", type: "atom.user", system: true } });
        const settings = (await k.byUrn("settings/sign-in"))!;
        await k.update(settings.id, { doc: { ...settings.doc, ways: { password: true, passkey: false, totp: false, provider: false } } });
        const members = (await k.byUrn("group/administrators/members"))!;
        const root = (await k.byUrn("user/root"))!;
        const rootMember = (await k.child(members.id, root.id))!;
        await k.remove(rootMember.id);
      } finally {
        await k.close();
      }

      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(await atom.kernel.byUrn("vault")).not.toBeNull();
        // Settings kept admin's customization (not clobbered by loader step 2).
        expect(((await atom.kernel.byUrn("settings/sign-in"))!.doc.ways as JsonObject).passkey).toBe(false);
        // Removed root admin membership was NOT re-created!
        const members = (await atom.kernel.byUrn("group/administrators/members"))!;
        const root = (await atom.kernel.byUrn("user/root"))!;
        expect(await atom.kernel.child(members.id, root.id)).toBeNull();
        expect(cap.lines.some(l => l.includes("revision 11 (inferred) to 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });

    test("fingerprintless store holding only root with a sealed password is inferred and upgraded, never given the seed whole", async () => {
      const store = newStorePath("no-fp-sealed");
      const files = newFilesDir("no-fp-sealed");
      const keyBuf = Buffer.from(TEST_KEY, "hex");
      const k = await Kernel.open(store, { durability: "normal" });
      try {
        await loadSnapshot(asModel(k), seedAtRevision(11));
        expect(await k.keyFingerprint()).toBeNull();
        const root = (await k.byUrn("user/root"))!;
        await keepPassword(k, root.id, await hashOf(keyBuf, "a-long-enough-password-123"));
        // Customize sign-in settings so we prove step 2 never ran.
        const settings = (await k.byUrn("settings/sign-in"))!;
        await k.update(settings.id, { doc: { ...settings.doc, session: { idle_days: 7, latest_days: 30 } } });
      } finally {
        await k.close();
      }

      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(await atom.kernel.byUrn("vault")).not.toBeNull();
        expect(((await atom.kernel.byUrn("settings/sign-in"))!.doc.session as JsonObject).idle_days).toBe(7);
        expect(cap.lines.some(l => l.includes("revision 11 (inferred) to 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });

    test("fingerprintless store whose seed_revision is above this Atom's seed is left as it is", async () => {
      const store = newStorePath("no-fp-ahead");
      const files = newFilesDir("no-fp-ahead");
      const k = await Kernel.open(store, { durability: "normal" });
      try {
        await loadSnapshot(asModel(k), actualSeed);
        await k.setSeedRevision(20);
        expect(await k.keyFingerprint()).toBeNull();
      } finally {
        await k.close();
      }

      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(20);
        expect(cap.lines.some(l => l.includes("revision 20") && l.includes("revision 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });
  });

  describe("SU3: inferring older stores from kernel fixtures and historical revisions", () => {
    test("format-6 fixture inferred at 11, format-3 at 10, format-2 at 7", async () => {
      for (const [fixture, expectedRev] of [
        ["format-6.sqlite", 11],
        ["format-3.sqlite", 10],
        ["format-2.sqlite", 7],
      ] as const) {
        const file = await copyFixtureWithKey(fixture);
        const files = newFilesDir(fixture);
        const cap = captureLog();
        const atom = await start(
          testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
          cap.log,
          { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
        );
        try {
          expect(await atom.kernel.seedRevision()).toBe(17);
          expect(await atom.kernel.byUrn("vault")).not.toBeNull();
          expect(await atom.kernel.byUrn("recoveries")).not.toBeNull();
          expect(await atom.kernel.byUrn("runs")).not.toBeNull();
          expect(await atom.kernel.byUrn("type/run.roles")).not.toBeNull();
          expect(cap.lines.some(l => l.includes(`revision ${expectedRev} (inferred) to 17`))).toBe(true);
        } finally {
          await atom.stop();
        }
      }
    });

    test("AG1 format-9 fixture upgrades cleanly from seed revision 13 to 17 (non-inferred) adding agents, held, user.prefs, atom.file*, and registry/avioos", async () => {
      const file = await copyFixtureWithKey("format-9.sqlite");
      const files = newFilesDir("format-9.sqlite");
      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        const system = (await atom.kernel.byUrn("system"))!;
        for (const urn of ["agents", "held"]) {
          const folder = (await atom.kernel.byUrn(urn))!;
          expect([folder.parent_id, folder.type, folder.system]).toEqual([system.id, urn, true]);
        }
        for (const type of ["agents", "agent.owner", "atom.agent", "held", "held.owner", "atom.held_call"]) expect(await atom.kernel.byUrn(`type/${type}`)).not.toBeNull();
        expect(cap.lines.some(l => l.includes("revision 13 to 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });

    test("format-8 fixture upgrades cleanly from seed revision 12 to 17 (non-inferred) adding recoveries, agents, held, user.prefs, atom.file*, and registry/avioos", async () => {
      const file = await copyFixtureWithKey("format-8.sqlite");
      const files = newFilesDir("format-8.sqlite");
      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(await atom.kernel.byUrn("recoveries")).not.toBeNull();
        expect(await atom.kernel.byUrn("type/atom.recovery")).not.toBeNull();
        expect(cap.lines.some(l => l.includes("revision 12 to 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });

    test("store at revision 8 whose changes.read was removed is inferred at 7, permission made again and named", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), seedAtRevision(8));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        const changesRead = (await k.byUrn("permission/changes.read"))!;
        await k.remove(changesRead.id);

        expect(await inferRevision(k, actualSeed)).toBe(7);
        const cap = captureLog();
        const res = await upgradeSeed(k, actualSeed, cap.log);
        expect(res.from).toBe(7);
        expect(res.inferred).toBe(true);
        expect(await k.byUrn("permission/changes.read")).not.toBeNull();
        expect(cap.lines.some(l => l.includes("system/permissions/changes.read"))).toBe(true);
      } finally {
        await k.close();
      }
    });

    test("person's own type or folder at the name of a later seed atom does not raise inferred revision", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), seedAtRevision(11));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        const types = (await k.byUrn("types"))!;
        const system = (await k.byUrn("system"))!;
        // User-created atoms at the names of Rev 12's `vault` type and folder (without seed urns).
        await k.create({ parent_id: types.id, doc: { name: "vault", type: "atom.type" } });
        await k.create({ parent_id: system.id, doc: { name: "vault", type: "atom.folder" } });
        expect(await inferRevision(k, actualSeed)).toBe(11);
      } finally {
        await k.close();
      }
    });

    test("revision 2 store whose fnet.resource has no urn is found by place, given type/fnet.resource, and doc put back", async () => {
      // Build a revision-2 seed where `fnet.resource` and `fnet.resource.version` had no urn and pre-rev-3 docs.
      const rev2Seed = seedAtRevision(2);
      for (const id of ["84", "86"]) {
        const a = rev2Seed.atoms.find(x => x.id === id)!;
        a.urn = null;
        delete a.doc.extends;
        a.doc.legacy_rev2 = true;
      }
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), rev2Seed);
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        const types = (await k.byUrn("types"))!;
        const before = (await k.child(types.id, "fnet.resource"))!;
        expect(before.urn).toBeNull();

        const cap = captureLog();
        const res = await upgradeSeed(k, actualSeed, cap.log);
        expect(res.from).toBe(2);
        expect(res.to).toBe(17);
        const after = (await k.get(before.id))!;
        expect(after.urn).toBe("type/fnet.resource");
        expect(after.doc.extends).toBe("registry.entry");
        expect(after.doc.legacy_rev2).toBeUndefined();
        expect(cap.lines.some(l => l.includes("put back system/types/fnet.resource"))).toBe(true);
      } finally {
        await k.close();
      }
    });
  });

  describe("SU4: matching by urn and type", () => {
    test("role retyped by administrator is not taken as the seed's and not retyped back; root's directory put away is found by urn", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), seedAtRevision(4));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k.setSeedRevision(4);

        // Retype `role/owner` to `atom.folder` (switched off by admin, P12) — rev 5 tries to add `address.open` to it!
        const owner = (await k.byUrn("role/owner"))!;
        await k.update(owner.id, { doc: { name: "my-secret-disabled-owner", type: "atom.folder", system: true } });

        // Put `userdir/root` away under a custom name (A49).
        const rootDir = (await k.byUrn("userdir/root"))!;
        await k.update(rootDir.id, { doc: { ...rootDir.doc, name: "renamed-root-home-xyz" } });

        const cap = captureLog();
        const res = await upgradeSeed(k, actualSeed, cap.log);
        expect(res.to).toBe(17);

        // Retyped role stayed `atom.folder` with admin's name and gained NO child permission.
        const ownerAfter = (await k.get(owner.id))!;
        expect(ownerAfter.type).toBe("atom.folder");
        expect(ownerAfter.name).toBe("my-secret-disabled-owner");
        const addrOpen = (await k.byUrn("permission/address.open"))!;
        expect(await k.child(owner.id, addrOpen.id)).toBeNull();

        // Root's directory stayed intact at its urn without colliding.
        expect((await k.byUrn("userdir/root"))!.id).toBe(rootDir.id);
        expect((await k.byUrn("userdir/root"))!.name).toBe("renamed-root-home-xyz");

        // SU7: log names the seed's place, NEVER any administrator-chosen name!
        const joined = cap.lines.join("\n");
        expect(joined).toContain("not the seed's system/roles/owner");
        expect(joined).not.toContain("my-secret-disabled-owner");
        expect(joined).not.toContain("renamed-root-home-xyz");
      } finally {
        await k.close();
      }
    });

    test("SU4: place fallback never hijacks an admin-owned atom carrying another custom urn", async () => {
      const rev2Seed = seedAtRevision(2);
      for (const id of ["84", "86"]) {
        const a = rev2Seed.atoms.find(x => x.id === id)!;
        a.urn = null;
        delete a.doc.extends;
      }
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), rev2Seed);
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        const types = (await k.byUrn("types"))!;
        const fnetRes = (await k.child(types.id, "fnet.resource"))!;
        // Admin replaced/tagged it with a custom URN.
        await k.update(fnetRes.id, { doc: { ...fnetRes.doc, custom: "admin-owned" }, urn: "acme/my-resource" });

        const cap = captureLog();
        await upgradeSeed(k, actualSeed, cap.log);

        // Must NOT overwrite or steal its custom URN!
        const after = (await k.get(fnetRes.id))!;
        expect(after.urn).toBe("acme/my-resource");
        expect(after.doc.custom).toBe("admin-owned");
        expect(await k.byUrn("type/fnet.resource")).toBeNull();
      } finally {
        await k.close();
      }
    });
  });

  describe("SU5 and SU7: making new atoms, skipping removed/clashing/people's additions, updating definitions and settings", () => {
    test("SU5 (a): missing parent or reference skipped cleanly while rest of upgrade holds; person's type clash blocks both type and atoms of it", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), seedAtRevision(11));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k.setSeedRevision(11);

        // Place a person's own custom type named `vault` under `types` (no seed urn).
        const types = (await k.byUrn("types"))!;
        const customVaultType = await k.create({ parent_id: types.id, doc: { name: "vault", type: "atom.type", custom: "mine" } });

        // Remove `permissions` folder so `vault.read` and `vault.write` have a missing parent.
        // Wait: `permissions` is kept by P17 in kernel, so instead test missing parent with a synthetic rev 14 atom under a removed folder `services`!
        const services = (await k.byUrn("services"))!;
        await k.remove(services.id);

        const synthetic = cloneSeed();
        synthetic.revision = 17;
        const folderType = synthetic.atoms.find(a => a.urn === "type/atom.folder")!;
        synthetic.atoms.push({
          id: "910",
          parent_id: "6", // services (removed!)
          doc: { name: "sub-service", type: "atom.folder", system: true },
          config: null,
          urn: "service/sub",
          dependsOn: ["6", folderType.id],
          deferredDependsOn: [],
          since: 17,
        });

        const cap = captureLog();
        const res = await upgradeSeed(k, synthetic, cap.log);
        expect(res.to).toBe(17);
        expect(await k.seedRevision()).toBe(17);

        // Person's custom `types/vault` untouched; neither seed `type/vault` nor `vault` folder created!
        expect((await k.get(customVaultType.id))!.doc.custom).toBe("mine");
        expect(await k.byUrn("type/vault")).toBeNull();
        expect(await k.byUrn("vault")).toBeNull();
        // `service/sub` under removed `services` not made.
        expect(await k.byUrn("service/sub")).toBeNull();
        // Other rev 12 atoms (e.g. `permission/vault.read`, `type/run.secrets`) WERE made cleanly!
        expect(await k.byUrn("permission/vault.read")).not.toBeNull();
        expect(await k.byUrn("type/run.secrets")).not.toBeNull();

        const joined = cap.lines.join("\n");
        expect(joined).toContain("not made system/types/vault");
        expect(joined).toContain("not made system/vault");
        expect(joined).toContain("not made system/services/sub-service");
      } finally {
        await k.close();
      }
    });

    test("SU5 (a, c) & SU7: missing doc reference, urn clash on new atom, SU5 (c) missing ref skipped, and added role permission logged", async () => {
      // 1. Intact role/owner upgrading from rev 4 -> logs `added permission system/roles/owner/permission/address.open`.
      const k1 = await Kernel.open();
      try {
        await loadSnapshot(asModel(k1), seedAtRevision(4));
        await k1.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k1.setSeedRevision(4);

        const cap1 = captureLog();
        await upgradeSeed(k1, actualSeed, cap1.log);
        expect(cap1.lines.some(l => l.includes("added permission system/roles/owner/permission/address.open"))).toBe(true);
      } finally {
        await k1.close();
      }

      // 2. Missing doc reference on new atom (`since > R`), urn clash on new atom (`since > R`), and missing ref on `changed > R` definition.
      const k2 = await Kernel.open();
      try {
        await loadSnapshot(asModel(k2), actualSeed);
        await k2.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k2.setSeedRevision(12);

        // Remove `permission/flow.run` (reference target for a new `atom.role.permission` under existing `role/owner`).
        await k2.remove((await k2.byUrn("permission/flow.run"))!.id);
        // Occupy a future seed urn (`service/clashing`) with a user atom of a different type.
        await k2.create({ parent_id: (await k2.byUrn("system"))!.id, doc: { name: "occupier-name", type: "atom" }, urn: "service/clashing" });
        // Remove `app/atom`'s child `entity-schema` so a synthetic `changed: 14` on `app/atom` has a missing deferred ref.
        const appAtom = (await k2.byUrn("app/atom"))!;
        const legacy = (await k2.child(appAtom.id, "legacy"))!;
        await k2.remove((await k2.child(legacy.id, "entity-schema"))!.id);
        await k2.update(appAtom.id, { doc: { ...appAtom.doc, local_edit: "kept" } });

        const synthetic = cloneSeed();
        synthetic.revision = 17;
        const ownerRole = synthetic.atoms.find(a => a.urn === "role/owner")!;
        const rpType = synthetic.atoms.find(a => a.urn === "type/atom.role.permission")!;
        const flowRun = synthetic.atoms.find(a => a.urn === "permission/flow.run")!;
        const folderType = synthetic.atoms.find(a => a.urn === "type/atom.folder")!;
        synthetic.atoms.push(
          {
            id: "930",
            parent_id: ownerRole.id,
            doc: { name: flowRun.id, type: "atom.role.permission", system: true },
            config: null,
            urn: null,
            dependsOn: [ownerRole.id, flowRun.id, rpType.id],
            deferredDependsOn: [],
            since: 17,
          },
          {
            id: "931",
            parent_id: "1",
            doc: { name: "clashing-service", type: "atom.folder", system: true },
            config: null,
            urn: "service/clashing",
            dependsOn: ["1", folderType.id],
            deferredDependsOn: [],
            since: 17,
          },
        );
        const seedApp = synthetic.atoms.find(a => a.urn === "app/atom")!;
        seedApp.doc.touched = true;
        seedApp.changed = 17;

        const cap2 = captureLog();
        const res2 = await upgradeSeed(k2, synthetic, cap2.log);
        expect(res2.notMade).toBe(2);
        expect((await k2.get(appAtom.id))!.doc.local_edit).toBe("kept");
        const joined = cap2.lines.join("\n");
        expect(joined).toContain("not made system/roles/owner/permission/flow.run");
        expect(joined).toContain("not made system/clashing-service");
        expect(joined).toContain("not put back system/applications/atom (reference missing)");
        expect(joined).not.toContain("occupier-name");
      } finally {
        await k2.close();
      }
    });

    test("SU5 (a): never adds a grant to a grant list the store had, a grant list to an atom the store had, or a member to a group the store had", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), actualSeed);
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k.setSeedRevision(12);

        const synthetic = cloneSeed();
        synthetic.revision = 17;
        const rbacSystem = synthetic.atoms.find(a => a.urn === "rbac/system")!;
        const rbacFolder = synthetic.atoms.find(a => a.urn === "rbac")!;
        const authGroup = synthetic.atoms.find(a => a.urn === "group/authenticated")!;
        const adminMembers = synthetic.atoms.find(a => a.urn === "group/administrators/members")!;
        const guest = synthetic.atoms.find(a => a.urn === "user/guest")!;
        const ownerRole = synthetic.atoms.find(a => a.urn === "role/owner")!;
        const rbacType = synthetic.atoms.find(a => a.urn === "type/atom.rbac")!;
        const rbacGroupType = synthetic.atoms.find(a => a.urn === "type/atom.rbac.group")!;
        const memberType = synthetic.atoms.find(a => a.urn === "type/atom.group.member")!;
        const vaultFolder = synthetic.atoms.find(a => a.urn === "vault")!;

        // 1. Grant into existing grant list `rbac/system`
        synthetic.atoms.push({
          id: "920",
          parent_id: rbacSystem.id,
          doc: { name: authGroup.id, type: "atom.rbac.group", system: true, role_id: ownerRole.id },
          config: null,
          urn: null,
          dependsOn: [rbacSystem.id, authGroup.id, ownerRole.id, rbacGroupType.id],
          deferredDependsOn: [],
          since: 17,
        });
        // 2. Grant list for an existing atom `vault`
        synthetic.atoms.push({
          id: "921",
          parent_id: rbacFolder.id,
          doc: { name: vaultFolder.id, type: "atom.rbac", system: true },
          config: null,
          urn: "rbac/vault",
          dependsOn: [rbacFolder.id, vaultFolder.id, rbacType.id],
          deferredDependsOn: [],
          since: 17,
        });
        // 3. Member into existing group `group/administrators`
        synthetic.atoms.push({
          id: "922",
          parent_id: adminMembers.id,
          doc: { name: guest.id, type: "atom.group.member", system: true },
          config: null,
          urn: null,
          dependsOn: [adminMembers.id, guest.id, memberType.id],
          deferredDependsOn: [],
          since: 17,
        });

        const cap = captureLog();
        const res = await upgradeSeed(k, synthetic, cap.log);
        expect(res.made).toBe(0);
        expect(res.notMade).toBe(3);

        const realRbacSystem = (await k.byUrn("rbac/system"))!;
        const realAuth = (await k.byUrn("group/authenticated"))!;
        expect(await k.child(realRbacSystem.id, realAuth.id)).toBeNull();
        expect(await k.byUrn("rbac/vault")).toBeNull();
        const realAdminMembers = (await k.byUrn("group/administrators/members"))!;
        const realGuest = (await k.byUrn("user/guest"))!;
        expect(await k.child(realAdminMembers.id, realGuest.id)).toBeNull();
      } finally {
        await k.close();
      }
    });

    test("SU5 (b, c, d, f): removed membership/permission not remade, changed grant kept, changed type put back keeping name/type/system, settings gain missing keys off, user atoms left", async () => {
      const k = await Kernel.open();
      try {
        await loadSnapshot(asModel(k), seedAtRevision(11));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k.setSeedRevision(11);

        // (b) Remove root's membership in administrators, remove a role permission, change a grant's role.
        const adminMembers = (await k.byUrn("group/administrators/members"))!;
        const root = (await k.byUrn("user/root"))!;
        await k.remove((await k.child(adminMembers.id, root.id))!.id);

        const ownerRole = (await k.byUrn("role/owner"))!;
        const addrOpen = (await k.byUrn("permission/address.open"))!;
        await k.remove((await k.child(ownerRole.id, addrOpen.id))!.id);

        const rbacReg = (await k.byUrn("rbac/registry"))!;
        const adminGroup = (await k.byUrn("group/administrators"))!;
        const visitorRole = (await k.byUrn("role/visitor"))!;
        const regAdminGrant = (await k.child(rbacReg.id, adminGroup.id))!;
        await k.update(regAdminGrant.id, { doc: { ...regAdminGrant.doc, role_id: visitorRole.id } });

        // (c) Edit `type/run.entry` (which rev 12 changes) — also toggle its `system` to false to prove SU5(c) preserves stored system mark!
        const runEntryType = (await k.byUrn("type/run.entry"))!;
        await k.update(runEntryType.id, {
          doc: { name: runEntryType.name, type: runEntryType.type, custom_edit: true },
          config: { validations: [{ childs: ["run.roles"] }] },
        });

        // (d) Customize `settings/sign-in` (including an array) and prepare rev 14 adding `ways.magic: false` + `extra_list: ["a"]`.
        const signIn = (await k.byUrn("settings/sign-in"))!;
        await k.update(signIn.id, {
          doc: {
            ...signIn.doc,
            ways: { password: true, passkey: false, totp: false, provider: true },
            session: { idle_days: 3, latest_days: 15 },
            custom_tags: ["keep-me"],
          },
        });

        // (f) Create a user atom under `system` (a seed folder).
        const userAtom = await k.create({ parent_id: (await k.byUrn("system"))!.id, doc: { name: "my-custom-note-secret", type: "atom" } });

        const synthetic = cloneSeed();
        synthetic.revision = 17;
        const seedSignIn = synthetic.atoms.find(a => a.urn === "settings/sign-in")!;
        (seedSignIn.doc.ways as JsonObject).magic = false;
        seedSignIn.doc.custom_tags = ["should-not-replace"];
        seedSignIn.doc.extra_list = ["added"];
        seedSignIn.doc.nested_meta = { name: "nested-name", type: "nested-type", system: false };
        seedSignIn.changed = 17;

        const cap = captureLog();
        const res = await upgradeSeed(k, synthetic, cap.log);
        expect(res.from).toBe(11);
        expect(res.to).toBe(17);
        expect(res.putBack).toBe(1);
        expect(res.givenKeys).toBe(1);
        expect(res.notMadeAgain).toBe(2);

        // (b) Removed membership & permission NOT remade; changed grant role KEPT.
        expect(await k.child(adminMembers.id, root.id)).toBeNull();
        expect(await k.child(ownerRole.id, addrOpen.id)).toBeNull();
        expect((await k.get(regAdminGrant.id))!.doc.role_id).toBe(visitorRole.id);

        // (c) `type/run.entry` doc & config put back to seed, while stored `system: false`, `name`, `type` preserved!
        const reAfter = (await k.get(runEntryType.id))!;
        expect(reAfter.system).toBe(false);
        expect(reAfter.name).toBe("run.entry");
        expect(reAfter.type).toBe("atom.type");
        expect(reAfter.doc.custom_edit).toBeUndefined();
        expect(reAfter.config).toEqual(synthetic.atoms.find(a => a.urn === "type/run.entry")!.config);
        expect(cap.lines.some(l => l.includes("put back system/types/run.entry"))).toBe(true);

        // (d) Settings kept admin's values (and array) while gaining missing keys (`ways.magic: false`, `extra_list: ["added"]`).
        const siAfter = (await k.byUrn("settings/sign-in"))!.doc;
        expect((siAfter.ways as JsonObject).passkey).toBe(false);
        expect((siAfter.ways as JsonObject).provider).toBe(true);
        expect((siAfter.ways as JsonObject).magic).toBe(false);
        expect((siAfter.session as JsonObject).idle_days).toBe(3);
        expect(siAfter.custom_tags).toEqual(["keep-me"]);
        expect(siAfter.extra_list).toEqual(["added"]);
        expect(siAfter.nested_meta).toEqual({ name: "nested-name", type: "nested-type", system: false });

        // (f) User's own atom left untouched and never named in log (SU7).
        expect((await k.get(userAtom.id))!.name).toBe("my-custom-note-secret");
        expect(cap.lines.join("\n")).not.toContain("my-custom-note-secret");
      } finally {
        await k.close();
      }
    });
  });

  describe("SU6: concurrency, older Atom, rollback on failure, and key mismatch", () => {
    test("two Atoms starting at once on a store behind the seed produce one upgrade and one record of changes by null", async () => {
      const file = await copyFixtureWithKey("format-6.sqlite");
      const files1 = newFilesDir("race-1");
      const files2 = newFilesDir("race-2");
      const log1 = captureLog();
      const log2 = captureLog();

      const beforeChanges = await (async () => {
        const k = await Kernel.open(file, { durability: "normal" });
        try {
          return (await k.changes(0, 1000)).last;
        } finally {
          await k.close();
        }
      })();

      const [a1, a2] = await Promise.all([
        start(testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files1, AVIOOS_PORT: "0" }), log1.log, {
          fires: { readMs: 60_000, lookMs: 60_000 },
          flows: { lookMs: 60_000 },
        }),
        start(testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files2, AVIOOS_PORT: "0" }), log2.log, {
          fires: { readMs: 60_000, lookMs: 60_000 },
          flows: { lookMs: 60_000 },
        }),
      ]);

      try {
        expect(await a1.kernel.seedRevision()).toBe(17);
        expect(await a2.kernel.seedRevision()).toBe(17);
        // Exactly ONE of the two Atoms performed the upgrade and logged it!
        const upgraded1 = log1.lines.some(l => l.includes("revision 11 (inferred) to 17"));
        const upgraded2 = log2.lines.some(l => l.includes("revision 11 (inferred) to 17"));
        expect(upgraded1 !== upgraded2).toBe(true);

        // Changes recorded exactly once (31 seed creates + 1 seed update + 4 built-in app sync creates = 36 changes), all by `null` (C3)!
        const page = await a1.kernel.changes(beforeChanges, 100);
        expect(page.changes.length).toBe(36);
        expect(page.changes.every(c => c.by === null)).toBe(true);
      } finally {
        await Promise.all([a1.stop(), a2.stop()]);
      }
    });

    test("older Atom on a newer store leaves the store untouched, logs both revisions, and starts", async () => {
      const store = newStorePath("older-atom");
      const files = newFilesDir("older-atom");
      const aNew = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        captureLog().log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      const lastBefore = (await aNew.kernel.changes(0, 1000)).last;
      await aNew.stop();

      const cap = captureLog();
      const aOld = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { seed: seedAtRevision(11), fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await aOld.kernel.seedRevision()).toBe(17);
        expect(await aOld.kernel.byUrn("vault")).not.toBeNull();
        expect((await aOld.kernel.changes(0, 1000)).last).toBe(lastBefore);
        expect(cap.lines.some(l => l.includes("revision 17") && l.includes("revision 11"))).toBe(true);
      } finally {
        await aOld.stop();
      }
    });

    test("an upgrade that fails leaves the store as it was (store.failed) and stops Atom from starting", async () => {
      const file = await copyFixtureWithKey("format-6.sqlite");
      const files = newFilesDir("fail-rollback");
      const brokenSeed = cloneSeed();
      brokenSeed.revision = 12;
      // Inject an atom whose doc violates R13 (non-string name at creation) after several valid rev 12 atoms would be created.
      const badAtom: SnapshotAtom = {
        id: "999",
        parent_id: "1",
        doc: { name: "", type: "atom.folder", system: true },
        config: null,
        urn: "type/broken-empty-name",
        dependsOn: ["1", "26"],
        deferredDependsOn: [],
        since: 12,
      };
      brokenSeed.atoms.push(badAtom);

      let caught: unknown;
      try {
        await start(
          testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
          captureLog().log,
          { seed: brokenSeed, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AtomError);
      expect((caught as AtomError).code).toBe("store.failed");

      // Store rolled back completely: still no seed_revision and still no vault!
      const check = await Kernel.open(file, { durability: "normal" });
      try {
        expect(await check.seedRevision()).toBeNull();
        expect(await check.byUrn("vault")).toBeNull();
        expect(await check.byUrn("type/vault")).toBeNull();
      } finally {
        await check.close();
      }
    });

    test("a store whose key does not match is not upgraded", async () => {
      const file = await copyFixtureWithKey("format-6.sqlite", TEST_KEY);
      const files = newFilesDir("wrong-key");
      let caught: unknown;
      try {
        await start(
          testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: WRONG_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
          captureLog().log,
          { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AtomError);
      expect((caught as AtomError).code).toBe("store.key");

      const check = await Kernel.open(file, { durability: "normal" });
      try {
        expect(await check.seedRevision()).toBeNull();
        expect(await check.byUrn("vault")).toBeNull();
      } finally {
        await check.close();
      }
    });

    test("SU6: store.busy propagates unchanged when another writer holds the lock past wait", async () => {
      const file = await copyFixtureWithKey("format-6.sqlite", TEST_KEY);
      const blocker = new Database(file);
      blocker.run("BEGIN IMMEDIATE");
      try {
        const k = await Kernel.open(file, { durability: "normal", wait: 50 });
        try {
          let caught: unknown;
          try {
            await upgradeSeed(k, actualSeed, captureLog().log);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(AtomError);
          expect((caught as AtomError).code).toBe("store.busy");
        } finally {
          await k.close();
        }
      } finally {
        blocker.run("ROLLBACK");
        blocker.close(true);
      }
    });
  });

  describe("SU9: older store gains vault and serves vault requests after upgrade", () => {
    test("format-6 store started before vault answers GET and PUT /api/v1/vault after upgrade", async () => {
      const file = await copyFixtureWithKey("format-6.sqlite");
      const files = newFilesDir("su9-vault");
      const atom = await start(
        testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        captureLog().log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        const root = (await atom.kernel.byUrn("user/root"))!;
        const password = "su9-admin-password-1234";
        await keepPassword(atom.kernel, root.id, await hashOf(atom.key, password));
        const { token, session } = await makeSession(atom.kernel, root.id, "password");
        const guard = guardOf(atom.key, session.urn!.slice("session/".length));
        const cookie = `${atom.gate.cookie}=${token}`;

        const listBefore = await fetch(`${atom.origin}/api/v1/vault`, { headers: { cookie } });
        expect(listBefore.status).toBe(200);
        expect(await listBefore.json()).toEqual({ secrets: [], next: null });

        const putRes = await fetch(`${atom.origin}/api/v1/vault/upgraded_key`, {
          method: "PUT",
          headers: { cookie, "content-type": "application/json", origin: atom.origin, "x-atom-guard": guard },
          body: JSON.stringify({ value: "secret-value-after-upgrade-123", current: password }),
        });
        expect(putRes.status).toBe(201);
        const putBody = (await putRes.json()) as { name: string; version: number };
        expect(putBody.name).toBe("upgraded_key");
        expect(putBody.version).toBe(1);

        // SC12: neither `vault` nor its secrets appear in name search after upgrading format-6 -> format-7 + rev 12.
        expect((await atom.kernel.findAs(root.id, "atom.get", "vault")).atoms.some(a => a.urn === "vault")).toBe(false);
        expect((await atom.kernel.findAs(root.id, "atom.get", "upgraded_key")).atoms).toEqual([]);
      } finally {
        await atom.stop();
      }
    });

    test("FL10: revision 14 store upgrades cleanly to revision 17 adding type/user.prefs, type/atom.file*, and registry/avioos without touching user data", async () => {
      const store = newStorePath("fl10-rev14-to-17");
      const files = newFilesDir("fl10-rev14-to-17");
      const k = await Kernel.open(store, { durability: "normal" });
      try {
        await loadSnapshot(asModel(k), seedAtRevision(14));
        await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
        await k.setSeedRevision(14);
        const rootDir = (await k.byUrn("userdir/root"))!;
        await k.create({ parent_id: rootDir.id, doc: { name: "kept-note", type: "atom", body: "untouched" } });
      } finally {
        await k.close();
      }
      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(FORMAT).toBe(18);
        const prefsType = await atom.kernel.byUrn("type/user.prefs");
        expect(prefsType).not.toBeNull();
        expect(prefsType!.name).toBe("user.prefs");
        expect(prefsType!.system).toBe(true);
        for (const t of ["atom.file", "atom.file.markdown", "atom.file.text", "atom.file.json", "atom.file.yaml"]) {
          const found = await atom.kernel.byUrn(`type/${t}`);
          expect(found).not.toBeNull();
          expect(found!.name).toBe(t);
          expect(found!.system).toBe(true);
        }
        const rootDir = (await atom.kernel.byUrn("userdir/root"))!;
        const kept = await atom.kernel.child(rootDir.id, "kept-note");
        expect(kept?.doc.body).toBe("untouched");
        expect(cap.lines.some(l => l.includes("revision 14 to 17"))).toBe(true);
      } finally {
        await atom.stop();
      }
    });

    test("FL10: format-11 fixture (rev 15) upgrades cleanly to format 13 / rev 17 adding all 5 atom.file* types and registry/avioos", async () => {
      const file = await copyFixtureWithKey("format-11.sqlite");
      const files = newFilesDir("format-11.sqlite");
      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(cap.lines.some(l => l.includes("revision 15 to 17"))).toBe(true);
        for (const t of ["atom.file", "atom.file.markdown", "atom.file.text", "atom.file.json", "atom.file.yaml"]) {
          expect(await atom.kernel.byUrn(`type/${t}`)).not.toBeNull();
        }
        // Create and search an atom.file.markdown right after upgrade.
        const root = (await atom.kernel.byUrn("user/root"))!;
        const rootDir = (await atom.kernel.byUrn("userdir/root"))!;
        const md = await atom.kernel.create({
          parent_id: rootDir.id,
          doc: {
            name: "upgraded.md",
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: 16,
            sha256: "0".repeat(64),
            fields: { tag: "upgradedfrontkw" },
            text: "upgradedbodykw",
          },
        });
        expect((await atom.kernel.findAs(root.id, "atom.get", "upgradedfrontkw", 10, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([md.id]);
        expect((await atom.kernel.findAs(root.id, "atom.get", "upgradedbodykw", 10, undefined, undefined, "text")).atoms.map(a => a.id)).toEqual([md.id]);
      } finally {
        await atom.stop();
      }
    });

    test("FL10, FL14: format-12 fixture (rev 16) upgrades cleanly to format 13 / rev 17 adding role/builtin-app-reader, registry/avioos, rbac/registry/avioos, and built-in apps", async () => {
      const file = await copyFixtureWithKey("format-12.sqlite");
      const files = newFilesDir("format-12.sqlite");
      const cap = captureLog();
      const atom = await start(
        testSettings({ AVIOOS_STORE: file, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
        cap.log,
        { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
      );
      try {
        expect(await atom.kernel.seedRevision()).toBe(17);
        expect(cap.lines.some(l => l.includes("revision 16 to 17"))).toBe(true);

        const readerRole = await atom.kernel.byUrn("role/builtin-app-reader");
        expect(readerRole).not.toBeNull();
        expect(readerRole!.name).toBe("builtin-app-reader");
        expect(readerRole!.system).toBe(true);

        const avioosScope = await atom.kernel.byUrn("registry/avioos");
        expect(avioosScope).not.toBeNull();
        expect(avioosScope!.name).toBe("@avioos");
        expect(avioosScope!.system).toBe(false);
        expect(avioosScope!.created_by).toBeNull();

        const rbacAvioos = await atom.kernel.byUrn("rbac/registry/avioos");
        expect(rbacAvioos).not.toBeNull();
        expect(rbacAvioos!.name).toBe(avioosScope!.id);

        // Built-in `@avioos/editor` synced cleanly under `registry/avioos`.
        const editorEntry = await atom.kernel.child(avioosScope!.id, "editor");
        expect(editorEntry).not.toBeNull();
        const editorVer = (JSON.parse(readFileSync(Bun.fileURLToPath(new URL("../../apps/editor/app.json", import.meta.url)), "utf8")) as { version: string }).version;
        expect(await atom.kernel.child(editorEntry!.id, `app:${editorVer}`)).not.toBeNull();
      } finally {
        await atom.stop();
      }
    });
  });
});

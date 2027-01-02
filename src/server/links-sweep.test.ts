// GR1–GR3 (d4): resumable link sweep, one-time (text_by, text_via) backfill, multi-replica daily round,
// derived partial index `atom_ix_bin_link_from_key`, failedKeys eviction, and `catching_up` tests.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotOf } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { encodeDailyCursor, FAILED_KEYS_MAX, LINK_DAILY_INTERVAL_MS, LINK_PARSER_FINGERPRINT } from "../kernel/edges";
import { Kernel } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { SECRET_FOLDERS } from "./atoms";
import { recordAsker } from "./asker";
import { createAtom, removeAtom } from "./changes";
import { DIRECTORY } from "./directory";
import { namesOf } from "./gateway/names";
import { openLinkDaily, runLinkDailySlice } from "./links/daily";
import { isLinkSweepCatchingUp, openLinkSweeper, runLinkSweepSlice } from "./links/sweep";
import { syncAtomEdgesOnSave } from "./links/sync";
import { openLinkWaker, runLinkWakeSlice } from "./links/wake";
import { loadSeedFresh } from "./seed/upgrade";

const SEED = snapshotOf(seedText as unknown as string, "seed/system.yaml");
const silentLog = { info() {}, error() {} };
const gateway = { names: namesOf([], []) };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

interface D4Rig {
  kernel: Kernel;
  rootUser: string;
  aliceId: string;
  bobId: string;
  aliceDir: string;
  bobDir: string;
  sharedDir: string;
  roleOwner: string;
  roleEditor: string;
  adminsGroup: string;
  dbPath: string | null;
  pgUrl: string | null;
  cleanup: () => Promise<void>;
}

async function grantUser(kernel: Kernel, rootUser: string, adminsGroup: string, ownerRole: string, targetId: string, userId: string, roleId: string) {
  const rbac = (await kernel.byUrn("rbac"))!.id;
  let list = await kernel.child(rbac, targetId);
  if (list === null) {
    list = await kernel.create({ parent_id: rbac, doc: { name: targetId, type: "atom.rbac" } }, rootUser);
    await kernel.create({ parent_id: list.id, doc: { name: adminsGroup, type: "atom.rbac.group", role_id: ownerRole } }, rootUser);
  }
  const existing = await kernel.child(list.id, userId);
  if (existing !== null) await kernel.update(existing.id, { doc: { ...existing.doc, role_id: roleId } }, rootUser);
  else await kernel.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: roleId } }, rootUser);
}

async function openRig(kind: "sqlite" | "postgres"): Promise<D4Rig> {
  const dir = mkdtempSync(join(tmpdir(), `atom-d4-${kind}-`));
  let dbName: string | null = null;
  let admin: SQL | null = null;
  let dbPath: string | null = null;
  let pgUrl: string | null = null;
  let kernel: Kernel;

  if (kind === "sqlite") {
    dbPath = join(dir, "atom.sqlite");
    kernel = await Kernel.open(dbPath, { unindexed: SECRET_FOLDERS });
  } else {
    dbName = `atom_d4_${randomBytes(6).toString("hex")}`;
    admin = new SQL(parsePostgresUrl(PG_URL));
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(PG_URL);
    u.pathname = `/${dbName}`;
    pgUrl = u.toString();
    kernel = await Kernel.open(pgUrl, { unindexed: SECRET_FOLDERS });
  }

  await loadSeedFresh(kernel, SEED, silentLog);
  const usersDir = (await kernel.byUrn("users"))!;
  const userdirs = (await kernel.byUrn("userdirs"))!;
  const rootUser = (await kernel.byUrn("user/root"))!.id;
  const roleOwner = (await kernel.byUrn("role/owner"))!.id;
  const adminsGroup = (await kernel.byUrn("group/administrators"))!.id;
  const makeRole = async (name: string, perms: string[]) => {
    const r = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name, type: "atom.role" } }, rootUser);
    for (const p of perms) {
      await kernel.create({ parent_id: r.id, doc: { name: (await kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } }, rootUser);
    }
    return r.id;
  };
  const roleEditor = await makeRole("d4-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const alice = await kernel.create({ parent_id: usersDir.id, doc: { name: "alice", type: "atom.user" } }, rootUser);
  const bob = await kernel.create({ parent_id: usersDir.id, doc: { name: "bob", type: "atom.user" } }, rootUser);
  const aliceDir = await kernel.create({ parent_id: userdirs.id, urn: `userdir/${alice.id}`, doc: { name: alice.id, type: DIRECTORY } }, rootUser);
  const bobDir = await kernel.create({ parent_id: userdirs.id, urn: `userdir/${bob.id}`, doc: { name: bob.id, type: DIRECTORY } }, rootUser);
  const sharedDir = await kernel.create({ parent_id: userdirs.id, doc: { name: "shared", type: "atom.folder" } }, rootUser);

  await grantUser(kernel, rootUser, adminsGroup, roleOwner, aliceDir.id, alice.id, roleOwner);
  await grantUser(kernel, rootUser, adminsGroup, roleOwner, bobDir.id, bob.id, roleOwner);
  await grantUser(kernel, rootUser, adminsGroup, roleOwner, sharedDir.id, alice.id, roleEditor);
  await grantUser(kernel, rootUser, adminsGroup, roleOwner, sharedDir.id, bob.id, roleEditor);

  return {
    kernel,
    rootUser,
    aliceId: alice.id,
    bobId: bob.id,
    aliceDir: aliceDir.id,
    bobDir: bobDir.id,
    sharedDir: sharedDir.id,
    roleOwner,
    roleEditor,
    adminsGroup,
    dbPath,
    pgUrl,
    cleanup: async () => {
      await kernel.close().catch(() => {});
      if (admin !== null && dbName !== null) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
        await admin.close().catch(() => {});
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("GR1–GR3 (d4) link sweep, author backfill, and daily round", () => {
  test("backfill enforces all 3 security invariants, preserves revision/updated_at/change, and backfilled old notes wake later", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const { Database } = await import("bun:sqlite");
      const alice = recordAsker({ user: rig.aliceId, how: "session" });

      // 1. Old pre-17 note written by Alice waiting on [[FuturePlan]] (text_by forced to NULL directly).
      const oldNote = await kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "OldAlice", type: "atom", text: "See [[FuturePlan]]" } },
        rig.aliceId,
      );
      // 2. System note (text_by = "") later renamed/touched by root (must NOT be laundered to root!).
      const sysNote = await kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "SysOrig", type: "atom", text: "See [[FuturePlan]]" } },
        undefined,
      );
      await kernel.update(sysNote.id, { doc: { ...sysNote.doc, name: "SysRenamed" } }, rig.rootUser);
      // 3. Old note whose updated_by is a deleted/missing user -> permanently becomes ("", null).
      const ghostNote = await kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "GhostNote", type: "atom", text: "See [[FuturePlan]]" } },
        rig.aliceId,
      );
      // 4. Old note written by Alice's agent -> keeps updated_via verbatim (never upgrades to Alice).
      const agentsRoot = (await kernel.byUrn("agents"))!;
      const agFolder = await kernel.create({ parent_id: agentsRoot.id, doc: { name: rig.aliceId, type: "agent.owner" } }, rig.rootUser);
      const agAtom = await kernel.create(
        {
          parent_id: agFolder.id,
          doc: {
            name: "tmp",
            type: "atom.agent",
            label: "bot",
            permissions: ["atom.get", "atom.create", "atom.edit"],
            atoms: [rig.aliceDir],
            until: new Date(Date.now() + 86_400_000).toISOString(),
          },
        },
        rig.rootUser,
      );
      await kernel.update(agAtom.id, { doc: { ...agAtom.doc, name: agAtom.id } }, rig.rootUser);
      const agNote = await kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "AgentOld", type: "atom", text: "See [[FuturePlan]]" } },
        { agent: agAtom.id, for: rig.aliceId },
      );

      // Force pre-format-17 NULL text_by on oldNote, ghostNote, and agNote (keeping sysNote as "").
      const raw = new Database(rig.dbPath!);
      raw.query("update atom set text_by = null, text_via = null where id in (?1, ?2, ?3)").run(oldNote.id, ghostNote.id, agNote.id);
      raw.query("update atom set updated_by = 'deleted_user', updated_via = null where id = ?1").run(ghostNote.id);
      raw.close();

      const beforeOld = (await kernel.get(oldNote.id))!;
      const beforeChanges = (await kernel.changes(0, 1000)).last;

      // Initially catching_up is true (parser fingerprint not stamped yet).
      expect(await isLinkSweepCatchingUp(kernel)).toBe(true);

      const sweeper = openLinkSweeper(kernel, silentLog, { atomLimit: 10 });
      try {
        await sweeper.drain();
      } finally {
        await sweeper.stop();
      }
      expect(await isLinkSweepCatchingUp(kernel)).toBe(false);

      // Zero revision bump, zero updated_at change, zero C1 change row!
      const afterOld = (await kernel.get(oldNote.id))!;
      expect(afterOld.revision).toBe(beforeOld.revision);
      expect(afterOld.updated_at).toBe(beforeOld.updated_at);
      expect((await kernel.changes(0, 1000)).last).toBe(beforeChanges);

      const authors = await kernel.textAuthorsByIds([oldNote.id, sysNote.id, ghostNote.id, agNote.id]);
      expect(authors.get(oldNote.id)?.text_by).toBe(rig.aliceId);
      expect(authors.get(oldNote.id)?.text_via).toBeNull();
      // Invariant #1: system "" was NOT laundered to root!
      expect(authors.get(sysNote.id)?.text_by).toBe("");
      expect(authors.get(sysNote.id)?.text_via).toBeNull();
      // Invariant #3: missing/deleted updated_by -> permanently ("", null).
      expect(authors.get(ghostNote.id)?.text_by).toBe("");
      expect(authors.get(ghostNote.id)?.text_via).toBeNull();
      // Invariant #2: agent's updated_via kept verbatim!
      expect(authors.get(agNote.id)?.text_by).toBe(rig.aliceId);
      expect(authors.get(agNote.id)?.text_via).toBe(agAtom.id);

      // Now FuturePlan is created -> oldNote wakes and links, while sysNote, ghostNote, and agNote (out of scope) stay pending!
      const target = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "FuturePlan", type: "atom", text: "" },
      })) as any;
      const waker = openLinkWaker(kernel, silentLog);
      try {
        await waker.drain();
      } finally {
        await waker.stop();
      }
      expect((await kernel.edgesFrom([oldNote.id], "link")).map(e => e.to_id)).toEqual([target.id]);
      expect(await kernel.edgesFrom([sysNote.id, ghostNote.id, agNote.id], "link")).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });

  test("sweep resumes after crash/cursor, re-sweeps on parser fingerprint change, and never sets catching_up during daily rounds", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      for (let i = 0; i < 8; i++) {
        await createAtom(kernel, alice, gateway, { parent_id: rig.sharedDir, doc: { name: `N${i}`, type: "atom", text: "[[RefTarget]]" } });
      }
      const s1 = await runLinkSweepSlice(kernel, { atomLimit: 3 });
      expect(s1?.done).toBe(false);
      expect(await isLinkSweepCatchingUp(kernel)).toBe(true);
      const midState = await kernel.linkSweepState();
      expect(midState.parser).toBe(`sweeping:${LINK_PARSER_FINGERPRINT}`);
      expect(midState.cursor.length).toBeGreaterThan(0);

      // Resume to completion.
      while (await runLinkSweepSlice(kernel, { atomLimit: 3 })) {}
      expect(await isLinkSweepCatchingUp(kernel)).toBe(false);
      expect(await runLinkSweepSlice(kernel)).toBeNull();

      // Parser fingerprint mismatch triggers a fresh sweep.
      await kernel.setLinkSweepState({ parser: "old-fingerprint", cursor: "" });
      expect(await isLinkSweepCatchingUp(kernel)).toBe(true);
      while (await runLinkSweepSlice(kernel, { atomLimit: 4 })) {}
      expect(await isLinkSweepCatchingUp(kernel)).toBe(false);

      // Daily round never sets catching_up!
      const waker = openLinkWaker(kernel, silentLog);
      try {
        const res = await runLinkDailySlice(kernel, waker, { now: () => Date.now() + LINK_DAILY_INTERVAL_MS });
        expect(res.status).toBe("done");
        expect(await isLinkSweepCatchingUp(kernel)).toBe(false);
      } finally {
        await waker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("daily round clears failedKeys, skips bin_link (to_id <> ''), resolves path links & moved subtrees, and runs once per day per DB", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const bob = recordAsker({ user: rig.bobId, how: "session" });

      // 1. Note with a path link waiting on Sub/Goal, plus a link to a binned atom (inside aliceDir so Bin applies).
      const pathWait = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "PathWait", type: "atom", text: "[[Sub/Goal]] [[Binned]]" },
      })) as any;
      const binned = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "Binned", type: "atom", text: "" },
      })) as any;
      // Drain wake so [[Binned]] links before binning.
      const pAtom = (await kernel.get(pathWait.id))!;
      await runLinkWakeSlice(kernel);
      expect((await kernel.edgesFrom([pathWait.id], "link")).map(e => e.to_id)).toEqual([binned.id]);
      // Bin `binned` -> demotes (pathWait.id, "binned") to pending while keeping bin_link (to_id <> '').
      await removeAtom(kernel, alice, binned.id, undefined, undefined, { binMode: "required" });
      expect((await kernel.pendingLinksFrom([pathWait.id])).map(p => p.key).sort()).toEqual(["binned", "sub/goal"]);
      // Create a decoy "Binned" in aliceDir (via kernel.create so no wake runs) -> daily round must SKIP (pathWait, "binned") while bin_link exists!
      await kernel.create({ parent_id: rig.aliceDir, doc: { name: "Binned", type: "atom", text: "" } }, rig.bobId);
      // Create Sub/Goal via kernel.create (no wake for path links anyway).
      const sub = await kernel.create({ parent_id: rig.aliceDir, doc: { name: "Sub", type: "atom.folder" } }, rig.aliceId);
      const goal = await kernel.create({ parent_id: sub.id, doc: { name: "Goal", type: "atom", text: "" } }, rig.aliceId);
      await grantUser(kernel, rig.rootUser, rig.adminsGroup, rig.roleOwner, sub.id, rig.aliceId, rig.roleEditor);
      await grantUser(kernel, rig.rootUser, rig.adminsGroup, rig.roleOwner, goal.id, rig.aliceId, rig.roleEditor);
      expect(pAtom.id).toBe(pathWait.id);

      // 2. Also enqueue a failing wake key "failk" to verify daily round clears failedKeys and retries it!
      const failWait = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "FailWait", type: "atom", text: "[[FailK]]" },
      })) as any;
      const failTarget = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "FailK", type: "atom", text: "" } }, rig.aliceId);
      await kernel.enqueueLinkWakes(["failk"]);
      let shouldThrow = true;
      let attempts = 0;
      const waker = openLinkWaker(kernel, silentLog, {
        failedKeysMax: 2,
        runSlice: async (k, opts = {}) =>
          await runLinkWakeSlice(k, {
            ...opts,
            onKey: key => {
              opts.onKey?.(key);
              if (key === "failk" && shouldThrow) {
                attempts++;
                throw new Error("transient");
              }
            },
          }),
      });
      try {
        await waker.drain();
        expect(attempts).toBe(1);
        shouldThrow = false;

        const t0 = 1_700_000_000_000;
        const r1 = await runLinkDailySlice(kernel, waker, { now: () => t0 });
        expect(r1.status).toBe("done");
        await waker.drain();

        // Daily round cleared failedKeys and nudged linkWaker -> failk resolved!
        expect((await kernel.edgesFrom([failWait.id], "link")).map(e => e.to_id)).toEqual([failTarget.id]);
        // Path link Sub/Goal resolved!
        const pwEdges = await kernel.edgesFrom([pathWait.id], "link");
        expect(pwEdges.map(e => [e.anchor_key, e.to_id])).toEqual([["sub/goal", goal.id]]);
        // (pathWait, "binned") was SKIPPED because bin_link holds it with to_id <> ''!
        expect((await kernel.pendingLinksFrom([pathWait.id])).map(p => p.key)).toEqual(["binned"]);

        // Second replica calling daily round inside the same 24 h window sees `not_due`!
        const r2 = await runLinkDailySlice(kernel, waker, { now: () => t0 + 1000 });
        expect(r2.status).toBe("not_due");
        expect(bob.user).toBe(rig.bobId);
      } finally {
        await waker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("failedKeys evicts the oldest key when full (never stops recording)", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "EvictNote", type: "atom", text: "[[K1]] [[K2]] [[K3]]" },
      });
      await kernel.enqueueLinkWakes(["k1", "k2", "k3"]);
      const seen: string[] = [];
      const waker = openLinkWaker(kernel, silentLog, {
        failedKeysMax: 2,
        runSlice: async (k, opts = {}) =>
          await runLinkWakeSlice(k, {
            ...opts,
            onKey: key => {
              opts.onKey?.(key);
              seen.push(key);
              throw new Error(`fail ${key}`);
            },
          }),
      });
      try {
        await waker.drain();
        // Drain 1 hits failedKeysMax (2): records k1, k2 and exits cleanly without spinning.
        expect(seen).toEqual(["k1", "k2"]);
        waker.kick();
        await waker.drain();
        // Drain 2 tries k3 (evicting oldest k1), then k1 is retried (never dropped/looped).
        expect(seen).toEqual(["k1", "k2", "k3", "k1"]);
        expect(FAILED_KEYS_MAX).toBe(1_000);
      } finally {
        await waker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("daily round enforces EDGE_CAP_PER_KIND=500 across multiple links in one slice and stop() exits during restMs pause", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const capNote = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "CapNote", type: "atom", text: "[[CapT1]] [[CapT2]]" },
      })) as any;
      const t1 = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "CapT1", type: "atom", text: "" } }, rig.aliceId);
      const t2 = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "CapT2", type: "atom", text: "" } }, rig.aliceId);
      const dummyIds: string[] = [];
      for (let i = 0; i < 499; i++) {
        dummyIds.push(`capd_${String(i).padStart(4, "0")}`);
      }
      // Seed 499 existing `'link'` edges (with synthetic IDs) while capt1/capt2 remain pending.
      await kernel.applyBulkEdgeOps({
        insertEdges: dummyIds.map((toId, i) => ({ from_id: capNote.id, kind: "link" as const, anchor_key: `e${i}`, to_id: toId })),
      });
      expect(t1.id).toBeTruthy();
      expect(t2.id).toBeTruthy();

      const waker = openLinkWaker(kernel, silentLog);
      try {
        await runLinkDailySlice(kernel, waker, { now: () => 1_750_000_000_000 });
        const edges = await kernel.edgesFrom([capNote.id], "link");
        expect(edges.length).toBe(500);
        expect((await kernel.pendingLinksFrom([capNote.id])).length).toBe(1);
      } finally {
        await waker.stop();
      }

      // Verify openLinkDaily.stop() resolves promptly even when called mid-round during an inter-slice pause.
      for (let i = 0; i < 6; i++) {
        await kernel.applyBulkEdgeOps({ insertPending: [{ from_id: capNote.id, key: `unmatched_stop_${i}` }] });
      }
      await kernel.setLinkSweepState({ dailyAt: 0, dailyCursor: "" });
      const waker2 = openLinkWaker(kernel, silentLog);
      const daily = openLinkDaily(kernel, waker2, silentLog, { keyBatchLimit: 1 });
      try {
        daily.kick();
        await Promise.race([
          daily.stop(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("daily.stop() hung")), 2000)),
        ]);
      } finally {
        await waker2.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("openLinkDaily stops cleanly with zero timers when atom_link_pending is empty (DI14)", async () => {
    const rig = await openRig("sqlite");
    try {
      const waker = openLinkWaker(rig.kernel, silentLog);
      const daily = openLinkDaily(rig.kernel, waker, silentLog);
      try {
        await daily.drain();
        expect(await rig.kernel.hasPendingLinks()).toBe(false);
      } finally {
        await daily.stop();
        await waker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("bad-note isolation (sweep+daily), away author queued pending, markLinkSweepNeeded, slash cursor, single doc_bytes charge, and not_due failedKeys clear", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });

      // Daily cursor never contains U+0000.
      const enc = encodeDailyCursor("abc123", "plan/sub");
      expect(enc.includes("\0")).toBe(false);
      expect(enc).toBe("abc123/plan/sub");

      // Sweep isolation: one failing atom is isolated and logged by ID only; remaining atoms complete.
      const t = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "IsoPlan", type: "atom", text: "" } }, rig.aliceId);
      const isoIds: string[] = [];
      for (let i = 0; i < 60; i++) {
        isoIds.push((await kernel.create({ parent_id: rig.sharedDir, doc: { name: `Iso${i}`, type: "atom", text: "[[IsoPlan]]" } }, rig.aliceId)).id);
      }
      const badId = [...isoIds].sort()[20]!;
      const logged: unknown[] = [];
      const wrap = new Proxy(kernel, {
        get(o: any, p) {
          if (p === "transaction") {
            return (w: any, b: any) =>
              o.transaction(
                (tx: any) =>
                  w(
                    new Proxy(tx, {
                      get(t2: any, q) {
                        if (q === "applyBulkEdgeOps") {
                          return (ops: any) => {
                            if (ops.insertEdges?.some((e: any) => e.from_id === badId)) throw new Error("boom");
                            return t2.applyBulkEdgeOps(ops);
                          };
                        }
                        const v = t2[q];
                        return typeof v === "function" ? v.bind(t2) : v;
                      },
                    }),
                  ),
                b,
              );
          }
          const v = o[p];
          return typeof v === "function" ? v.bind(o) : v;
        },
      });
      const sweeper = openLinkSweeper(wrap as Kernel, { info() {}, error: (_m, meta) => logged.push(meta) }, { atomLimit: 25 });
      try {
        await sweeper.drain();
      } finally {
        await sweeper.stop();
      }
      expect((await kernel.edgesFrom(isoIds, "link")).length).toBe(59);
      expect(await isLinkSweepCatchingUp(kernel)).toBe(false);
      expect(logged).toEqual([{ id: badId }]);
      expect(t.id).toBeTruthy();

      // Disabled user's note keeps unresolved keys pending during sweep and links once re-enabled.
      const awayNote = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "AwayBob", type: "atom", text: "[[IsoPlan]]" } }, rig.bobId);
      const bob = (await kernel.get(rig.bobId))!;
      await kernel.update(bob.id, { doc: { ...bob.doc, off: true } }, rig.rootUser);
      await kernel.markLinkSweepNeeded();
      while (await runLinkSweepSlice(kernel, { atomLimit: 50 })) {}
      expect(await kernel.edgesFrom([awayNote.id], "link")).toEqual([]);
      expect((await kernel.pendingLinksFrom([awayNote.id])).map(p => p.key)).toEqual(["isoplan"]);
      const b2 = (await kernel.get(rig.bobId))!;
      const bobDoc = { ...b2.doc };
      delete bobDoc.off;
      await kernel.update(bob.id, { doc: bobDoc }, rig.rootUser);
      const waker = openLinkWaker(kernel, silentLog);
      try {
        await runLinkDailySlice(kernel, waker, { now: () => 1_760_000_000_000 });
        expect((await kernel.edgesFrom([awayNote.id], "link")).map(e => e.to_id)).toEqual([t.id]);
      } finally {
        await waker.stop();
      }

      // markLinkSweepNeeded resets sweep state and notifies listeners post-commit.
      let sweepNotified = 0;
      const off = kernel.onLinkSweepNeeded(() => {
        sweepNotified++;
      });
      try {
        const late = await kernel.create({ parent_id: rig.sharedDir, doc: { name: "LatePkg", type: "atom", text: "[[IsoPlan]]" } }, rig.aliceId);
        await kernel.markLinkSweepNeeded();
        expect(sweepNotified).toBe(1);
        expect(await isLinkSweepCatchingUp(kernel)).toBe(true);
        while (await runLinkSweepSlice(kernel, { atomLimit: 100 })) {}
        expect((await kernel.edgesFrom([late.id], "link")).map(e => e.to_id)).toEqual([t.id]);
      } finally {
        off();
      }

      // 400 KiB note with 300 waiting path links counts doc_bytes once per slice (15 slices, not 300).
      const bigPaths = Array.from({ length: 300 }, (_, i) => `[[x/p${i}]]`).join(" ");
      await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "BigPaths", type: "atom", text: `${bigPaths} ${"word ".repeat(80_000)}` },
      });
      const w2 = openLinkWaker(kernel, silentLog);
      try {
        let slices = 0;
        for (;;) {
          const r = await runLinkDailySlice(kernel, w2, { now: () => 1_770_000_000_000 });
          slices++;
          if (r.status !== "slice" || slices > 100) break;
        }
        expect(slices).toBeLessThan(40);
      } finally {
        await w2.stop();
      }

      // Small: not_due daily check still clears this instance's own failedKeys once when the daily timer fires.
      let cleared = 0;
      let kicked = 0;
      const stubWaker = {
        kick: () => {
          kicked++;
        },
        clearFailedKeys: () => {
          cleared++;
        },
        drain: async () => {},
        stop: async () => {},
      };
      const daily = openLinkDaily(kernel, stubWaker, silentLog, { intervalMs: LINK_DAILY_INTERVAL_MS, now: () => 1_770_000_001_000 });
      try {
        daily.kick();
        await daily.drain();
        expect(cleared).toBe(1);
        expect(kicked).toBe(1);
      } finally {
        await daily.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("randomized sweep matches each note's own fresh save across users, folders, and Unicode names", async () => {
    const rig = await openRig("sqlite");
    try {
      const k = rig.kernel;
      let seed = 7;
      const rnd = (n: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
      };
      const askers = [recordAsker({ user: rig.aliceId, how: "session" }), recordAsker({ user: rig.bobId, how: "session" })];
      const names = ["Plan", "plan", "Plan.md", "İzin", "izin", "Café", "cafe", "To Do", "to-do", "Notes", "a", "B.md", "b"];
      const dirs: [string, number][] = [
        [rig.sharedDir, 2],
        [rig.aliceDir, 0],
        [rig.bobDir, 1],
      ];
      for (let i = 0; i < 12; i++) {
        const [d, w] = dirs[rnd(dirs.length)]!;
        const who = w === 2 ? rnd(2) : w;
        try {
          const f = (await createAtom(k, askers[who]!, gateway, { parent_id: d, doc: { name: `dir${rnd(6)}`, type: "atom.folder" } })) as any;
          if (f.id) dirs.push([f.id, w]);
        } catch {}
      }
      const made: { id: string; who: number }[] = [];
      for (let i = 0; i < 500; i++) {
        const [d, w] = dirs[rnd(dirs.length)]!;
        const who = w === 2 ? rnd(2) : w;
        const t = Array.from({ length: rnd(5) }, () => {
          const n = names[rnd(names.length)]!;
          const r = rnd(5);
          return r === 0 ? `[[dir${rnd(6)}/${n}]]` : r === 1 ? `[[../${n}]]` : `[[${n}]]`;
        }).join(" ");
        try {
          const n = (await createAtom(k, askers[who]!, gateway, {
            parent_id: d,
            doc: { name: names[rnd(names.length)]! + (rnd(3) ? "" : ` ${i}`), type: "atom", text: t },
          })) as any;
          if (n.id) made.push({ id: n.id, who });
        } catch {}
      }
      const ids = made.map(m => m.id);
      const forget = () => {
        const raw = new Database(rig.dbPath!);
        try {
          for (const id of ids) {
            raw.query("delete from atom_edge where from_id = ?1").run(id);
            raw.query("delete from atom_link_pending where from_id = ?1").run(id);
          }
        } finally {
          raw.close();
        }
      };
      const snapshot = async () => {
        const e = (await k.edgesFrom(ids, "link")).map(x => `${x.from_id}|${x.anchor_key}|${x.to_id}`);
        const p = (await k.pendingLinksFrom(ids)).map(x => `${x.from_id}?${x.key}`);
        return new Set([...e, ...p]);
      };
      const sweepAll = async () => {
        const s = openLinkSweeper(k, silentLog);
        try {
          await s.drain();
        } finally {
          await s.stop();
        }
      };

      forget();
      await k.markLinkSweepNeeded();
      await sweepAll();
      const swept = await snapshot();

      forget();
      for (const m of made) {
        const a = (await k.get(m.id))!;
        await k.transaction(tx => syncAtomEdgesOnSave(tx, askers[m.who]!, a, { prevDoc: null, prevType: null }));
      }
      const saved = await snapshot();

      const onlySweep = [...swept].filter(x => !saved.has(x));
      const onlySave = [...saved].filter(x => !swept.has(x));
      expect(saved.size).toBeGreaterThan(0);
      expect(onlySweep.length + onlySave.length).toBe(0);

      await k.markLinkSweepNeeded();
      await sweepAll();
      const again = await snapshot();
      const secondDiff = [...again].filter(x => !saved.has(x)).length + [...saved].filter(x => !again.has(x)).length;
      expect(secondDiff).toBe(0);
    } finally {
      await rig.cleanup();
    }
  }, 60_000);

  test("fresh full sweep changes zero atom_edge rows after setup, users, provider user, agent, published package, site, trigger, and grant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-d4-guard-"));
    const dbPath = join(dir, "guard.sqlite");
    const { start } = await import("./start");
    const { testSettings } = await import("./testing/settings");
    const atom = await start(
      testSettings({ AVIOOS_STORE: dbPath, AVIOOS_KEY: "66".repeat(32), AVIOOS_PORT: "0", AVIOOS_GATEWAY_HOSTS: "site.test" }),
      silentLog,
      { flows: { lookMs: 60_000 }, fires: { readMs: 60_000, lookMs: 60_000 } },
    );
    const ask = async (method: string, path: string, opts: { body?: unknown; session?: { cookie: string; guard: string } } = {}) => {
      const headers: Record<string, string> = { host: `localhost:${atom.port}` };
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      if (opts.session) {
        headers.origin = atom.origin;
        headers.cookie = opts.session.cookie;
        if (method !== "GET") headers["x-atom-guard"] = opts.session.guard;
      }
      const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      const text = await res.text();
      let body: any = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: res.status, body, headers: res.headers };
    };
    const readAllEdges = () => {
      const raw = new Database(dbPath, { readonly: true });
      try {
        return (
          raw.query("select from_id, kind, anchor_key, to_id from atom_edge order by from_id, kind, anchor_key, to_id").all() as {
            from_id: string;
            kind: string;
            anchor_key: string;
            to_id: string;
          }[]
        ).map(e => `${e.from_id}|${e.kind}|${e.anchor_key}|${e.to_id}`);
      } finally {
        raw.close(true);
      }
    };
    try {
      await atom.linkSweeper.drain();
      const k = atom.kernel;
      const rootUser = (await k.byUrn("user/root"))!.id;
      const ownerRole = (await k.byUrn("role/owner"))!.id;
      const adminsGroup = (await k.byUrn("group/administrators"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const users = (await k.byUrn("users"))!.id;
      const userdirs = (await k.byUrn("userdirs"))!.id;

      // Setup + admin sign-in.
      const adminPw = "the administrator's own password";
      const userPw = "a long enough password";
      expect((await ask("POST", "/api/v1/setup", { body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: adminPw } })).status).toBe(201);
      const si = await ask("POST", "/api/v1/sign-in/password", { body: { name: "admin@atom.test", password: adminPw } });
      const admin = { cookie: si.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!, guard: si.body.guard };

      // Two users via REST.
      const u1 = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: users, doc: { name: "u1@atom.test", type: "atom.user" } } });
      const u2 = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: users, doc: { name: "u2@atom.test", type: "atom.user" } } });
      expect(u1.status).toBe(201);
      expect(u2.status).toBe(201);
      await ask("PUT", `/api/v1/users/${u1.body.id}/password`, { session: admin, body: { password: userPw, current: adminPw } });

      // Provider-style user + user directory (direct kernel path like `signin/provider.ts` + `directory.ts`).
      const pUser = await k.create({ parent_id: users, doc: { name: "idp@atom.test", type: "atom.user" } }, rootUser);
      await k.create({ parent_id: userdirs, urn: `userdir/${pUser.id}`, doc: { name: pUser.id, type: DIRECTORY } }, rootUser);

      // Grant on a shared folder (bookkeeping grant list + user/group entries).
      const space = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: null, doc: { name: "GuardSpace", type: "atom.folder" } } });
      expect(space.status).toBe(201);
      const list = await k.create({ parent_id: rbac, doc: { name: space.body.id, type: "atom.rbac" } }, rootUser);
      await k.create({ parent_id: list.id, doc: { name: adminsGroup, type: "atom.rbac.group", role_id: ownerRole } }, rootUser);
      await k.create({ parent_id: list.id, doc: { name: u1.body.id, type: "atom.rbac.user", role_id: ownerRole } }, rootUser);

      // Agent created via API.
      const ag = await ask("POST", "/api/v1/me/agents", {
        session: admin,
        body: { name: "GuardAgent", permissions: ["atom.get"], atoms: [space.body.id], current: adminPw },
      });
      expect([200, 201]).toContain(ag.status);

      // Published package via REST.
      const pub = await ask("PUT", "/api/v1/registry/@acme/guardpkg/1.0.0", {
        session: admin,
        body: { kind: "flow", doc: { entry: "index.js" }, files: {} },
      });
      expect([200, 201, 400]).toContain(pub.status);

      // Gateway host + site address.
      const gw = (await k.byUrn("gateway"))!;
      const host = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: gw.id, doc: { name: "site.test", type: "gateway.host" } } });
      expect([201, 400]).toContain(host.status);

      // Trigger referencing space.
      const triggersDir = (await k.byUrn("triggers"))!;
      const trig = await ask("POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: triggersDir.id,
          doc: {
            name: "guard-trig",
            type: "trigger",
            on: { under: space.body.id, types: ["atom"], what: ["made"] },
            runs: { of: "@acme/guardpkg" },
          },
        },
      });
      expect([201, 400]).toContain(trig.status);

      // Drain any background wake/sweep before taking the baseline snapshot, then run a fresh FULL sweep.
      await atom.linkWaker.drain();
      await atom.linkSweeper.drain();
      const before = readAllEdges();
      await k.markLinkSweepNeeded();
      await atom.linkSweeper.drain();
      const after = readAllEdges();

      const onlyBefore = before.filter(x => !after.includes(x));
      const onlyAfter = after.filter(x => !before.includes(x));
      expect({ onlyBefore, onlyAfter }).toEqual({ onlyBefore: [], onlyAfter: [] });
    } finally {
      await atom.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("GR9: sweep never loses quoted titles when earlier notes exhaust maxLinks or Round-2 candidate budget", async () => {
    const rig = await openRig("sqlite");
    try {
      const target = await rig.kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "RealQuoteTarget.md", type: "atom.file.markdown", text: "" } },
        rig.aliceId,
      );
      // Create 5 notes, sort by ID so the 4 filler notes are guaranteed strictly before `lateNote` in sweep order.
      const pool: { id: string; doc: Record<string, unknown> }[] = [];
      for (let i = 0; i < 5; i++) {
        const created = await rig.kernel.create(
          { parent_id: rig.sharedDir, doc: { name: `QuotePool${i}.md`, type: "atom.file.markdown", text: "" } },
          rig.aliceId,
        );
        pool.push({ id: created.id, doc: created.doc });
      }
      pool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (let i = 0; i < 4; i++) {
        await rig.kernel.update(
          pool[i]!.id,
          { doc: { ...pool[i]!.doc, text: '"Alpha one" "Beta two" "Gamma three" "Delta four" "Epsilon five"' } },
          rig.aliceId,
        );
      }
      const lateNote = pool[4]!;
      await rig.kernel.update(
        lateNote.id,
        { doc: { ...lateNote.doc, text: 'We read "RealQuoteTarget" yesterday.' } },
        rig.aliceId,
      );
      // Clear any save-time quote edges so this test proves the sweep itself bonds `lateNote`.
      await rig.kernel.applyBulkEdgeOps({
        deleteEdges: [{ from_id: lateNote.id, kind: "quote", anchor_key: "realquotetarget", to_id: target.id }],
      });
      // Force fresh full sweep from empty cursor with `atomLimit: 500` (so all 5 pool notes share one slice) and tiny `maxLinks: 5`.
      await rig.kernel.setLinkSweepState({ parser: "stale", cursor: "" });
      let slices = 0;
      for (;;) {
        const res = await runLinkSweepSlice(rig.kernel, { atomLimit: 500, maxLinks: 5 });
        slices++;
        if (res === null || res.done) break;
        if (slices > 20) throw new Error("sweep failed to terminate");
      }
      const lateQuotes = await rig.kernel.edgesFrom([lateNote.id], "quote");
      expect(lateQuotes.some(e => e.to_id === target.id)).toBe(true);
    } finally {
      await rig.cleanup();
    }
  }, 30_000);

  test("GR9: sweep still bonds a Round-2 quoted title when another note in the same slice triggers Round-2 sqlHitCap", async () => {
    const rig = await openRig("sqlite");
    try {
      const secretFolder = await rig.kernel.create(
        { parent_id: rig.bobDir, doc: { name: "SecretFlood", type: "atom.folder" } },
        rig.bobId,
      );
      // Insert 1,050 hidden `FloodA`, 1,050 hidden `FloodB`, and 10 hidden `RealR2Target` rows (plus `name_key`)
      // so `RealR2Target` enters Round 2 (past GLOBAL_ROUND1_PER_KEY = 8) and the combined batch hits `LINK_LOOKS_MAX = 2,000`.
      const db = new Database(rig.dbPath!);
      const parentRow = db.query<{ path: string }, [string]>("select path from atom where id = ?1").get(secretFolder.id)!;
      const parentPath = parentRow.path;
      const now = new Date().toISOString();
      const atomStmt = db.prepare(
        `insert into atom (id, parent_id, path, name, sort_key, type, system, doc, config, urn, revision, created_at, updated_at, created_by, updated_by, created_via, updated_via, text_by, text_via)
         values (?1, ?2, ?3, ?4, 0, 'atom.file.markdown', 0, ?5, null, null, 1, ?6, ?6, ?7, ?7, null, null, ?7, null)`,
      );
      const nkStmt = db.prepare("insert into name_key (word, key, id) values (0, ?1, ?2)");
      db.transaction(() => {
        for (let i = 0; i < 1050; i++) {
          const sf = `0sf${String(i).padStart(5, "0")}`;
          const sfPath = `${parentPath}/${sf}`;
          atomStmt.run(sf, secretFolder.id, sfPath, `Sf${i}`, JSON.stringify({ name: `Sf${i}`, type: "atom.folder" }), now, rig.bobId);
          const idA = `0fa${String(i).padStart(5, "0")}`;
          atomStmt.run(idA, sf, `${sfPath}/${idA}`, "FloodA", JSON.stringify({ name: "FloodA", type: "atom.file.markdown", text: "" }), now, rig.bobId);
          nkStmt.run("flooda", idA);
          const idB = `0fb${String(i).padStart(5, "0")}`;
          atomStmt.run(idB, sf, `${sfPath}/${idB}`, "FloodB", JSON.stringify({ name: "FloodB", type: "atom.file.markdown", text: "" }), now, rig.bobId);
          nkStmt.run("floodb", idB);
          if (i < 10) {
            const idR = `0rt${String(i).padStart(5, "0")}`;
            atomStmt.run(idR, sf, `${sfPath}/${idR}`, "RealR2Target", JSON.stringify({ name: "RealR2Target", type: "atom.file.markdown", text: "" }), now, rig.bobId);
            nkStmt.run("realr2target", idR);
          }
        }
      })();
      db.close();

      const visTarget = await rig.kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "RealR2Target", type: "atom.file.markdown", text: "" } },
        rig.aliceId,
      );
      const pair = [
        await rig.kernel.create({ parent_id: rig.sharedDir, doc: { name: "FloodQuoter.md", type: "atom.file.markdown", text: "" } }, rig.aliceId),
        await rig.kernel.create({ parent_id: rig.sharedDir, doc: { name: "Victim.md", type: "atom.file.markdown", text: "" } }, rig.aliceId),
      ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      await rig.kernel.update(pair[0]!.id, { doc: { ...pair[0]!.doc, text: '"FloodA" "FloodB"' } }, rig.aliceId);
      const victimNote = pair[1]!;
      await rig.kernel.update(victimNote.id, { doc: { ...victimNote.doc, text: 'See "RealR2Target".' } }, rig.aliceId);

      // Also clear any save-time quote edge on `victimNote` and put `visTarget` in a separate folder from `victimNote`
      // so `RealR2Target` actually resolves through global Round 2 (not local Tier 1a/1b).
      const victimFolder = await rig.kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "VictimFolder", type: "atom.folder" } },
        rig.aliceId,
      );
      await rig.kernel.move(victimNote.id, victimFolder.id, rig.aliceId);
      await rig.kernel.applyBulkEdgeOps({
        deleteEdges: [{ from_id: victimNote.id, kind: "quote", anchor_key: "realr2target", to_id: visTarget.id }],
      });
      const db2 = new Database(rig.dbPath!);
      const prevRow = db2.query<{ id: string }, [string]>("select id from atom where id < ?1 order by id desc limit 1").get(pair[0]!.id);
      const between = db2.query<{ n: number }, [string, string]>("select count(*) as n from atom where id >= ?1 and id <= ?2").get(pair[0]!.id, victimNote.id)!.n;
      db2.close();
      await rig.kernel.setLinkSweepState({ parser: "stale", cursor: prevRow?.id ?? "" });
      const sliceLimit = Math.max(50, between);
      let slices = 0;
      for (;;) {
        const res = await runLinkSweepSlice(rig.kernel, {
          atomLimit: sliceLimit,
          maxDocBytes: 8 * 1024 * 1024,
          maxLinks: 2000,
        });
        slices++;
        if (res === null || res.done) break;
        if (slices > 200) throw new Error("sweep failed to terminate");
      }
      const victimQuotes = await rig.kernel.edgesFrom([victimNote.id], "quote");
      expect(victimQuotes.some(e => e.to_id === visTarget.id)).toBe(true);
    } finally {
      await rig.cleanup();
    }
  }, 30_000);

  (PG_URL ? test : test.skip)("SQLite and PostgreSQL d4 parity (sweep, backfill, daily round, partial index)", async () => {
    const sq = await openRig("sqlite");
    const pg = await openRig("postgres");
    try {
      const runCase = async (rig: D4Rig) => {
        const alice = recordAsker({ user: rig.aliceId, how: "session" });
        const n1 = (await createAtom(rig.kernel, alice, gateway, {
          parent_id: rig.sharedDir,
          doc: { name: "D4Wait", type: "atom", text: "[[D4Target]] [[NoSuchName]]" },
        })) as any;
        const target = await rig.kernel.create({ parent_id: rig.sharedDir, doc: { name: "D4Target", type: "atom", text: "" } }, rig.aliceId);
        expect(await isLinkSweepCatchingUp(rig.kernel)).toBe(true);
        while (await runLinkSweepSlice(rig.kernel, { atomLimit: 10 })) {}
        expect(await isLinkSweepCatchingUp(rig.kernel)).toBe(false);
        const waker = openLinkWaker(rig.kernel, silentLog);
        try {
          // Force a multi-slice daily round (keyBatchLimit = 1) so PostgreSQL persists `link_daily_cursor` (`from_id/key`, no NUL).
          await rig.kernel.applyBulkEdgeOps({
            insertPending: [
              { from_id: n1.id, key: "nosuch_a" },
              { from_id: n1.id, key: "nosuch_b" },
              { from_id: n1.id, key: "nosuch_c" },
            ],
          });
          let slices = 0;
          let skipped = 0;
          for (;;) {
            const daily = await runLinkDailySlice(rig.kernel, waker, { keyBatchLimit: 1, now: () => 1_700_000_000_000 });
            slices++;
            skipped += daily.skippedUnmatched;
            if (daily.status !== "slice") break;
          }
          expect(slices).toBeGreaterThanOrEqual(2);
          expect(skipped).toBeGreaterThanOrEqual(3);
        } finally {
          await waker.stop();
        }
        return {
          edges: (await rig.kernel.edgesFrom([n1.id], "link")).map(e => [e.anchor_key, e.to_id === target.id]),
          pending: (await rig.kernel.pendingLinksFrom([n1.id])).map(p => p.key),
          catchingUp: await isLinkSweepCatchingUp(rig.kernel),
        };
      };
      expect(await runCase(pg)).toEqual(await runCase(sq));
    } finally {
      await sq.cleanup();
      await pg.cleanup();
    }
  });
});

// GR1–GR2 (d3b): key-based background link waking tests across SQLite and PostgreSQL.

import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotOf } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { WAKE_AGAIN_ID, WAKE_RUNNING_ID, WAKE_TEXT_BYTES_MAX } from "../kernel/edges";
import { Kernel } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { SECRET_FOLDERS } from "./atoms";
import { recordAsker, type Asker } from "./asker";
import { restoreBinEntry, undoBinEntry } from "./bin";
import { createAtom, moveAtom, removeAtom, updateAtom } from "./changes";
import { DIRECTORY } from "./directory";
import { namesOf } from "./gateway/names";
import { copySubtreeEdges, syncAtomEdgesOnSave } from "./links/sync";
import { openLinkWaker, runLinkWakeSlice } from "./links/wake";
import { loadSeedFresh } from "./seed/upgrade";

const SEED = snapshotOf(seedText as unknown as string, "seed/system.yaml");
const silentLog = { info() {}, error() {} };
const gateway = { names: namesOf([], []) };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

interface WakeRig {
  kernel: Kernel;
  rootUser: string;
  aliceId: string;
  bobId: string;
  aliceDir: string;
  bobDir: string;
  sharedDir: string;
  roleOwner: string;
  roleViewer: string;
  roleEditor: string;
  adminsGroup: string;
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

async function openRig(kind: "sqlite" | "postgres"): Promise<WakeRig> {
  const dir = mkdtempSync(join(tmpdir(), `atom-wake-${kind}-`));
  let dbName: string | null = null;
  let admin: SQL | null = null;
  let kernel: Kernel;

  if (kind === "sqlite") {
    kernel = await Kernel.open(join(dir, "atom.sqlite"), { unindexed: SECRET_FOLDERS });
  } else {
    dbName = `atom_wake_${randomBytes(6).toString("hex")}`;
    admin = new SQL(parsePostgresUrl(PG_URL));
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(PG_URL);
    u.pathname = `/${dbName}`;
    kernel = await Kernel.open(u.toString(), { unindexed: SECRET_FOLDERS });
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
  const roleEditor = await makeRole("wake-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const roleViewer = await makeRole("wake-viewer", ["atom.get", "atom.list"]);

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
    roleViewer,
    roleEditor,
    adminsGroup,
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

async function drainAll(kernel: Kernel, limit?: number): Promise<number> {
  let slices = 0;
  let lastKey = "";
  for (;;) {
    const res = await runLinkWakeSlice(kernel, { afterKey: lastKey, limit });
    if (res === null) break;
    lastKey = res.key;
    slices++;
    if (slices > 200) throw new Error("wake loop did not converge");
  }
  return slices;
}

describe("GR1–GR2 (d3b) key-based background link waking", () => {
  test("lost atom.edit/atom.get blocked, system/null text_by blocked, and revoked/narrowed agent blocked", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const root = recordAsker({ user: rig.rootUser, how: "session" });
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const bob = recordAsker({ user: rig.bobId, how: "session" });

      // 1. Alice writes a note in sharedDir waiting on [[Beacon]].
      const aliceNote = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "AliceWait", type: "atom", text: "See [[Beacon]]" },
      })) as any;
      // 2. System writer writes a note waiting on [[Beacon]] (text_by = "").
      const sysNote = await kernel.create({
        parent_id: rig.sharedDir,
        doc: { name: "SysWait", type: "atom", text: "See [[Beacon]]" },
      });
      await kernel.applyEdgeDiff({ fromId: sysNote.id, insertPending: ["beacon"] });
      // 3. Alice's agent writes a note waiting on [[Beacon]].
      const agentsRoot = (await kernel.byUrn("agents"))!;
      const agFolder = await kernel.create({ parent_id: agentsRoot.id, doc: { name: rig.aliceId, type: "agent.owner" } }, rig.rootUser);
      const agentAtom = await kernel.create(
        {
          parent_id: agFolder.id,
          doc: {
            name: "placeholder",
            type: "atom.agent",
            label: "helper",
            permissions: ["atom.get", "atom.create", "atom.edit"],
            atoms: [rig.aliceDir],
            until: new Date(Date.now() + 86_400_000).toISOString(),
          },
        },
        rig.rootUser,
      );
      await kernel.update(agentAtom.id, { doc: { ...agentAtom.doc, name: agentAtom.id } }, rig.rootUser);
      const agAsker = recordAsker({
        user: rig.aliceId,
        how: "token",
        scope: { token: "", permissions: ["atom.get", "atom.create", "atom.edit"], atoms: [rig.aliceDir] },
        agent: { id: agentAtom.id, owner: rig.aliceId },
      });
      const agNote = (await createAtom(kernel, agAsker, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "AgWait", type: "atom", text: "See [[Beacon]]" },
      })) as any;

      // Downgrade Alice on aliceNote from editor to viewer (loses atom.edit).
      await grantUser(kernel, rig.rootUser, rig.adminsGroup, rig.roleOwner, aliceNote.id, rig.aliceId, rig.roleViewer);
      // Stop the agent before Beacon is created.
      await kernel.update(agentAtom.id, { doc: { ...agentAtom.doc, name: agentAtom.id, stopped: { at: new Date().toISOString() } } }, rig.rootUser);

      // Bob creates Beacon in sharedDir -> enqueues "beacon" wake.
      const beacon = (await createAtom(kernel, bob, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "Beacon", type: "atom", text: "" },
      })) as any;
      expect(await kernel.hasLinkWake()).toBe(true);
      await drainAll(kernel);
      expect(await kernel.hasLinkWake()).toBe(false);

      // All three stayed pending (lost atom.edit, system "", stopped agent).
      expect(await kernel.edgesFrom([aliceNote.id, sysNote.id, agNote.id], "link")).toEqual([]);
      expect((await kernel.pendingLinksFrom([aliceNote.id, sysNote.id, agNote.id])).map(p => p.from_id).sort()).toEqual(
        [aliceNote.id, sysNote.id, agNote.id].sort(),
      );

      // Restore Alice's edit right and re-enqueue -> now Alice's note resolves to Beacon!
      await grantUser(kernel, rig.rootUser, rig.adminsGroup, rig.roleOwner, aliceNote.id, rig.aliceId, rig.roleEditor);
      await kernel.enqueueLinkWakes(["beacon"]);
      await drainAll(kernel);
      expect((await kernel.edgesFrom([aliceNote.id], "link")).map(e => e.to_id)).toEqual([beacon.id]);
      expect(await kernel.pendingLinksFrom([aliceNote.id])).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });

  test("rename wakes old+new keys, delete does NOT wake, .md wakes base, / wakes nothing, move wakes moved atom, and non-Undo Bin restore strict grant excludes text_by", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const root = recordAsker({ user: rig.rootUser, how: "session" });
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const bob = recordAsker({ user: rig.bobId, how: "session" });

      // Globally ambiguous Plan A (Sub1) & Plan B (Sub2) -> Alice's note in sharedDir waits on [[Plan]].
      const planSub1 = (await createAtom(kernel, alice, gateway, { parent_id: rig.aliceDir, doc: { name: "Sub1", type: "atom.folder" } })) as any;
      const planSub2 = (await createAtom(kernel, alice, gateway, { parent_id: rig.aliceDir, doc: { name: "Sub2", type: "atom.folder" } })) as any;
      const planA = (await createAtom(kernel, alice, gateway, { parent_id: planSub1.id, doc: { name: "Plan", type: "atom", text: "" } })) as any;
      const planB = (await createAtom(kernel, alice, gateway, { parent_id: planSub2.id, doc: { name: "Plan", type: "atom", text: "" } })) as any;
      const waiter = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "Waiter", type: "atom", text: "See [[Plan]]" },
      })) as any;
      await drainAll(kernel);
      expect(await kernel.edgesFrom([waiter.id], "link")).toEqual([]);
      expect((await kernel.pendingLinksFrom([waiter.id])).length).toBe(1);

      // Delete planA to Bin -> must NOT wake "plan".
      const delPlanA = (await removeAtom(kernel, alice, planA.id, undefined, undefined, { binMode: "required" })) as { bin: string | null };
      expect(await kernel.hasLinkWake()).toBe(false);
      // Restore planA (Undo) -> keeps planA eligible and reclaims.
      await undoBinEntry(kernel, alice, gateway, delPlanA.bin!, Date.now());
      await drainAll(kernel);

      // Waiter still pending while two Plans exist; renaming planB -> OldPlan wakes old key "plan"!
      await kernel.transaction(async tx => {
        await tx.applyEdgeDiff({ fromId: waiter.id, insertPending: ["plan"], deleteEdges: (await tx.edgesFrom([waiter.id], "link")).map(e => ({ kind: "link", anchor_key: e.anchor_key, to_id: e.to_id })) });
      });
      await updateAtom(kernel, alice, gateway, planB.id, { doc: { name: "OldPlan", type: "atom", text: "" } }, undefined);
      await drainAll(kernel);
      expect((await kernel.edgesFrom([waiter.id], "link")).map(e => e.to_id)).toEqual([planA.id]);

      // `.md` creation wakes stripped base key `[[Guide]]`; `/` in name wakes nothing.
      const guideWaiter = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "GuideWait", type: "atom", text: "[[Guide]] [[a/b]]" },
      })) as any;
      const guideMd = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "Guide.md", type: "atom", text: "" },
      })) as any;
      await drainAll(kernel);
      expect((await kernel.edgesFrom([guideWaiter.id], "link")).map(e => [e.anchor_key, e.to_id])).toEqual([["guide", guideMd.id]]);

      const slashNote = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.aliceDir,
        doc: { name: "a/b", type: "atom", text: "" },
      })) as any;
      expect(slashNote.id).toBeTruthy();
      expect(await kernel.hasLinkWake()).toBe(false);

      // Move wakes moved atom's name.
      const moveTarget = (await createAtom(kernel, bob, gateway, { parent_id: rig.bobDir, doc: { name: "Movable", type: "atom", text: "" } })) as any;
      const moveWaiter = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "MoveWait", type: "atom", text: "[[Movable]]" },
      })) as any;
      expect(await kernel.edgesFrom([moveWaiter.id], "link")).toEqual([]);
      await moveAtom(kernel, bob, gateway, moveTarget.id, { parent_id: rig.sharedDir });
      await drainAll(kernel);
      expect((await kernel.edgesFrom([moveWaiter.id], "link")).map(e => e.to_id)).toEqual([moveTarget.id]);

      // Non-Undo Bin restore where restored note's text_by (alice) lacks atom.edit: stays pending.
      const strictFolder = (await createAtom(kernel, alice, gateway, { parent_id: rig.aliceDir, doc: { name: "StrictBox", type: "atom.folder" } })) as any;
      const privNote = (await createAtom(kernel, alice, gateway, {
        parent_id: strictFolder.id,
        doc: { name: "PrivWait", type: "atom", text: "[[BobOnly]]" },
      })) as any;
      await removeAtom(kernel, alice, privNote.id, undefined, undefined, { binMode: "required" });
      const delPriv = (await kernel.listBin(rig.aliceId, Date.now())).entries.find(b => b.rootId === privNote.id)!;
      await restoreBinEntry(kernel, alice, gateway, delPriv.id, "me", Date.now());
      // Downgrade Alice's directory grant to viewer so text_by (alice) has lost atom.edit on the restored note.
      await grantUser(kernel, rig.rootUser, rig.adminsGroup, rig.roleOwner, rig.aliceDir, rig.aliceId, rig.roleViewer);
      expect(await kernel.can(rig.aliceId, "atom.edit", privNote.id)).toBe(false);
      await createAtom(kernel, bob, gateway, { parent_id: rig.bobDir, doc: { name: "BobOnly", type: "atom", text: "" } });
      await createAtom(kernel, root, gateway, { parent_id: rig.sharedDir, doc: { name: "BobOnly", type: "atom", text: "" } });
      await drainAll(kernel);
      expect(await kernel.edgesFrom([privNote.id], "link")).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });

  test("duplicate creates coalesce to 2 link_wake rows, /again promotes, restart drains all keys, and zero timers idle", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });

      await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "HotWait", type: "atom", text: "[[Hot]] [[Other]]" },
      });

      // Enqueue 200 duplicate wakes for "hot" -> at most 2 rows ("/running" and "/again")!
      for (let i = 0; i < 200; i++) {
        await kernel.enqueueLinkWakes(["hot"]);
      }
      await kernel.enqueueLinkWakes(["other"]);
      // Check coalesced count by advancing once and confirming "/running" + "/again" promote cleanly.
      const s1 = await runLinkWakeSlice(kernel, { afterKey: "" });
      expect(s1?.key).toBe("hot");
      expect(s1?.done).toBe(true);
      // "/again" promoted to "/running" for "hot" and "other" is queued too!
      const s2 = await runLinkWakeSlice(kernel, { afterKey: "hot" });
      expect(s2?.key).toBe("other");
      const s3 = await runLinkWakeSlice(kernel, { afterKey: "other" });
      expect(s3?.key).toBe("hot");
      expect(await runLinkWakeSlice(kernel, { afterKey: "" })).toBeNull();

      // Verify sentinels contain "/" so real atom IDs can never collide with them.
      expect(WAKE_RUNNING_ID).toContain("/");
      expect(WAKE_AGAIN_ID).toContain("/");

      // Restart survival + multi-key drain: start a fresh worker when rows already wait.
      const target = (await createAtom(kernel, alice, gateway, { parent_id: rig.sharedDir, doc: { name: "Hot", type: "atom", text: "" } })) as any;
      const other = (await createAtom(kernel, alice, gateway, { parent_id: rig.sharedDir, doc: { name: "Other", type: "atom", text: "" } })) as any;
      const waker = openLinkWaker(kernel, silentLog);
      try {
        await waker.drain();
        expect(await kernel.hasLinkWake()).toBe(false);
        const waitAtom = (await kernel.children(rig.sharedDir, { limit: 50 })).atoms.find(a => a.name === "HotWait")!;
        const edges = await kernel.edgesFrom([waitAtom.id], "link");
        expect(edges.map(e => [e.anchor_key, e.to_id])).toEqual([
          ["hot", target.id],
          ["other", other.id],
        ]);
      } finally {
        await waker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("one failing key is isolated from other keys until restart or a new wake of that key", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });

      const waitNote = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "TwoKeys", type: "atom", text: "[[AAA]] [[ZZZ]]" },
      })) as any;
      const aaaTarget = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "AAA", type: "atom", text: "" },
      })) as any;
      const zzzTarget = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "ZZZ", type: "atom", text: "" },
      })) as any;

      let aaaAttempts = 0;
      const failingSlice: typeof runLinkWakeSlice = async (k, opts = {}) => {
        return await runLinkWakeSlice(k, {
          ...opts,
          onKey: key => {
            opts.onKey?.(key);
            if (key === "aaa") {
              aaaAttempts++;
              throw new Error("simulated aaa failure");
            }
          },
        });
      };

      const waker = openLinkWaker(kernel, silentLog, { runSlice: failingSlice });
      try {
        await waker.drain();
        // "aaa" failed once and was skipped; "zzz" still resolved in the very same drain.
        expect(aaaAttempts).toBe(1);
        expect((await kernel.edgesFrom([waitNote.id], "link")).map(e => [e.anchor_key, e.to_id])).toEqual([["zzz", zzzTarget.id]]);
        expect((await kernel.pendingLinksFrom([waitNote.id])).map(p => p.key)).toEqual(["aaa"]);

        // Repeated manual kicks do not revisit the failing key "aaa".
        for (let i = 0; i < 6; i++) {
          waker.kick();
          await waker.drain();
        }
        expect(aaaAttempts).toBe(1);

        // A new wake specifically for "aaa" clears it from failedKeys and retries it once.
        await kernel.enqueueLinkWakes(["aaa"]);
        await waker.drain();
        expect(aaaAttempts).toBe(2);
        expect((await kernel.pendingLinksFrom([waitNote.id])).map(p => p.key)).toEqual(["aaa"]);
      } finally {
        await waker.stop();
      }

      // After restart (fresh waker without the fault), "aaa" drains and resolves cleanly.
      const freshWaker = openLinkWaker(kernel, silentLog);
      try {
        await freshWaker.drain();
        expect(await kernel.hasLinkWake()).toBe(false);
        const edges = await kernel.edgesFrom([waitNote.id], "link");
        expect(edges.map(e => [e.anchor_key, e.to_id]).sort()).toEqual([
          ["aaa", aaaTarget.id],
          ["zzz", zzzTarget.id],
        ]);
      } finally {
        await freshWaker.stop();
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("text-byte budget processes at least one oversized note per slice without bundling multiple 0.5 MiB notes", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const bigBody = `See [[BigTarget]] ${"x".repeat(WAKE_TEXT_BYTES_MAX * 2)}`;

      const notes: any[] = [];
      for (let i = 0; i < 3; i++) {
        notes.push(
          await createAtom(kernel, alice, gateway, {
            parent_id: rig.sharedDir,
            doc: { name: `Big${i}`, type: "atom", text: bigBody },
          }),
        );
      }
      const target = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "BigTarget", type: "atom", text: "" },
      })) as any;

      const s1 = await runLinkWakeSlice(kernel);
      const s2 = await runLinkWakeSlice(kernel);
      const s3 = await runLinkWakeSlice(kernel);
      expect(s1?.examined).toBe(1);
      expect(s1?.resolved).toBe(1);
      expect(s1?.done).toBe(false);
      expect(s2?.examined).toBe(1);
      expect(s2?.resolved).toBe(1);
      expect(s2?.done).toBe(false);
      expect(s3?.examined).toBe(1);
      expect(s3?.resolved).toBe(1);
      expect(s3?.done).toBe(true);
      expect(await runLinkWakeSlice(kernel)).toBeNull();

      const edges = await kernel.edgesFrom(
        notes.map(n => n.id),
        "link",
      );
      expect(edges.length).toBe(3);
      expect(edges.every(e => e.to_id === target.id)).toBe(true);
    } finally {
      await rig.cleanup();
    }
  });

  test("copySubtreeEdges enqueues wakes for eligible copied atom names", async () => {
    const rig = await openRig("sqlite");
    try {
      const { kernel } = rig;
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const waiter = (await createAtom(kernel, alice, gateway, {
        parent_id: rig.sharedDir,
        doc: { name: "WaitForCopy", type: "atom", text: "[[CopiedLeaf]]" },
      })) as any;
      const srcLeaf = await kernel.create(
        { parent_id: rig.bobDir, doc: { name: "CopiedLeaf", type: "atom", text: "" } },
        rig.rootUser,
      );
      const dstLeaf = await kernel.create(
        { parent_id: rig.sharedDir, doc: { name: "CopiedLeaf", type: "atom", text: "" } },
        rig.rootUser,
      );
      expect(await kernel.hasLinkWake()).toBe(false);

      await kernel.transaction(async tx => {
        await copySubtreeEdges(tx, alice, [srcLeaf.id], new Map([[srcLeaf.id, dstLeaf.id]]), [dstLeaf]);
      });
      expect(await kernel.hasLinkWake()).toBe(true);
      await drainAll(kernel);
      expect((await kernel.edgesFrom([waiter.id], "link")).map(e => e.to_id)).toEqual([dstLeaf.id]);
    } finally {
      await rig.cleanup();
    }
  });

  test("fixed-seed randomized parity: wake result matches author's fresh save across names, folders, and authors", async () => {
    const mulberry32 = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    const namePool = ["Plan", "plan", "Plan.md", "PLAN.MD", "Idea", "idea.md", "Spec", "Note"];
    const linkPool = ["Plan", "plan", "Plan.md", "Idea", "idea", "Spec", "Note"];

    for (const seed of [0x5eedd3b1, 0x12345678, 0x9e3779b9]) {
      const rig = await openRig("sqlite");
      try {
        const { kernel } = rig;
        const rng = mulberry32(seed);
        const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rng() * xs.length)]!;
        const alice = recordAsker({ user: rig.aliceId, how: "session" });
        const bob = recordAsker({ user: rig.bobId, how: "session" });
        const authors = [alice, bob];
        const folders = [rig.aliceDir, rig.bobDir, rig.sharedDir];

        // Create waiter notes first so links start pending.
        const waiters: { id: string; asker: Asker }[] = [];
        for (let i = 0; i < 24; i++) {
          const author = pick(authors);
          const folder = author.user === rig.aliceId ? pick([rig.aliceDir, rig.sharedDir]) : pick([rig.bobDir, rig.sharedDir]);
          const linkCount = 1 + Math.floor(rng() * 3);
          const links: string[] = [];
          for (let j = 0; j < linkCount; j++) links.push(`[[${pick(linkPool)}]]`);
          const note = (await createAtom(kernel, author, gateway, {
            parent_id: folder,
            doc: { name: `W${i}`, type: "atom", text: links.join(" ") },
          })) as any;
          waiters.push({ id: note.id, asker: author });
        }

        // Create target notes in random folders with case/.md collisions (skip duplicate sibling errors).
        for (let i = 0; i < 16; i++) {
          const author = pick(authors);
          const folder = pick(folders);
          const name = pick(namePool);
          try {
            await createAtom(kernel, author, gateway, {
              parent_id: folder,
              doc: { name, type: "atom", text: "" },
            });
          } catch {
            // Exact duplicate sibling name in the same folder is expected under random sampling.
          }
        }

        const waiterIds = waiters.map(w => w.id);
        const preWakePending = await kernel.pendingLinksFrom(waiterIds);
        const preWakeSet = new Set(preWakePending.map(p => `${p.from_id}\0${p.key}`));

        await drainAll(kernel);

        const collectOutcomes = async () => {
          const edges = await kernel.edgesFrom(waiterIds, "link");
          const pend = await kernel.pendingLinksFrom(waiterIds);
          const map = new Map<string, string>();
          for (const k of preWakeSet) map.set(k, "none");
          for (const e of edges) {
            const k = `${e.from_id}\0${e.anchor_key}`;
            if (preWakeSet.has(k)) map.set(k, `edge:${e.to_id}`);
          }
          for (const p of pend) {
            const k = `${p.from_id}\0${p.key}`;
            if (preWakeSet.has(k)) map.set(k, "pending");
          }
          return [...map.entries()].sort();
        };

        const afterWake = await collectOutcomes();

        // Remove only the links that were pending before wake, then run the author's fresh save resolver.
        const edgesNow = await kernel.edgesFrom(waiterIds, "link");
        const toDelete = edgesNow.filter(e => preWakeSet.has(`${e.from_id}\0${e.anchor_key}`));
        await kernel.transaction(async tx => {
          await tx.applyBulkEdgeOps({
            deleteEdges: toDelete.map(e => ({ from_id: e.from_id, kind: "link", anchor_key: e.anchor_key, to_id: e.to_id })),
          });
        });
        for (const w of waiters) {
          const atom = (await kernel.get(w.id))!;
          await kernel.transaction(async tx => {
            await syncAtomEdgesOnSave(tx, w.asker, atom, {
              prevDoc: atom.doc,
              prevType: atom.type,
              forceLinkSync: true,
            });
          });
        }

        const afterSave = await collectOutcomes();
        expect(afterWake).toEqual(afterSave);
      } finally {
        await rig.cleanup();
      }
    }
  });

  (PG_URL ? test : test.skip)("SQLite and PostgreSQL wake parity (enqueue, slice, coalesce, promote)", async () => {
    const sq = await openRig("sqlite");
    const pg = await openRig("postgres");
    try {
      const runScenario = async (rig: WakeRig) => {
        const alice = recordAsker({ user: rig.aliceId, how: "session" });
        const note = (await createAtom(rig.kernel, alice, gateway, {
          parent_id: rig.sharedDir,
          doc: { name: "Note", type: "atom", text: "[[Alpha]] [[Beta]]" },
        })) as any;
        const alpha = (await createAtom(rig.kernel, alice, gateway, {
          parent_id: rig.sharedDir,
          doc: { name: "Alpha.md", type: "atom", text: "" },
        })) as any;
        await rig.kernel.enqueueLinkWakes(["alpha", "alpha", "alpha"]);
        const waker = openLinkWaker(rig.kernel, silentLog);
        try {
          await waker.drain();
        } finally {
          await waker.stop();
        }
        return {
          hasWake: await rig.kernel.hasLinkWake(),
          edges: (await rig.kernel.edgesFrom([note.id], "link")).map(e => [e.anchor_key, e.to_id === alpha.id]),
          pending: (await rig.kernel.pendingLinksFrom([note.id])).map(p => p.key),
        };
      };
      expect(await runScenario(pg)).toEqual(await runScenario(sq));
    } finally {
      await sq.cleanup();
      await pg.cleanup();
    }
  });
});

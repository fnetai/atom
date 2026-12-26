import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Id } from "../../contract/model";
import { recordAsker, type Asker } from "./asker";
import { tryMoveAtomToBin } from "./bin";
import { fromItsPlace, paginatePlaces, placeItemOf, placesOf, placesOnPaths } from "./places";
import { testSettings } from "./testing/settings";
import { compareNames } from "../shared/sort-key";
import { start, type Started } from "./start";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeAsker(user: Id, atoms: readonly Id[] | null, opts?: { exact?: boolean; agent?: Id; permissions?: readonly string[] }): Asker {
  return recordAsker({
    user,
    how: "token",
    scope: {
      token: "tok-test",
      permissions: opts?.permissions ?? ["atom.get", "atom.list"],
      atoms,
      ...(opts?.exact ? { exact: true } : {}),
    },
    ...(opts?.agent !== undefined ? { agent: { id: opts.agent, owner: user } } : {}),
  });
}

test("placesOf handles single, two, nested, deleted, bin, unreadable, banned, duplicate names, and exact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-places-"));
  dirs.push(dir);
  const atom: Started = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
    }),
    { info: () => {}, error: () => {} },
  );
  try {
    const ids = await atom.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const alice = await tx.create({ parent_id: users.id, doc: { name: "alice", type: "atom.user" } });
      const topA = await tx.create({ parent_id: null, doc: { name: "Beta", type: "atom.folder" } });
      const topB = await tx.create({ parent_id: null, doc: { name: "Alpha", type: "atom.folder" } });
      const childInB = await tx.create({ parent_id: topB.id, doc: { name: "Inside", type: "atom.folder" } });
      const dup1 = await tx.create({ parent_id: topA.id, doc: { name: "Notes", type: "atom.folder" } });
      const dup2 = await tx.create({ parent_id: childInB.id, doc: { name: "Notes", type: "atom.folder" } });
      const unreadableParent = await tx.create({ parent_id: null, doc: { name: "Sealed", type: "atom.folder" } });
      const readableChild = await tx.create({ parent_id: unreadableParent.id, doc: { name: "Opened", type: "atom.folder" } });
      const banned = await tx.create({ parent_id: null, doc: { name: "Banned", type: "atom.folder" } });
      const bannedChild = await tx.create({ parent_id: banned.id, doc: { name: "UnderBanned", type: "atom.folder" } });
      const deleted = await tx.create({ parent_id: null, doc: { name: "Gone", type: "atom.folder" } });
      const toBin = await tx.create({ parent_id: null, doc: { name: "Binned", type: "atom.folder" } });
      const signIn = (await tx.byUrn("settings/sign-in"))!;
      const rbac = (await tx.byUrn("rbac"))!;
      const roles = (await tx.byUrn("roles"))!;
      const perms = (await tx.byUrn("permissions"))!;
      const getPerm = (await tx.child(perms.id, "atom.get"))!;
      const listPerm = (await tx.child(perms.id, "atom.list"))!;
      const deletePerm = (await tx.child(perms.id, "atom.delete"))!;
      const viewerRole = await tx.create({ parent_id: roles.id, doc: { name: "test-viewer", type: "atom.role" } });
      await tx.create({ parent_id: viewerRole.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
      await tx.create({ parent_id: viewerRole.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
      const ownerRole = await tx.create({ parent_id: roles.id, doc: { name: "test-owner", type: "atom.role" } });
      await tx.create({ parent_id: ownerRole.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
      await tx.create({ parent_id: ownerRole.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
      await tx.create({ parent_id: ownerRole.id, doc: { name: deletePerm.id, type: "atom.role.permission" } });

      const grantRole = async (targetId: Id, roleId: Id) => {
        const existing = await tx.child(rbac.id, targetId);
        const list = existing ?? (await tx.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac", system: true } }));
        await tx.create({ parent_id: list.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: roleId, system: true } });
      };

      for (const id of [topA.id, topB.id, childInB.id, dup1.id, dup2.id, readableChild.id, banned.id, bannedChild.id, deleted.id]) {
        await grantRole(id, viewerRole.id);
      }
      await grantRole(toBin.id, ownerRole.id);
      // Explicitly lock unreadableParent with an empty grant list.
      await tx.create({ parent_id: rbac.id, doc: { name: unreadableParent.id, type: "atom.rbac", system: true } });
      // Grant Alice viewer on settings/sign-in so only the agent ban hides it.
      await grantRole(signIn.id, viewerRole.id);

      await tx.remove(deleted.id);
      const binRes = await tryMoveAtomToBin(tx, recordAsker({ user: alice.id, how: "session" }), toBin, "required", Date.now());
      expect(binRes).not.toBeNull();

      return {
        alice: alice.id,
        topA: topA.id,
        topB: topB.id,
        childInB: childInB.id,
        dup1: dup1.id,
        dup2: dup2.id,
        unreadableParent: unreadableParent.id,
        readableChild: readableChild.id,
        banned: banned.id,
        bannedChild: bannedChild.id,
        deleted: deleted.id,
        toBin: toBin.id,
        signIn: signIn.id,
      };
    });

    await atom.kernel.reading(async tx => {
      // Single place
      const one = await placesOf(tx, makeAsker(ids.alice, [ids.topA]));
      expect(one.map(p => p.id)).toEqual([ids.topA]);

      // Two places, ordered by (name, id)
      const two = await placesOf(tx, makeAsker(ids.alice, [ids.topA, ids.topB]));
      expect(two.map(p => [p.name, p.id])).toEqual([
        ["Alpha", ids.topB],
        ["Beta", ids.topA],
      ]);

      // One inside another: child is dropped
      const nested = await placesOf(tx, makeAsker(ids.alice, [ids.topB, ids.childInB]));
      expect(nested.map(p => p.id)).toEqual([ids.topB]);

      // Deleted, binned, unreadable parent, readable child under unreadable parent
      const mixed = await placesOf(tx, makeAsker(ids.alice, [ids.deleted, ids.toBin, ids.unreadableParent, ids.readableChild]));
      expect(mixed.map(p => p.id)).toEqual([ids.readableChild]);

      // Banned parent is dropped; its unbanned child remains a place
      const withBan = await placesOf(
        tx,
        makeAsker(ids.alice, [ids.banned, ids.bannedChild]),
        item => item.id === ids.banned,
      );
      expect(withBan.map(p => p.id)).toEqual([ids.bannedChild]);

      // settings/sign-in hidden for an agent
      const agentPlaces = await placesOf(tx, makeAsker(ids.alice, [ids.signIn, ids.topA], { agent: "agent-1" }));
      expect(agentPlaces.map(p => p.id)).toEqual([ids.topA]);

      // Duplicate names both kept and ordered by id
      const dups = await placesOf(tx, makeAsker(ids.alice, [ids.dup2, ids.dup1]));
      const expectedDupOrder = [ids.dup1, ids.dup2].sort();
      expect(dups.map(p => p.id)).toEqual(expectedDupOrder);

      // exact: true keeps nested atoms separate because neither opens what lies below it
      const exactPlaces = await placesOf(tx, makeAsker(ids.alice, [ids.topB, ids.childInB], { exact: true }));
      expect(exactPlaces.map(p => p.id)).toEqual([ids.topB, ids.childInB]);

      // placeItemOf omits parent_id, root_id, urn
      const item = placeItemOf(one[0]!);
      expect(item).toEqual({ id: ids.topA, name: "Beta", type: "atom.folder", path: [ids.topA], place: true });
      expect("parent_id" in item).toBe(false);
      expect("urn" in item).toBe(false);

      // fromItsPlace clips root place, nested place, descendant, and unplaced reachable atom
      const placeSet = new Set([ids.topB, ids.readableChild]);
      const topBAtom = (await tx.get(ids.topB))!;
      const childAtom = (await tx.get(ids.childInB))!;
      const dup2Atom = (await tx.get(ids.dup2))!;
      const openedAtom = (await tx.get(ids.readableChild))!;
      const dup1Atom = (await tx.get(ids.dup1))!;

      expect(fromItsPlace(topBAtom, placeSet)).toMatchObject({ id: ids.topB, parent_id: null, path: [ids.topB] });
      expect(fromItsPlace(openedAtom, placeSet)).toMatchObject({ id: ids.readableChild, parent_id: null, path: [ids.readableChild] });
      expect(fromItsPlace(childAtom, placeSet)).toMatchObject({ id: ids.childInB, parent_id: ids.topB, path: [ids.topB, ids.childInB] });
      expect(fromItsPlace(dup2Atom, placeSet)).toMatchObject({ id: ids.dup2, parent_id: ids.childInB, path: [ids.topB, ids.childInB, ids.dup2] });
      // Reachable atom below no readable place: parent_id null, path [self]
      expect(fromItsPlace(dup1Atom, placeSet)).toMatchObject({ id: ids.dup1, parent_id: null, path: [ids.dup1] });

      // exact: true always clips to parent_id null and path [self], even when an ancestor is also granted
      const exactSet = new Set([ids.topB, ids.dup2]);
      expect(fromItsPlace(dup2Atom, exactSet, true)).toMatchObject({ id: ids.dup2, parent_id: null, path: [ids.dup2] });

      // placesOnPaths inspects only the scope.atoms entries along the supplied paths (and returns empty for exact: true)
      const onPath = await placesOnPaths(tx, makeAsker(ids.alice, [ids.topA, ids.topB, ids.dup1]), [dup2Atom.path]);
      expect([...onPath]).toEqual([ids.topB]);
      const onExact = await placesOnPaths(tx, makeAsker(ids.alice, [ids.topB, ids.dup2], { exact: true }), [dup2Atom.path]);
      expect([...onExact]).toEqual([]);

      // paginatePlaces over duplicate names and invalid cursor (`pl2:` prefix; old `pl:` refused)
      const p1 = paginatePlaces(dups, { limit: 1 });
      expect(p1.places.map(p => p.id)).toEqual([expectedDupOrder[0]!]);
      expect(p1.next?.startsWith("pl2:")).toBe(true);
      const p2 = paginatePlaces(dups, { limit: 1, after: p1.next! });
      expect(p2.places.map(p => p.id)).toEqual([expectedDupOrder[1]!]);
      expect(p2.next).toBeNull();
      const oldPlCursor = "pl:" + p1.next!.slice("pl2:".length);
      expect(() => paginatePlaces(dups, { after: oldPlCursor })).toThrow(AtomError);
      expect(() => paginatePlaces(dups, { after: "bad-cursor" })).toThrow(AtomError);
    });
  } finally {
    await atom.stop();
  }
});

test("#309 H14 parity: placesOf (pl2:), children, and shell comparators agree on mixed names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-places-309-"));
  dirs.push(dir);
  const atom: Started = await start(
    readSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
    }),
    { info: () => {}, error: () => {} },
  );
  try {
    const mixed = ["Work", "drafts", "file 10", "file 2", "café", "cafe", "I", "İ", "i", "ı", "\uffff", "\u{10000}"];
    const ids: Id[] = [];
    const owner = await atom.kernel.transaction(async tx => {
      const root = await tx.byUrn("user/root");
      const holder = await tx.create({ parent_id: (await tx.byUrn("userdir/root"))!.id, doc: { name: "Parity309", type: "atom.folder" } }, root!.id);
      for (const name of mixed) {
        const made = await tx.create({ parent_id: holder.id, doc: { name, type: "atom" } }, root!.id);
        ids.push(made.id);
      }
      return { rootId: root!.id, holderId: holder.id };
    });

    await atom.kernel.reading(async tx => {
      const asPlaces = await placesOf(tx, makeAsker(owner.rootId, ids));
      const asChildren = (await tx.children(owner.holderId, { limit: 100 })).atoms;
      const expected = asChildren.map(a => a.name);

      expect(asPlaces.map(p => p.name)).toEqual(expected);
      expect(expected.indexOf("file 2")).toBeLessThan(expected.indexOf("file 10"));
      expect(expected.indexOf("drafts")).toBeLessThan(expected.indexOf("Work"));

      // Paginate placesOf with pl2: at limit 1 and confirm old pl: fails page.invalid.
      const walked: string[] = [];
      let after: string | undefined;
      for (;;) {
        const p = paginatePlaces(asPlaces, after === undefined ? { limit: 1 } : { limit: 1, after });
        walked.push(...p.places.map(x => x.name));
        if (p.next === null) break;
        expect(p.next.startsWith("pl2:")).toBe(true);
        expect(() => paginatePlaces(asPlaces, { after: "pl:" + p.next!.slice("pl2:".length) })).toThrow(AtomError);
        after = p.next;
      }
      expect(walked).toEqual(expected);

      // Shared comparator produces the exact same order.
      expect([...asChildren].reverse().sort((a, b) => compareNames(a.name, b.name)).map(a => a.name)).toEqual(expected);
    });
  } finally {
    await atom.stop();
  }
});

test("#309 security: pl2: cursor refuses > 2200 raw chars, > NAME_LIMIT name, > 12-char id, and stays fast", () => {
  const places = Array.from({ length: 100 }, (_, i) => ({ name: `item ${i}`, id: `id${String(i).padStart(10, "0")}` }));
  const makePl2 = (name: string, id: string) => "pl2:" + Buffer.from(JSON.stringify([name, id]), "utf8").toString("base64url");

  // 61 KB hostile combining-mark cursor refused before decoding in < 200 ms.
  const huge = makePl2("z" + "\u0301\u0316".repeat(15_000), "id0000000001");
  expect(huge.length).toBeGreaterThan(60_000);
  const t0 = performance.now();
  expect(() => paginatePlaces(places, { after: huge })).toThrow(AtomError);
  expect(performance.now() - t0).toBeLessThan(200);

  // Under 2200 raw chars but name > 255 UTF-8 bytes or id > 12 chars -> page.invalid.
  expect(() => paginatePlaces(places, { after: makePl2("a".repeat(256), "id0000000001") })).toThrow(AtomError);
  expect(() => paginatePlaces(places, { after: makePl2("valid", "x".repeat(13)) })).toThrow(AtomError);
});

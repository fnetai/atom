import { expect } from "bun:test";
import type { Atom, Model } from "../model";
import { all, chapter, fails, names, unique, type Chapter, type Subject } from "../rule";
import { loadSnapshot, readSnapshot } from "../snapshot";
import { seedFile } from "./snapshot";

// .justai/expert/contract/permissions.md
export function permissionRules(subject: Subject) {
  chapter(
    subject,
    "permissions",
    c => {
      c.rule("P1", "where no atom on the path has a grant list, nobody holds a permission", "old", async m => {
        const root = await c.root();
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        const user = await makeUser(c);
        const seedRoot = (await m.byUrn("user/root"))!;

        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(false);
        expect(await m.can(seedRoot.id, "atom.get", leaf.id)).toBe(false);
        expect((await m.childrenAs(user.id, "atom.list", root.id)).atoms).toEqual([]);
      });

      c.rule("P2", "a grant to a user gives the permissions of its role, on the atom and on everything below it", "old", async m => {
        const root = await c.root();
        const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
        const leaf = await m.create({ parent_id: folder.id, doc: { name: "leaf", type: "atom" } });
        const [user, other] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.get", "atom.list"]);
        await grant(c, root, { user }, reader);

        expect(await m.can(user.id, "atom.get", root.id)).toBe(true);
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(true);
        expect(await m.can(user.id, "atom.edit", leaf.id)).toBe(false);
        expect(await m.can(other.id, "atom.get", leaf.id)).toBe(false);
      });

      c.rule("P3", "a grant to a group gives them to the members of the group", "old", async m => {
        const root = await c.root();
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        const [member, outsider] = [await makeUser(c), await makeUser(c)];
        const group = await makeGroup(c, [member]);
        const reader = await makeRole(c, ["atom.get"]);
        await grant(c, root, { group }, reader);

        expect(await m.can(member.id, "atom.get", leaf.id)).toBe(true);
        expect(await m.can(outsider.id, "atom.get", leaf.id)).toBe(false);
      });

      c.rule("P4", "the nearest grant list on the path decides alone; lists further up do not add to it", "old", async m => {
        const root = await c.root();
        const open = await m.create({ parent_id: root.id, doc: { name: "open", type: "atom.folder" } });
        const closed = await m.create({ parent_id: root.id, doc: { name: "closed", type: "atom.folder" } });
        const inOpen = await m.create({ parent_id: open.id, doc: { name: "in-open", type: "atom" } });
        const inClosed = await m.create({ parent_id: closed.id, doc: { name: "in-closed", type: "atom" } });
        const [above, below] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.get"]);
        await grant(c, root, { user: above }, reader);
        await grant(c, closed, { user: below }, reader);

        expect(await m.can(above.id, "atom.get", inOpen.id)).toBe(true);
        expect(await m.can(above.id, "atom.get", closed.id)).toBe(false);
        expect(await m.can(above.id, "atom.get", inClosed.id)).toBe(false);
        expect(await m.can(below.id, "atom.get", inClosed.id)).toBe(true);
        expect(await m.can(below.id, "atom.get", inOpen.id)).toBe(false);
      });

      c.rule("P5", "listing as a user gives the children the user holds the permission on, each once", "old", async m => {
        const root = await c.root();
        await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
        await m.create({ parent_id: root.id, doc: { name: "c", type: "atom" } });
        const closed = await m.create({ parent_id: root.id, doc: { name: "a-closed", type: "atom.folder" } });
        const [user, other] = [await makeUser(c), await makeUser(c)];
        const group = await makeGroup(c, [user]);
        // the same permission reaches the user twice: by a role of their own and by a role of their group
        await grant(c, root, { user }, await makeRole(c, ["atom.list"]));
        await grant(c, root, { group }, await makeRole(c, ["atom.list", "atom.get"]));
        await grant(c, closed, { user: other }, await makeRole(c, ["atom.list"]));

        const listed = await m.childrenAs(user.id, "atom.list", root.id);
        expect(names(listed.atoms)).toEqual(["b", "c"]);
        expect(listed.atoms).toHaveLength(2);
        expect(names((await m.childrenAs(other.id, "atom.list", root.id)).atoms)).toEqual(["a-closed"]);
      });

      c.rule("P6", "an atom is governed by where it is now", "old", async m => {
        const root = await c.root();
        const granted = await m.create({ parent_id: root.id, doc: { name: "granted", type: "atom.folder" } });
        const bare = await m.create({ parent_id: root.id, doc: { name: "bare", type: "atom.folder" } });
        const leaf = await m.create({ parent_id: bare.id, doc: { name: "leaf", type: "atom" } });
        const user = await makeUser(c);
        await grant(c, granted, { user }, await makeRole(c, ["atom.get"]));

        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(false);
        await m.move(leaf.id, granted.id);
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(true);
      });

      c.rule("P7", "a grant that is removed stops counting at once", "old", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const given = await grant(c, root, { user }, await makeRole(c, ["atom.get"]));

        expect(await m.can(user.id, "atom.get", root.id)).toBe(true);
        await m.remove(given.id);
        expect(await m.can(user.id, "atom.get", root.id)).toBe(false);
      });

      c.rule("P10", "listing as a user comes in the order of the names, a page at a time, and a page holds only what the user may see", "new", async m => {
        const root = await c.root();
        const [user, other] = [await makeUser(c), await makeUser(c)];
        await grant(c, root, { user }, await makeRole(c, ["atom.list"]));
        const hidden = await makeRole(c, ["atom.list"]);
        const expected: string[] = [];
        // made in no order, so that the order of the answer is the order of the names
        for (const i of [7, 2, 8, 0, 5, 3, 1, 6, 4]) {
          const name = `n-${i}`;
          const atom = await m.create({ parent_id: root.id, doc: { name, type: "atom.folder" } });
          // every third one has a grant list of its own that does not name the user
          if (i % 3 === 1) await grant(c, atom, { user: other }, hidden);
          else expected.push(name);
        }
        expected.sort();

        const first = await m.childrenAs(user.id, "atom.list", root.id, { limit: 4 });
        expect(first.atoms.map(a => a.name)).toEqual(expected.slice(0, 4));
        expect(first.next).not.toBeNull();
        expect((await all(page => m.childrenAs(user.id, "atom.list", root.id, page), 4)).map(a => a.name)).toEqual(expected);
        expect((await all(page => m.childrenAs(user.id, "atom.list", root.id, page), 1)).map(a => a.name)).toEqual(expected);

        // the last child the user may see is followed only by one it may not: the list has ended
        expect((await m.childrenAs(user.id, "atom.list", root.id, { limit: expected.length })).next).toBeNull();
        await fails(m.childrenAs(user.id, "atom.list", root.id, { limit: 0 }), "page.invalid");
        await fails(m.childrenAs(user.id, "atom.list", root.id, { limit: 1001 }), "page.invalid");
        // a mark is for one user's list
        await fails(m.childrenAs(other.id, "atom.list", root.id, { limit: 4, after: first.next! }), "page.invalid");
      });

      c.rule("P11", "a page of what a user may see can be short, even empty, without being the end, and its mark tells nothing of what the user may not see", "new", async m => {
        const root = await c.root();
        const [stranger, user] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.list"]);
        // 10,500 children that nobody is granted, and three of them that one user is
        const shown = [40, 5_000, 10_400];
        const names_of_all: string[] = [];
        for (let i = 0; i < 10_500; i++) {
          const name = `person-${String(i).padStart(5, "0")}@example.com`;
          names_of_all.push(name);
          const atom = await m.create({ parent_id: root.id, doc: { name, type: "atom" } });
          if (shown.includes(i)) await grant(c, atom, { user }, reader);
        }

        // who may see nothing gets nothing, in more than one answer, and no name with it
        let pages = 0;
        let after: string | undefined;
        for (;;) {
          const page = await m.childrenAs(stranger.id, "atom.list", root.id, { limit: 1000, after });
          pages++;
          expect(page.atoms).toEqual([]);
          if (page.next === null) break;
          expect(names_of_all.some(name => page.next!.includes(name) || Buffer.from(page.next!, "base64url").toString("utf8").includes(name))).toBe(false);
          after = page.next;
        }
        expect(pages).toBe(2);

        // who may see three gets the three, over the same answers
        expect((await all(page => m.childrenAs(user.id, "atom.list", root.id, page), 1000)).map(a => a.name)).toEqual(shown.map(i => names_of_all[i]!));
      });

      c.rule("P12", "a grant counts only when its role is a role and its group is a group", "new", async m => {
        const root = await c.root();
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        const user = await makeUser(c);
        const get = (await m.byUrn("permission/atom.get"))!;

        // something that looks like a role, in a folder of the user's own
        const fake = await m.create({ parent_id: root.id, doc: { name: "not-a-role", type: "atom.role" } });
        await m.create({ parent_id: fake.id, doc: { name: get.id, type: "atom.role.permission" } });
        await grant(c, leaf, { user }, fake);
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(false);

        // something that looks like a group, in a folder of the user's own
        const other = await m.create({ parent_id: root.id, doc: { name: "other", type: "atom" } });
        const crowd = await m.create({ parent_id: root.id, doc: { name: "not-a-group", type: "atom.group" } });
        const members = await m.create({ parent_id: crowd.id, doc: { name: "members", type: "atom.group.member.folder" } });
        await m.create({ parent_id: members.id, doc: { name: user.id, type: "atom.group.member" } });
        await grant(c, other, { group: crowd }, await makeRole(c, ["atom.get"]));
        expect(await m.can(user.id, "atom.get", other.id)).toBe(false);

        // the same two grants with a role under roles and a group under groups do count
        const third = await m.create({ parent_id: root.id, doc: { name: "third", type: "atom" } });
        await grant(c, third, { group: await makeGroup(c, [user]) }, await makeRole(c, ["atom.get"]));
        expect(await m.can(user.id, "atom.get", third.id)).toBe(true);
      });

      c.rule("P8", "asking about a permission that does not exist is an error, not a no", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        await fails(m.can(user.id, "atom.no-such", root.id), "permission.unknown");
      });

      c.rule("P9", "removing an atom removes its grant list", "new", async m => {
        const root = await c.root();
        const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
        const user = await makeUser(c);
        await grant(c, folder, { user }, await makeRole(c, ["atom.get"]));
        const lists = (await m.byUrn("rbac"))!;

        expect(await m.child(lists.id, folder.id)).not.toBeNull();
        await m.remove(folder.id);
        expect(await m.child(lists.id, folder.id)).toBeNull();
      });
    },
    async m => {
      await loadSnapshot(m, await readSnapshot(seedFile));
    },
  );
}

// What a permission is made of. All of it is atoms, placed where the seed puts them.

async function at(m: Model, urn: string): Promise<Atom> {
  const atom = await m.byUrn(urn);
  if (!atom) throw new Error(`The seed atom '${urn}' is not there`);
  return atom;
}

async function makeUser(c: Chapter): Promise<Atom> {
  const m = c.model();
  const name = `${unique("user")}@example.com`;
  const user = await m.create({ parent_id: (await at(m, "users")).id, doc: { name, type: "atom.user", email: name } });
  c.discard(user);
  return user;
}

/** A role is an atom under `roles`; each permission it holds is a child named by the id of the permission. */
async function makeRole(c: Chapter, permissions: string[]): Promise<Atom> {
  const m = c.model();
  const role = await m.create({ parent_id: (await at(m, "roles")).id, doc: { name: unique("role"), type: "atom.role" } });
  c.discard(role);
  for (const permission of permissions) {
    const held = await at(m, `permission/${permission}`);
    await m.create({ parent_id: role.id, doc: { name: held.id, type: "atom.role.permission" } });
  }
  return role;
}

/** A group is an atom under `groups` with a `members` child; each member is a child of that, named by the id of the user. */
async function makeGroup(c: Chapter, members: Atom[]): Promise<Atom> {
  const m = c.model();
  const group = await m.create({ parent_id: (await at(m, "groups")).id, doc: { name: unique("group"), type: "atom.group" } });
  c.discard(group);
  const folder = await m.create({ parent_id: group.id, doc: { name: "members", type: "atom.group.member.folder" } });
  for (const member of members) {
    await m.create({ parent_id: folder.id, doc: { name: member.id, type: "atom.group.member" } });
  }
  return group;
}

/**
 * The grant list of an atom is an atom under `rbac`, named by the id of the atom. A grant
 * is a child of the list, named by the id of the user or the group, with the role in its doc.
 */
async function grant(c: Chapter, resource: Atom, to: { user: Atom } | { group: Atom }, role: Atom): Promise<Atom> {
  const m = c.model();
  const lists = await at(m, "rbac");
  let list = await m.child(lists.id, resource.id);
  if (!list) {
    list = await m.create({ parent_id: lists.id, doc: { name: resource.id, type: "atom.rbac" } });
    c.discard(list);
  }
  const doc =
    "user" in to
      ? { name: to.user.id, type: "atom.rbac.user", role_id: role.id }
      : { name: to.group.id, type: "atom.rbac.group", role_id: role.id };
  return m.create({ parent_id: list.id, doc });
}

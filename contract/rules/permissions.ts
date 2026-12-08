import { expect } from "bun:test";
import { GROUP_GRANTS_LIMIT, type Atom, type Model } from "../model";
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
        const elsewhere = await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: "atom.folder" } });
        const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
        const [user, other] = [await makeUser(c), await makeUser(c)];
        await grant(c, root, { user }, await makeRole(c, ["atom.list", "atom.get"]));
        const hidden = await makeRole(c, ["atom.list"]);
        const expected: string[] = [];
        // made in no order, so that the order of the answer is the order of the names
        for (const i of [7, 2, 8, 0, 5, 3, 1, 6, 4, 9]) {
          const name = `n-${i}`;
          const atom = await m.create({ parent_id: folder.id, doc: { name, type: "atom.folder" } });
          // every third one has a grant list of its own that does not name the user; n-9, the last of all, is one of them
          if (i % 3 === 1 || i === 9) await grant(c, atom, { user: other }, hidden);
          else expected.push(name);
        }
        expected.sort();

        const first = await m.childrenAs(user.id, "atom.list", folder.id, { limit: 4 });
        expect(first.atoms.map(a => a.name)).toEqual(expected.slice(0, 4));
        expect(first.next).not.toBeNull();
        expect((await all(page => m.childrenAs(user.id, "atom.list", folder.id, page), 4)).map(a => a.name)).toEqual(expected);
        expect((await all(page => m.childrenAs(user.id, "atom.list", folder.id, page), 1)).map(a => a.name)).toEqual(expected);

        // the last child the user may see is followed only by one it may not: the list has ended
        const whole = await m.childrenAs(user.id, "atom.list", folder.id, { limit: expected.length });
        expect(whole.atoms.map(a => a.name)).toEqual(expected);
        expect(whole.next).toBeNull();

        await fails(m.childrenAs(user.id, "atom.list", folder.id, { limit: 0 }), "page.invalid");
        await fails(m.childrenAs(user.id, "atom.list", folder.id, { limit: 1001 }), "page.invalid");
        // H18: the mark is for this user's list of this folder with this permission, and for no other
        await fails(m.childrenAs(other.id, "atom.list", folder.id, { limit: 4, after: first.next! }), "page.invalid");
        await fails(m.childrenAs(user.id, "atom.list", elsewhere.id, { limit: 4, after: first.next! }), "page.invalid");
        await fails(m.childrenAs(user.id, "atom.get", folder.id, { limit: 4, after: first.next! }), "page.invalid");
        await fails(m.children(folder.id, { limit: 4, after: first.next! }), "page.invalid");
      });

      c.rule("P11", "a page of what a user may see can be short, even empty, without being the end, and its mark says only that the list goes on", "new", async m => {
        const root = await c.root();
        const [stranger, user] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.list"]);
        // 10,500 children that nobody is granted, with names of many lengths, and four of
        // them that one user is granted. Atom looks at 10,000 children for one answer:
        // the child at place 9,999 is in the first answer, the one at 10,000 in the second.
        const shown = [40, 9_999, 10_000, 10_400];
        const names_of_all: string[] = [];
        for (let i = 0; i < 10_500; i++) {
          const name = `person-${String(i).padStart(5, "0")}${"x".repeat(i % 97)}@example.com`;
          names_of_all.push(name);
          const atom = await m.create({ parent_id: root.id, doc: { name, type: "atom" } });
          if (shown.includes(i)) await grant(c, atom, { user }, reader);
        }

        // who may see nothing gets nothing, in two answers
        const nothing = await m.childrenAs(stranger.id, "atom.list", root.id, { limit: 1000 });
        expect(nothing.atoms).toEqual([]);
        expect(nothing.next).not.toBeNull();
        const end = await m.childrenAs(stranger.id, "atom.list", root.id, { limit: 1000, after: nothing.next! });
        expect([end.atoms, end.next]).toEqual([[], null]);

        // who may see four gets two and two
        const one = await m.childrenAs(user.id, "atom.list", root.id, { limit: 1000 });
        expect(one.atoms.map(a => a.name)).toEqual([names_of_all[40]!, names_of_all[9_999]!]);
        const two = await m.childrenAs(user.id, "atom.list", root.id, { limit: 1000, after: one.next! });
        expect(two.atoms.map(a => a.name)).toEqual([names_of_all[10_000]!, names_of_all[10_400]!]);
        expect(two.next).toBeNull();

        // A mark stands for a place, and here the place is a child the stranger may not see.
        // Marks for places with names of other lengths are of one length, and none of them
        // holds a name, as it is or in any plain writing of its bytes.
        const marks: string[] = [];
        for (const at of [5, 30, 96]) {
          // go on from a mark of the user's own list is not allowed to the stranger: make the stranger's marks
          const folder = await m.create({ parent_id: root.id, doc: { name: `folder-${at}`, type: "atom.folder" } });
          for (let i = 0; i < 10_001; i++) {
            await m.create({ parent_id: folder.id, doc: { name: `c-${String(i).padStart(5, "0")}${i === 9_999 ? "y".repeat(at) : ""}`, type: "atom" } });
          }
          const page = await m.childrenAs(stranger.id, "atom.list", folder.id, { limit: 1000 });
          expect(page.atoms).toEqual([]);
          marks.push(page.next!);
          const raw = Buffer.from(page.next!, "base64url");
          const hiddenName = Buffer.from(`c-09999${"y".repeat(at)}`, "utf8");
          expect(page.next!.includes(hiddenName.toString("utf8"))).toBe(false);
          expect(raw.includes(hiddenName)).toBe(false);
          expect(raw.toString("hex").includes(hiddenName.toString("hex"))).toBe(false);
          expect(page.next!.toLowerCase().includes(hiddenName.toString("hex"))).toBe(false);
        }
        expect(new Set(marks.map(mark => mark.length)).size).toBe(1);
        expect(nothing.next!.length).toBe(marks[0]!.length);
      });

      c.rule("P12", "a grant counts only when its role is a role and its group is a group", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const get = (await m.byUrn("permission/atom.get"))!;
        const leaf = async (name: string) => m.create({ parent_id: root.id, doc: { name, type: "atom" } });
        const asRole = async (parent_id: string, type: string) => {
          const role = await m.create({ parent_id, doc: { name: unique("role"), type } });
          c.discard(role);
          await m.create({ parent_id: role.id, doc: { name: get.id, type: "atom.role.permission" } });
          return role;
        };
        const asGroup = async (parent_id: string, type: string) => {
          const group = await m.create({ parent_id, doc: { name: unique("group"), type } });
          c.discard(group);
          const members = await m.create({ parent_id: group.id, doc: { name: "members", type: "atom.group.member.folder" } });
          await m.create({ parent_id: members.id, doc: { name: user.id, type: "atom.group.member" } });
          return group;
        };
        const roles = (await m.byUrn("roles"))!;
        const groups = (await m.byUrn("groups"))!;
        const reader = await makeRole(c, ["atom.get"]);

        // a role in the wrong place, and a thing of another type in the right place
        const a = await leaf("a");
        await grant(c, a, { user }, await asRole(root.id, "atom.role"));
        expect(await m.can(user.id, "atom.get", a.id)).toBe(false);
        const b = await leaf("b");
        await grant(c, b, { user }, await asRole(roles.id, "atom.folder"));
        expect(await m.can(user.id, "atom.get", b.id)).toBe(false);

        // a group in the wrong place, and a thing of another type in the right place
        const d = await leaf("d");
        await grant(c, d, { group: await asGroup(root.id, "atom.group") }, reader);
        expect(await m.can(user.id, "atom.get", d.id)).toBe(false);
        const e = await leaf("e");
        await grant(c, e, { group: await asGroup(groups.id, "atom.folder") }, reader);
        expect(await m.can(user.id, "atom.get", e.id)).toBe(false);

        // the real things, made the same way, do count
        const f = await leaf("f");
        await grant(c, f, { user }, await asRole(roles.id, "atom.role"));
        expect(await m.can(user.id, "atom.get", f.id)).toBe(true);
        const g = await leaf("g");
        await grant(c, g, { group: await asGroup(groups.id, "atom.group") }, reader);
        expect(await m.can(user.id, "atom.get", g.id)).toBe(true);
      });

      c.rule("P13", "a grant list holds at most a thousand grants to groups", "new", async m => {
        const root = await c.root();
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        const other = await m.create({ parent_id: root.id, doc: { name: "other", type: "atom" } });
        const [user, member] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.get"]);
        const group = await makeGroup(c, [member]);

        const first = await grant(c, leaf, { user }, reader);
        const list = first.parent_id!;
        // the last of the thousand is a group the member is in: every one of them is asked
        for (let i = 0; i < GROUP_GRANTS_LIMIT - 1; i++) {
          await m.create({ parent_id: list, doc: { name: `group-${String(i).padStart(4, "0")}`, type: "atom.rbac.group", role_id: reader.id } });
        }
        await m.create({ parent_id: list, doc: { name: group.id, type: "atom.rbac.group", role_id: reader.id } });
        expect(await m.can(member.id, "atom.get", leaf.id)).toBe(true);

        // there is no room for one more, however it comes
        await fails(m.create({ parent_id: list, doc: { name: "one-more", type: "atom.rbac.group", role_id: reader.id } }), "atom.too_many");
        await fails(m.update(first.id, { doc: { ...first.doc, type: "atom.rbac.group" } }), "atom.too_many");
        const elsewhere = await grant(c, other, { group: await makeGroup(c, [member]) }, reader);
        await fails(m.move(elsewhere.id, list), "atom.too_many");
        // grants to users are not counted
        expect((await grant(c, leaf, { user: member }, reader)).type).toBe("atom.rbac.user");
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

import { expect } from "bun:test";
import { compareNames } from "../../src/shared/sort-key";
import { DOC_LIMIT, GRANT_LIMIT, GROUP_GRANTS_LIMIT, PAGE_BYTES, PAGE_LIMIT, type Atom, type Model } from "../model";
import { all, batch, bytesOf, chapter, fails, names, unique, type Chapter, type Subject } from "../rule";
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
        // H14: mixed names come in natural, case- and accent-folded order, breaking ties by raw name in UTF-8 byte order.
        const mixed = ["Work", "drafts", "file 10", "file 2", "n-7", "n-2", "n-8", "n-0", "n-5", "n-3", "n-1", "n-6", "n-4", "n-9"];
        for (const name of mixed) {
          const atom = await m.create({ parent_id: folder.id, doc: { name, type: "atom.folder" } });
          // every third numbered one has a grant list of its own that does not name the user; n-9 is one of them
          if (name.startsWith("n-")) {
            const i = Number(name.slice(2));
            if (i % 3 === 1 || i === 9) await grant(c, atom, { user: other }, hidden);
            else expected.push(name);
          } else {
            expected.push(name);
          }
        }
        expected.sort(compareNames);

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
        // nor for a list whose parts, written one after the other, read the same: this
        // folder as seen by "left:right" is not the folder "<id>:left" as seen by "right"
        const list = (await m.child((await m.byUrn("rbac"))!.id, root.id))!;
        await m.create({ parent_id: list.id, doc: { name: "left:right", type: "atom.rbac.user", role_id: hidden.id } });
        const odd = await m.childrenAs("left:right", "atom.list", folder.id, { limit: 1 });
        expect(odd.atoms).toHaveLength(1);
        await fails(m.childrenAs("right", "atom.list", `${folder.id}:left`, { limit: 1, after: odd.next! }), "page.invalid");

        // H19: a page of what a user may see holds at most eight mebibytes, as every page does.
        // Six atoms of about two mebibytes each, in letters of two bytes: four of them fit.
        const heavy = await m.create({ parent_id: root.id, doc: { name: "heavy", type: "atom.folder" } });
        const large = "ü".repeat((DOC_LIMIT - 200) / 2);
        const made = Array.from({ length: 6 }, (_, i) => `large-${i}`);
        for (const name of made) await m.create({ parent_id: heavy.id, doc: { name, type: "atom", text: large }, config: { text: large } });
        const full = await m.childrenAs(user.id, "atom.list", heavy.id);
        expect(full.atoms.map(a => a.name)).toEqual(made.slice(0, 4));
        expect(bytesOf(full.atoms)).toBeLessThanOrEqual(PAGE_BYTES);
        expect(full.next).not.toBeNull();
        expect((await all(page => m.childrenAs(user.id, "atom.list", heavy.id, page))).map(a => a.name)).toEqual(made);
      }, 60_000);

      c.rule("P11", "a page of what a user may see can be short, even empty, without being the end, and its mark says only that the list goes on", "new", async m => {
        const root = await c.root();
        const [stranger, user] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.list"]);
        // 10,500 children that nobody is granted, with names of many lengths, and four of
        // them that one user is granted. Atom looks at 10,000 children for one answer:
        // the child at place 9,999 is in the first answer, the one at 10,000 in the second.
        const shown = [40, 9_999, 10_000, 10_400];
        const names_of_all: string[] = [];
        await batch(m, async b => {
          for (let i = 0; i < 10_500; i++) {
            const name = `person-${String(i).padStart(5, "0")}${"x".repeat(i % 97)}@example.com`;
            names_of_all.push(name);
            const atom = await b.create({ parent_id: root.id, doc: { name, type: "atom" } });
            if (shown.includes(i)) await grant(c, atom, { user }, reader, b);
          }
        });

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
        // In this folder its name is 71 bytes long; in a second folder the name at the same
        // place is 13 bytes long. The two marks are of one length, and neither holds the
        // name it stands for, as it is or in any plain writing of its bytes.
        const short = await m.create({ parent_id: root.id, doc: { name: "folder-of-short-names", type: "atom.folder" } });
        await batch(m, async b => {
          for (let i = 0; i < 10_001; i++) await b.create({ parent_id: short.id, doc: { name: `c-${String(i).padStart(5, "0")}`, type: "atom" } });
        });
        const other = await m.childrenAs(stranger.id, "atom.list", short.id, { limit: 1000 });
        expect(other.atoms).toEqual([]);

        expect(names_of_all[9_999]!.length).not.toBe("c-09999".length);
        expect(nothing.next!.length).toBe(other.next!.length);
        for (const [mark, hidden] of [[nothing.next!, names_of_all[9_999]!], [other.next!, "c-09999"]] as const) {
          const raw = Buffer.from(mark, "base64url");
          const name = Buffer.from(hidden, "utf8");
          expect(mark.includes(hidden)).toBe(false);
          expect(raw.includes(name)).toBe(false);
          expect(raw.toString("hex").includes(name.toString("hex"))).toBe(false);
          expect(mark.toLowerCase().includes(name.toString("hex"))).toBe(false);
          expect(mark.includes(name.toString("base64url"))).toBe(false);
        }
      }, 60_000);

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

        // A role holds a permission by a child of the type for that, named by the permission:
        // a child of another type with that name is not one.
        const hollow = await m.create({ parent_id: roles.id, doc: { name: unique("role"), type: "atom.role" } });
        c.discard(hollow);
        await m.create({ parent_id: hollow.id, doc: { name: get.id, type: "atom" } });
        const h = await leaf("h");
        await grant(c, h, { user }, hollow);
        expect(await m.can(user.id, "atom.get", h.id)).toBe(false);

        // A grant is an atom of the type for that: something else in a grant list, under
        // the user's id and with a role in it, gives nothing.
        const m2 = await leaf("m");
        const lists = (await m.byUrn("rbac"))!;
        const listOfM = await m.create({ parent_id: lists.id, doc: { name: m2.id, type: "atom.rbac" } });
        c.discard(listOfM);
        const looksLike = await m.create({ parent_id: listOfM.id, doc: { name: user.id, type: "atom", role_id: reader.id } });
        expect(await m.can(user.id, "atom.get", m2.id)).toBe(false);
        await m.remove(looksLike.id);
        await m.create({ parent_id: listOfM.id, doc: { name: user.id, type: "atom.rbac.user", role_id: reader.id } });
        expect(await m.can(user.id, "atom.get", m2.id)).toBe(true);

        // A group has its members in its child named `members`, each an atom of the type
        // for that, named by the user. What is made elsewhere under the group, or there
        // as something else, makes nobody a member.
        const group = async (folder: { name: string; type: string }, member: string) => {
          const made = await m.create({ parent_id: groups.id, doc: { name: unique("group"), type: "atom.group" } });
          c.discard(made);
          const inside = await m.create({ parent_id: made.id, doc: folder });
          await m.create({ parent_id: inside.id, doc: { name: user.id, type: member } });
          return made;
        };
        const tries: [string, { name: string; type: string }, string, boolean][] = [
          ["i", { name: "others", type: "atom.group.member.folder" }, "atom.group.member", false],
          ["j", { name: "members", type: "atom.folder" }, "atom.group.member", false],
          ["k", { name: "members", type: "atom.group.member.folder" }, "atom", false],
          ["l", { name: "members", type: "atom.group.member.folder" }, "atom.group.member", true],
        ];
        for (const [name, folder, member, counts] of tries) {
          const resource = await leaf(name);
          await grant(c, resource, { group: await group(folder, member) }, reader);
          expect([name, await m.can(user.id, "atom.get", resource.id)]).toEqual([name, counts]);
        }
        // and `members` is found by its name, however many others of its type there are before it
        const crowded = await group({ name: "members", type: "atom.group.member.folder" }, "atom.group.member");
        for (let i = 0; i < 20; i++) await m.create({ parent_id: crowded.id, doc: { name: `a-${i}`, type: "atom.group.member.folder" } });
        const n = await leaf("n");
        await grant(c, n, { group: crowded }, reader);
        expect(await m.can(user.id, "atom.get", n.id)).toBe(true);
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
        await batch(m, async b => {
          for (let i = 0; i < GROUP_GRANTS_LIMIT - 1; i++) {
            await b.create({ parent_id: list, doc: { name: `group-${String(i).padStart(4, "0")}`, type: "atom.rbac.group", role_id: reader.id } });
          }
          await b.create({ parent_id: list, doc: { name: group.id, type: "atom.rbac.group", role_id: reader.id } });
        });
        expect(await m.can(member.id, "atom.get", leaf.id)).toBe(true);

        // There is no room for one more. A grant comes into a list only by being made there
        // (P16), so that is where the thousand is counted.
        await fails(m.create({ parent_id: list, doc: { name: "one-more", type: "atom.rbac.group", role_id: reader.id } }), "atom.too_many");
        // grants to users are not counted
        expect((await grant(c, leaf, { user: member }, reader)).type).toBe("atom.rbac.user");
        // and with one of the thousand gone, there is room again
        await m.remove((await m.child(list, "group-0000"))!.id);
        expect((await m.create({ parent_id: list, doc: { name: "one-more", type: "atom.rbac.group", role_id: reader.id } })).type).toBe("atom.rbac.group");
      }, 60_000);

      c.rule("P14", "listing as a user asks at most ten thousand grants to groups for one answer, and then says where to go on", "new", async m => {
        const root = await c.root();
        const [stranger, user] = [await makeUser(c), await makeUser(c)];
        const reader = await makeRole(c, ["atom.list"]);
        const lists = (await m.byUrn("rbac"))!;
        // 21 children, each with a grant list of its own that holds 999 grants to groups
        // nobody is in. To learn that a user holds nothing by such a list, every one of
        // its 999 has to be asked. Ten lists are 9,990; an eleventh would make it 10,989,
        // so it is left for the next answer. Three of the lists name one user directly,
        // with a role that holds the permission: that is found without asking a group.
        const count = 21;
        const direct = [3, 10, 20];
        const made: string[] = [];
        await batch(m, async b => {
          for (let i = 0; i < count; i++) {
            const name = `c-${String(i).padStart(2, "0")}`;
            made.push(name);
            const child = await b.create({ parent_id: root.id, doc: { name, type: "atom" } });
            const list = await b.create({ parent_id: lists.id, doc: { name: child.id, type: "atom.rbac" } });
            c.discard(list);
            for (let g = 0; g < GROUP_GRANTS_LIMIT - 1; g++) {
              await b.create({ parent_id: list.id, doc: { name: `group-${String(g).padStart(4, "0")}`, type: "atom.rbac.group", role_id: reader.id } });
            }
            if (direct.includes(i)) await b.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: reader.id } });
          }
        });
        const answers = async (who: Atom) => {
          const pages: [string[], boolean][] = [];
          for (let after: string | undefined; ; ) {
            const page = await m.childrenAs(who.id, "atom.list", root.id, { after });
            pages.push([page.atoms.map(a => a.name), page.next !== null]);
            if (page.next === null) return pages;
            after = page.next;
          }
        };

        // who holds nothing: ten lists for one answer, ten for the next, and the last
        expect(await answers(stranger)).toEqual([[[], true], [[], true], [[], false]]);

        // Who is named by three of the lists: those three cost nothing of the ten
        // thousand, so the first answer gets as far as twelve children (ten lists asked,
        // two found by name) and the second through the rest.
        expect(await answers(user)).toEqual([[[made[3]!, made[10]!], true], [[made[20]!], false]]);

        // The same holds for a subtree, and a second permission is asked from the same count.
        // A chain, so that the order is fixed: a top and 21 atoms one below the other, each
        // with a grant list of its own that names the user directly with a role that holds
        // atom.list and not atom.get, and holds 999 grants to groups. That the user holds
        // atom.list costs nothing; whether it also holds atom.get costs 999 asks a list. So
        // ten atoms of the chain fit into one answer, and the eleventh is the next answer's.
        const top = await m.create({ parent_id: root.id, doc: { name: "chain", type: "atom.folder" } });
        await grant(c, top, { user }, reader);
        let at = top;
        const chain: string[] = [top.name];
        await batch(m, async b => {
          for (let i = 0; i < 21; i++) {
            at = await b.create({ parent_id: at.id, doc: { name: `link-${String(i).padStart(2, "0")}`, type: "atom.folder" } });
            chain.push(at.name);
            const list = await b.create({ parent_id: lists.id, doc: { name: at.id, type: "atom.rbac" } });
            c.discard(list);
            await b.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: reader.id } });
            for (let g = 0; g < GROUP_GRANTS_LIMIT - 1; g++) {
              await b.create({ parent_id: list.id, doc: { name: `group-${String(g).padStart(4, "0")}`, type: "atom.rbac.group", role_id: reader.id } });
            }
          }
        });
        const pages: string[][] = [];
        for (let after: string | undefined; ; ) {
          const page = await m.subtreeAs(user.id, "atom.list", top.id, { after }, "atom.get");
          expect(page.held).toEqual(page.atoms.map(() => false));
          pages.push(page.atoms.map(a => a.name));
          if (page.next === null) break;
          after = page.next;
        }
        expect(pages).toEqual([chain.slice(0, 11), chain.slice(11, 21), chain.slice(21)]);
      }, 240_000);

      c.rule("P15", "a grant is small: its doc is at most a kibibyte", "new", async m => {
        const root = await c.root();
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        const user = await makeUser(c);
        const reader = await makeRole(c, ["atom.get"]);
        const given = await grant(c, leaf, { user }, reader);
        const list = given.parent_id!;
        const filled = (doc: Record<string, string>, bytes: number) => {
          const without = Buffer.byteLength(JSON.stringify({ ...doc, note: "" }), "utf8");
          // letters of two bytes each, and one of one byte when the number is odd: the limit is in bytes
          const room = bytes - without;
          return { ...doc, note: "ü".repeat(Math.floor(room / 2)) + "x".repeat(room % 2) };
        };
        const asUser = { name: "someone", type: "atom.rbac.user", role_id: reader.id };
        const asGroup = { name: "some-group", type: "atom.rbac.group", role_id: reader.id };

        // exactly a kibibyte is taken, one byte more is not: for both kinds of grant, made or changed
        for (const doc of [asUser, asGroup]) {
          await fails(m.create({ parent_id: list, doc: filled(doc, GRANT_LIMIT + 1) }), "atom.too_large");
          const made = await m.create({ parent_id: list, doc: filled(doc, GRANT_LIMIT) });
          expect(Buffer.byteLength(JSON.stringify(made.doc), "utf8")).toBe(GRANT_LIMIT);
          await fails(m.update(made.id, { doc: filled(doc, GRANT_LIMIT + 1) }), "atom.too_large");
        }
        // what is not a grant is not held to it, and the grant that was there still counts
        const large = await m.create({ parent_id: list, doc: filled({ name: "large", type: "atom" }, GRANT_LIMIT + 1) });
        expect((await m.get(large.id))?.type).toBe("atom");
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(true);
      });

      c.rule("P16", "a grant list and a grant are made where they belong and stay what and where they are; a grant list keeps its name", "new", async m => {
        const root = await c.root();
        const lists = (await m.byUrn("rbac"))!;
        const [owner, other] = [await makeUser(c), await makeUser(c)];
        const sharer = await makeRole(c, ["atom.get", "atom.share"]);
        const folder = await m.create({ parent_id: root.id, doc: { name: "owned", type: "atom.folder" } });
        const given = await grant(c, folder, { user: owner }, sharer);
        const list = (await m.get(given.parent_id!))!;
        const elsewhere = await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: "atom.folder" } });

        // made only where they belong
        await fails(m.create({ parent_id: root.id, doc: { name: elsewhere.id, type: "atom.rbac" } }), "grant.fixed");
        await fails(m.create({ parent_id: null, doc: { name: unique("list"), type: "atom.rbac" } }), "grant.fixed");
        await fails(m.create({ parent_id: root.id, doc: { name: other.id, type: "atom.rbac.user", role_id: sharer.id } }), "grant.fixed");
        await fails(m.create({ parent_id: lists.id, doc: { name: other.id, type: "atom.rbac.group", role_id: sharer.id } }), "grant.fixed");

        // A grant list keeps its name. Renamed after the id of another atom, it would come
        // to govern that atom: here the members of the administrators, whom the owner of a
        // folder of their own could then join.
        const administrators = (await m.byUrn("group/administrators/members"))!;
        await fails(m.update(list.id, { doc: { ...list.doc, name: administrators.id } }), "grant.fixed");
        expect((await m.child(lists.id, administrators.id))).toBeNull();
        expect(await m.can(owner.id, "atom.share", administrators.id)).toBe(false);
        expect(await m.can(owner.id, "atom.get", administrators.id)).toBe(false);
        // nor after any other name, whether or not an atom has it
        await fails(m.update(list.id, { doc: { ...list.doc, name: "no-such-atom" } }), "grant.fixed");
        expect((await m.get(list.id))?.name).toBe(folder.id);

        // nothing becomes one by a change, and nothing stops being one
        const plain = await m.create({ parent_id: list.id, doc: { name: other.id, type: "atom", role_id: sharer.id } });
        await fails(m.update(plain.id, { doc: { ...plain.doc, type: "atom.rbac.user" } }), "grant.fixed");
        await fails(m.update(given.id, { doc: { ...given.doc, type: "atom.rbac.group" } }), "grant.fixed");
        await fails(m.update(given.id, { doc: { ...given.doc, type: "atom" } }), "grant.fixed");
        await fails(m.update(list.id, { doc: { ...list.doc, type: "atom.folder" } }), "grant.fixed");
        const third = await m.create({ parent_id: root.id, doc: { name: "third", type: "atom" } });
        const folderInLists = await m.create({ parent_id: lists.id, doc: { name: third.id, type: "atom.folder" } });
        c.discard(folderInLists);
        await fails(m.update(folderInLists.id, { doc: { ...folderInLists.doc, type: "atom.rbac" } }), "grant.fixed");
        // directly under `rbac` and in a grant list, not further down
        await fails(m.create({ parent_id: folderInLists.id, doc: { name: third.id, type: "atom.rbac" } }), "grant.fixed");
        const folderInList = await m.create({ parent_id: list.id, doc: { name: "a-folder", type: "atom.folder" } });
        await fails(m.create({ parent_id: folderInList.id, doc: { name: other.id, type: "atom.rbac.user", role_id: sharer.id } }), "grant.fixed");

        // nor is moved
        const second = await grant(c, elsewhere, { user: other }, sharer);
        await fails(m.move(list.id, root.id), "grant.fixed");
        await fails(m.move(list.id, folderInLists.id), "grant.fixed");
        await fails(m.move(given.id, second.parent_id!), "grant.fixed");
        await fails(m.move(given.id, root.id), "grant.fixed");

        // what a grant says can change: its role, and whom it names
        const changed = await m.update(given.id, { doc: { ...given.doc, role_id: (await makeRole(c, ["atom.get"])).id } });
        expect(changed.type).toBe("atom.rbac.user");
        expect(await m.can(owner.id, "atom.share", folder.id)).toBe(false);
        expect(await m.can(owner.id, "atom.get", folder.id)).toBe(true);
        const named = await makeUser(c);
        await m.update(given.id, { doc: { ...changed.doc, name: named.id } });
        expect(await m.can(owner.id, "atom.get", folder.id)).toBe(false);
        expect(await m.can(named.id, "atom.get", folder.id)).toBe(true);
        // and a grant or a list can go: with the list, its grants
        await m.remove(given.id);
        expect(await m.can(named.id, "atom.get", folder.id)).toBe(false);
        const last = await grant(c, folder, { user: owner }, sharer);
        expect(await m.can(owner.id, "atom.get", folder.id)).toBe(true);
        // the list, the plain atom and the folder in it, and the last grant
        expect(await m.remove(list.id)).toBe(4);
        expect(await m.get(last.id)).toBeNull();
        expect(await m.can(owner.id, "atom.get", folder.id)).toBe(false);
      });

      c.rule("P17", "the folders a permission is read from keep their urn, name, type and place, and are not removed", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const reader = await makeRole(c, ["atom.get"]);
        const leaf = await m.create({ parent_id: root.id, doc: { name: "leaf", type: "atom" } });
        await grant(c, leaf, { user }, reader);
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(true);
        const system = (await m.byUrn("system"))!;

        for (const urn of ["rbac", "roles", "groups", "permissions"]) {
          const folder = (await m.byUrn(urn))!;
          await fails(m.update(folder.id, { urn: null }), "atom.kept");
          await fails(m.update(folder.id, { urn: `${urn}-elsewhere` }), "atom.kept");
          await fails(m.update(folder.id, { doc: { ...folder.doc, name: `${folder.name}-renamed` } }), "atom.kept");
          await fails(m.update(folder.id, { doc: { ...folder.doc, type: "atom.folder" } }), "atom.kept");
          await fails(m.move(folder.id, root.id), "atom.kept");
          await fails(m.move(folder.id, null), "atom.kept");
          await fails(m.remove(folder.id), "atom.kept");
          await fails(m.update(folder.id, { doc: { ...folder.doc, system: !folder.system } }), "atom.kept");
          // what holds it neither goes nor is moved: moved under a folder of someone's, it
          // would put every grant list under that folder's list
          await fails(m.remove(system.id), "atom.kept");
          await fails(m.move(system.id, root.id), "atom.kept");
          // and nothing else can take its urn
          await fails(m.create({ parent_id: root.id, doc: { name: `in-place-of-${urn}`, type: "atom.folder" }, urn }), "atom.urn_taken");
          // what is not its urn, name, type or place can change
          expect((await m.update(folder.id, { config: { note: "kept" } })).config).toEqual({ note: "kept" });
          await m.update(folder.id, { config: folder.config ?? null });
          expect((await m.byUrn(urn))?.id).toBe(folder.id);
        }
        expect(await m.can(user.id, "atom.get", leaf.id)).toBe(true);

        // and the root they lie in keeps what it is found by, and what it is
        await fails(m.update(system.id, { urn: null }), "atom.kept");
        await fails(m.update(system.id, { urn: "system-before" }), "atom.kept");
        await fails(m.update(system.id, { doc: { ...system.doc, name: "renamed" } }), "atom.kept");
        await fails(m.update(system.id, { doc: { ...system.doc, type: "atom.folder" } }), "atom.kept");
        await fails(m.update(system.id, { doc: { ...system.doc, system: !system.system } }), "atom.kept");
        await fails(m.create({ parent_id: root.id, doc: { name: "another-system", type: "atom.folder" }, urn: "system" }), "atom.urn_taken");
      });

      c.rule("P18", "a permission named atom.* is asked of a system atom as system.*, and where there is no system.*, nobody holds it there", "new", async m => {
        const root = await c.root();
        const plain = await m.create({ parent_id: root.id, doc: { name: "plain", type: "atom" } });
        const kept = await m.create({ parent_id: root.id, doc: { name: "kept", type: "atom", system: true } });
        const [atomOnly, systemOnly] = [await makeUser(c), await makeUser(c)];
        await grant(c, root, { user: atomOnly }, await makeRole(c, ["atom.get", "atom.list"]));
        await grant(c, root, { user: systemOnly }, await makeRole(c, ["system.get", "system.list"]));

        expect(await m.can(atomOnly.id, "atom.get", plain.id)).toBe(true);
        expect(await m.can(atomOnly.id, "atom.get", kept.id)).toBe(false);
        expect(await m.can(systemOnly.id, "atom.get", plain.id)).toBe(false);
        expect(await m.can(systemOnly.id, "atom.get", kept.id)).toBe(true);
        // what is named system.* is asked as it is, of any atom
        expect(await m.can(systemOnly.id, "system.get", plain.id)).toBe(true);
        expect(await m.can(atomOnly.id, "system.get", kept.id)).toBe(false);

        // and so when listing: each child is asked by what it is
        expect((await m.childrenAs(atomOnly.id, "atom.list", root.id)).atoms.map(a => a.name)).toEqual(["plain"]);
        expect((await m.childrenAs(systemOnly.id, "atom.list", root.id)).atoms.map(a => a.name)).toEqual(["kept"]);
        expect(names((await m.subtreeAs(systemOnly.id, "atom.list", root.id)).atoms)).toEqual([]);
        expect(names((await m.subtreeAs(atomOnly.id, "atom.list", root.id)).atoms)).toEqual([root.name, "plain"].sort());

        // A permission of someone's own, with no system.* beside it: held on what is not a
        // system atom, held by nobody on a system atom, and a listing that names it still answers.
        const permissions = (await m.byUrn("permissions"))!;
        const publish = await m.create({ parent_id: permissions.id, doc: { name: unique("atom.publish"), type: "atom.permission" } });
        c.discard(publish);
        const publisher = await makeUser(c);
        const role = await makeRole(c, ["atom.list", "system.list"]);
        await m.create({ parent_id: role.id, doc: { name: publish.id, type: "atom.role.permission" } });
        await grant(c, root, { user: publisher }, role);
        expect(await m.can(publisher.id, publish.name, plain.id)).toBe(true);
        expect(await m.can(publisher.id, publish.name, kept.id)).toBe(false);
        expect((await m.childrenAs(publisher.id, publish.name, root.id)).atoms.map(a => a.name)).toEqual(["plain"]);
        // asked as the second permission, too: the system atom is listed, and it is not held there
        const both = await m.childrenAs(publisher.id, "atom.list", root.id, undefined, publish.name);
        expect([both.atoms.map(a => a.name), both.held]).toEqual([["kept", "plain"], [false, true]]);
        expect(names((await m.subtreeAs(publisher.id, publish.name, root.id)).atoms)).toEqual([root.name, "plain"].sort());
      });

      c.rule("P19", "listing as a user can say, for each atom shown, whether the user also holds a second permission", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        await grant(c, root, { user }, await makeRole(c, ["atom.list", "atom.get"]));
        const listOnly = await makeRole(c, ["atom.list"]);
        for (const name of ["a", "b", "c", "d"]) {
          const child = await m.create({ parent_id: root.id, doc: { name, type: "atom" } });
          if (name === "b" || name === "d") await grant(c, child, { user }, listOnly);
        }

        const page = await m.childrenAs(user.id, "atom.list", root.id, undefined, "atom.get");
        expect(page.atoms.map(a => a.name)).toEqual(["a", "b", "c", "d"]);
        expect(page.held).toEqual([true, false, true, false]);
        // a page at a time, each answer with its own
        const first = await m.childrenAs(user.id, "atom.list", root.id, { limit: 3 }, "atom.get");
        expect([first.atoms.map(a => a.name), first.held]).toEqual([["a", "b", "c"], [true, false, true]]);
        const second = await m.childrenAs(user.id, "atom.list", root.id, { limit: 3, after: first.next! }, "atom.get");
        expect([second.atoms.map(a => a.name), second.held, second.next]).toEqual([["d"], [false], null]);
        // without a second permission, nothing is said of one
        expect((await m.childrenAs(user.id, "atom.list", root.id)).held).toBeUndefined();
        // a page cut short by its size says it of the atoms it holds, and no more
        const heavy = await m.create({ parent_id: root.id, doc: { name: "heavy", type: "atom.folder" } });
        const large = "ü".repeat((DOC_LIMIT - 200) / 2);
        for (let i = 0; i < 5; i++) await m.create({ parent_id: heavy.id, doc: { name: `large-${i}`, type: "atom", text: large }, config: { text: large } });
        const cut = await m.childrenAs(user.id, "atom.list", heavy.id, undefined, "atom.get");
        expect(cut.atoms).toHaveLength(4);
        expect(cut.held).toEqual([true, true, true, true]);
        // a mark is for the list it was given for, the second permission included
        await fails(m.childrenAs(user.id, "atom.list", root.id, { limit: 3, after: first.next! }), "page.invalid");
        await fails(m.childrenAs(user.id, "atom.list", root.id, undefined, "atom.no-such"), "permission.unknown");

        // and the same of a subtree
        const below = await m.subtreeAs(user.id, "atom.list", root.id, undefined, "atom.get");
        expect(below.atoms.map(a => a.name)).toEqual([root.name, ...(await m.subtree(root.id)).atoms.slice(1).map(a => a.name)]);
        expect(below.held).toEqual(below.atoms.map(a => a.name !== "b" && a.name !== "d"));

        // What is said is what the user holds, however it is held: by a grant of its own, by
        // a group, on a system atom (where atom.get is asked as system.get, P18).
        const mixed = await m.create({ parent_id: root.id, doc: { name: "mixed", type: "atom.folder" } });
        const group = await makeGroup(c, [user]);
        const byGroup = await m.create({ parent_id: mixed.id, doc: { name: "by-group", type: "atom" } });
        await grant(c, byGroup, { group }, await makeRole(c, ["atom.list", "atom.get"]));
        const sysRead = await m.create({ parent_id: mixed.id, doc: { name: "system-read", type: "atom", system: true } });
        await grant(c, sysRead, { user }, await makeRole(c, ["system.list", "system.get"]));
        const sysList = await m.create({ parent_id: mixed.id, doc: { name: "system-list", type: "atom", system: true } });
        await grant(c, sysList, { user }, await makeRole(c, ["system.list", "atom.get"]));
        await m.create({ parent_id: mixed.id, doc: { name: "plain", type: "atom" } });
        for (const answer of [await m.childrenAs(user.id, "atom.list", mixed.id, undefined, "atom.get"), await m.subtreeAs(user.id, "atom.list", mixed.id, undefined, "atom.get")]) {
          const asked = await Promise.all(answer.atoms.map(atom => m.can(user.id, "atom.get", atom.id)));
          expect(answer.held).toEqual(asked);
        }
        const mixedChildren = await m.childrenAs(user.id, "atom.list", mixed.id, undefined, "atom.get");
        expect([mixedChildren.atoms.map(a => a.name), mixedChildren.held]).toEqual([["by-group", "plain", "system-list", "system-read"], [true, true, false, true]]);
      }, 30_000);

      c.rule("P20", "a subtree as a user shows the atom and what is below it that the user may see, each after the one it is in; what is not shown hides what is below it; one answer looks at ten thousand atoms at most", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const lister = await makeRole(c, ["atom.list"]);
        await grant(c, root, { user }, lister);
        const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
        const a1 = await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom.folder" } });
        await m.create({ parent_id: a1.id, doc: { name: "a1x", type: "atom" } });
        // b has a grant list of its own that does not name the user; b1, below it, has one that does
        const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
        await grant(c, b, { user: await makeUser(c) }, lister);
        const b1 = await m.create({ parent_id: b.id, doc: { name: "b1", type: "atom" } });
        await grant(c, b1, { user }, lister);
        await m.create({ parent_id: root.id, doc: { name: "c", type: "atom" } });

        const shown = ["a", "a1", "a1x", "c", root.name].sort();
        for (const limit of [1, 2, 100]) {
          const atoms = await all(page => m.subtreeAs(user.id, "atom.list", root.id, page), limit);
          expect([limit, names(atoms)]).toEqual([limit, shown]);
          expect(atoms[0]!.id).toBe(root.id);
          const place = new Map(atoms.map((atom, index) => [atom.id, index]));
          for (const atom of atoms.slice(1)) expect(place.get(atom.parent_id!)!).toBeLessThan(place.get(atom.id)!);
        }
        // b1 is granted, and still not shown: what is not shown hides what is below it
        expect(await m.can(user.id, "atom.list", b1.id)).toBe(true);
        // and what is below it is passed over, not looked at: ten thousand more atoms under b
        // do not make the answer longer
        await batch(m, async b => {
          for (let i = 0; i < 10_001; i++) await b.create({ parent_id: b1.id, doc: { name: `below-${i}`, type: "atom" } });
        });
        const whole = await m.subtreeAs(user.id, "atom.list", root.id, { limit: 1000 });
        expect([names(whole.atoms), whole.next]).toEqual([shown, null]);

        // who may not see the atom gets nothing of it
        const stranger = await makeUser(c);
        expect(await m.subtreeAs(stranger.id, "atom.list", root.id)).toEqual({ atoms: [], next: null });
        // a mark is for this list, where it lay
        const first = await m.subtreeAs(user.id, "atom.list", root.id, { limit: 2 });
        await fails(m.subtree(root.id, { limit: 2, after: first.next! }), "page.invalid");
        await fails(m.subtreeAs(stranger.id, "atom.list", root.id, { limit: 2, after: first.next! }), "page.invalid");
        await fails(m.subtreeAs(user.id, "atom.list", a.id, { limit: 2, after: first.next! }), "page.invalid");
        await fails(m.subtreeAs(user.id, "atom.get", root.id, { limit: 2, after: first.next! }), "page.invalid");
        // and a page is asked for as every page is (H15)
        await fails(m.subtreeAs(user.id, "atom.list", root.id, { limit: 0 }), "page.invalid");
        await fails(m.subtreeAs(user.id, "atom.list", root.id, { limit: 1001 }), "page.invalid");

        // One answer looks at ten thousand atoms at most. Here 10,001 children that the user
        // may not see, each by a grant list of its own, and one at the end that it may.
        const wide = await m.create({ parent_id: root.id, doc: { name: "wide", type: "atom.folder" } });
        const lists = (await m.byUrn("rbac"))!;
        await batch(m, async b => {
          for (let i = 0; i < 10_001; i++) {
            const child = await b.create({ parent_id: wide.id, doc: { name: `h-${String(i).padStart(5, "0")}`, type: "atom" } });
            c.discard(await b.create({ parent_id: lists.id, doc: { name: child.id, type: "atom.rbac" } }));
          }
          await b.create({ parent_id: wide.id, doc: { name: "z-shown", type: "atom" } });
        });
        // A subtree comes in the order of its paths, so the one that is shown can be anywhere
        // among them. The first answer looks at the top and the 9,999 atoms after it: the one
        // that is shown is in it exactly when it is among those.
        const order = (await all(page => m.subtree(wide.id, page), PAGE_LIMIT)).map(x => x.name);
        const inFirst = order.indexOf("z-shown") < 10_000;
        const one = await m.subtreeAs(user.id, "atom.list", wide.id, { limit: 1000 });
        expect(one.next).not.toBeNull();
        expect(one.atoms.map(x => x.name)).toEqual(inFirst ? ["wide", "z-shown"] : ["wide"]);
        const two = await m.subtreeAs(user.id, "atom.list", wide.id, { limit: 1000, after: one.next! });
        expect(two.next).toBeNull();
        expect(two.atoms.map(x => x.name)).toEqual(inFirst ? [] : ["z-shown"]);
      }, 120_000);

      c.rule("P21", "what governs an atom can be asked: the atom whose grant list decides for it, or nothing", "new", async m => {
        const root = await c.root();
        const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
        const inner = await m.create({ parent_id: folder.id, doc: { name: "inner", type: "atom.folder" } });
        const leaf = await m.create({ parent_id: inner.id, doc: { name: "leaf", type: "atom" } });
        const elsewhere = await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: "atom" } });
        // nothing on the path has a list (P1)
        expect(await m.governing(leaf.id)).toBeNull();
        const user = await makeUser(c);
        const reader = await makeRole(c, ["atom.get"]);
        await grant(c, folder, { user }, reader);
        expect(await m.governing(leaf.id)).toBe(folder.id);
        expect(await m.governing(folder.id)).toBe(folder.id);
        expect(await m.governing(elsewhere.id)).toBeNull();
        // the nearest decides (P4), and where an atom is now (P6)
        await grant(c, inner, { user }, reader);
        expect(await m.governing(leaf.id)).toBe(inner.id);
        await m.move(leaf.id, root.id);
        expect(await m.governing(leaf.id)).toBeNull();
        // what lies under rbac named by an atom and is not a grant list governs nothing
        const lists = (await m.byUrn("rbac"))!;
        c.discard(await m.create({ parent_id: lists.id, doc: { name: leaf.id, type: "atom.folder" } }));
        expect(await m.governing(leaf.id)).toBeNull();
        // what is not there is governed by nothing, also when a grant list carries its id
        await m.remove(elsewhere.id);
        expect(await m.governing(elsewhere.id)).toBeNull();
        c.discard(await m.create({ parent_id: lists.id, doc: { name: "no-such-atom", type: "atom.rbac" } }));
        expect(await m.governing("no-such-atom")).toBeNull();
        // the seed's own atoms are governed by the list of system
        const system = (await m.byUrn("system"))!;
        expect(await m.governing((await m.byUrn("roles"))!.id)).toBe(system.id);
        await fails(m.governing(7 as never), "input.invalid");
      });

      c.rule("P22", "the atoms at or below an atom that have a grant list of their own can be listed, at most as many as are asked for", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const reader = await makeRole(c, ["atom.get"]);
        const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
        const a1 = await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom" } });
        const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
        const cAtom = await m.create({ parent_id: root.id, doc: { name: "c", type: "atom" } });
        expect(await m.listedBelow(root.id, 10)).toEqual([]);
        // what lies under rbac named by an atom and is not a grant list does not count
        const lists = (await m.byUrn("rbac"))!;
        c.discard(await m.create({ parent_id: lists.id, doc: { name: cAtom.id, type: "atom.folder" } }));
        expect(await m.listedBelow(root.id, 10)).toEqual([]);
        for (const atom of [root, a1, b]) await grant(c, atom, { user }, reader);
        expect((await m.listedBelow(root.id, 10)).sort()).toEqual([root.id, a1.id, b.id].sort());
        expect(await m.listedBelow(a.id, 10)).toEqual([a1.id]);
        expect(await m.listedBelow(a1.id, 10)).toEqual([a1.id]);
        // at most as many as are asked for: who asks for one more than it wants learns whether there are more
        expect(await m.listedBelow(root.id, 2)).toHaveLength(2);
        await fails(m.listedBelow(root.id, 0), "input.invalid");
        await fails(m.listedBelow(root.id, 1.5), "input.invalid");
        await fails(m.listedBelow(root.id, 10_001), "input.invalid");
        expect(await m.listedBelow("no-such-atom", 10)).toEqual([]);
      });

      c.rule("P23", "a subtree as a user can close atoms: a closed atom is shown as it would be, and nothing below it is shown or read, on that page or the next, so no page is short for what is there; at most a hundred atoms are closed in one subtree", "new", async m => {
        const root = await c.root();
        const user = await makeUser(c);
        const lister = await makeRole(c, ["atom.list"]);
        await grant(c, root, { user }, lister);
        const shut = await m.create({ parent_id: root.id, doc: { name: "shut", type: "atom.folder" } });
        const inside = await m.create({ parent_id: shut.id, doc: { name: "inside", type: "atom" } });
        // An atom after the closed one in the order of the subtree, so that a page can end with it and go on.
        let after = await m.create({ parent_id: root.id, doc: { name: "after", type: "atom" } });
        for (let i = 0; after.id < shut.id && i < 100; i++) {
          await m.remove(after.id);
          after = await m.create({ parent_id: root.id, doc: { name: "after", type: "atom" } });
        }
        // A thousand atoms below what is closed (eleven closed with a thousand each are below).
        await batch(m, async b => {
          for (let i = 0; i < 1000; i++) await b.create({ parent_id: inside.id, doc: { name: `below-${i}`, type: "atom" } });
        });

        const shown = [root.name, "after", "shut"].sort();
        for (const limit of [1, 2, 100]) {
          const pages: Atom[][] = [];
          for (let after: string | undefined; ; ) {
            const page = await m.subtreeAs(user.id, "atom.list", root.id, { limit, after }, undefined, [shut.id]);
            pages.push(page.atoms);
            if (page.next === null) break;
            after = page.next;
          }
          expect([limit, names(pages.flat())]).toEqual([limit, shown]);
          // No page is short for what is closed: every page but the last is full, and none is empty.
          for (const page of pages.slice(0, -1)) expect([limit, page.length]).toEqual([limit, limit]);
          expect(pages.at(-1)!.length).toBeGreaterThan(0);
        }
        // Nor does what is closed make a page short where an answer runs out of what it looks at
        // (P11): the same tree, with its closed atom empty and full, pages the same.
        const tree = await m.create({ parent_id: root.id, doc: { name: "tree", type: "atom.folder" } });
        // In the order of the subtree: one shown, the closed one, ninety-nine hidden with ninety-nine
        // atoms below each (more than one answer looks at), one shown.
        const made: Atom[] = [];
        await batch(m, async b => {
          for (let i = 0; i < 102; i++) made.push(await b.create({ parent_id: tree.id, doc: { name: `n-${i}`, type: "atom.folder" } }));
        });
        made.sort((a, b) => (a.id < b.id ? -1 : 1));
        const box = made[1]!;
        await batch(m, async b => {
          for (const hiddenFolder of made.slice(2, 101)) {
            await grant(c, hiddenFolder, { user: await makeUser(c, b) }, lister, b);
            for (let i = 0; i < 99; i++) await b.create({ parent_id: hiddenFolder.id, doc: { name: `x-${i}`, type: "atom" } });
          }
        });
        const lengths = async () => {
          const found: number[] = [];
          for (let after: string | undefined; ; ) {
            const page = await m.subtreeAs(user.id, "atom.list", tree.id, { limit: 2, after }, undefined, [box.id]);
            found.push(page.atoms.length);
            if (page.next === null) break;
            after = page.next;
          }
          return found;
        };
        const empty = await lengths();
        await batch(m, async b => {
          for (let i = 0; i < 99; i++) await b.create({ parent_id: box.id, doc: { name: `in-${i}`, type: "atom" } });
        });
        expect(await lengths()).toEqual(empty);

        // Shown as it would be: one the user may not see is not shown, and hides what is below it;
        // asked with a second permission, it carries whether that is held, as an open one does.
        const unseen = await m.create({ parent_id: root.id, doc: { name: "unseen", type: "atom.folder" } });
        await grant(c, unseen, { user: await makeUser(c) }, lister);
        await m.create({ parent_id: unseen.id, doc: { name: "under-unseen", type: "atom" } });
        const everything = names(await all(page => m.subtreeAs(user.id, "atom.list", root.id, page, undefined, [shut.id, unseen.id]), 1000));
        expect(everything).toContain("after");
        expect(everything).not.toContain("unseen");
        expect(everything).not.toContain("under-unseen");
        const getter = await makeUser(c);
        await grant(c, root, { user: getter }, await makeRole(c, ["atom.list", "atom.get"]));
        const closedAlone = await m.subtreeAs(getter.id, "atom.list", shut.id, {}, "atom.get", [shut.id]);
        expect([names(closedAlone.atoms), closedAlone.held]).toEqual([["shut"], [true]]);
        const closedAmong = await m.subtreeAs(getter.id, "atom.list", shut.id, {}, "atom.get", [shut.id, root.id]);
        expect(closedAmong.held).toEqual([true]);

        // Closed, the atom asked for is shown alone.
        expect(names((await m.subtreeAs(user.id, "atom.list", shut.id, {}, undefined, [shut.id])).atoms)).toEqual(["shut"]);
        // A mark is for the list with what it closes (H18).
        const first = await m.subtreeAs(user.id, "atom.list", root.id, { limit: 1 }, undefined, [shut.id]);
        await fails(m.subtreeAs(user.id, "atom.list", root.id, { limit: 1, after: first.next! }), "page.invalid");
        // Each look stops at a closed atom: eleven closed, with a thousand atoms below each, do
        // not use up what one answer looks at.
        const many = await m.create({ parent_id: root.id, doc: { name: "many", type: "atom.folder" } });
        const boxes: Atom[] = [];
        await batch(m, async b => {
          for (let bl = 0; bl < 11; bl++) {
            const one = await b.create({ parent_id: many.id, doc: { name: `box-${bl}`, type: "atom.folder" } });
            boxes.push(one);
            for (let i = 0; i < 1000; i++) await b.create({ parent_id: one.id, doc: { name: `in-${i}`, type: "atom" } });
          }
        });
        const whole = await m.subtreeAs(user.id, "atom.list", many.id, { limit: 1000 }, undefined, boxes.map(b => b.id));
        expect([whole.atoms.length, whole.next]).toEqual([12, null]);
        // The same atoms closed, in any order and named twice, are the same list (H18).
        const ids = boxes.map(b => b.id);
        const part = await m.subtreeAs(user.id, "atom.list", many.id, { limit: 2 }, undefined, ids);
        expect((await m.subtreeAs(user.id, "atom.list", many.id, { limit: 2, after: part.next! }, undefined, [...ids].reverse().concat(ids[0]!))).atoms.length).toBe(2);
        // At most a hundred closed, given as ids; one named a hundred and one times is one.
        expect((await m.subtreeAs(user.id, "atom.list", shut.id, {}, undefined, [shut.id, ...Array.from({ length: 99 }, (_, i) => `other-${i}`)])).atoms.length).toBe(1);
        expect((await m.subtreeAs(user.id, "atom.list", shut.id, {}, undefined, Array.from({ length: 101 }, () => shut.id))).atoms.length).toBe(1);
        await fails(m.subtreeAs(user.id, "atom.list", root.id, {}, undefined, new Array(3)), "input.invalid");
        await fails(m.subtreeAs(user.id, "atom.list", root.id, {}, undefined, Array.from({ length: 101 }, (_, i) => `x${i}`)), "input.invalid");
        await fails(m.subtreeAs(user.id, "atom.list", root.id, {}, undefined, "shut" as unknown as string[]), "input.invalid");
      }, 240_000);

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

async function makeUser(c: Chapter, m: Model = c.model()): Promise<Atom> {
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
async function grant(c: Chapter, resource: Atom, to: { user: Atom } | { group: Atom }, role: Atom, m: Model = c.model()): Promise<Atom> {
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

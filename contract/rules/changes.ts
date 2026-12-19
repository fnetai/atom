import { expect } from "bun:test";
import type { Change, Model } from "../model";
import { chapter, fails, unique, type Subject } from "../rule";

// .justai/expert/contract/the-record-of-changes.md: what the Model can show of the record.
// What takes a transaction, several Atoms, a record that has forgotten or a store of an
// earlier format is asked of the kernel's store (src/kernel/store.test.ts), and what a
// request leaves in the record of the server (src/server/changes-read.test.ts).
export function changeRules(subject: Subject) {
  chapter(subject, "the record of changes", c => {
    /** The changes written since `after`, read to the end. */
    const since = async (m: Model, after: number): Promise<Change[]> => {
      const read: Change[] = [];
      for (;;) {
        const page = await m.changes(read.at(-1)?.number ?? after, 1000);
        expect(page.missed).toBe(false);
        if (page.changes.length === 0) return read;
        read.push(...page.changes);
      }
    };
    const last = async (m: Model): Promise<number> => (await m.changes(Number.MAX_SAFE_INTEGER)).last;

    c.rule("C1", "every operation that changes an atom writes one change, and nothing else does", "new", async m => {
      const root = await c.root();
      const from = await last(m);

      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
      await m.update(a.id, { doc: { name: "a", type: "atom", text: "more" } });
      // a change that leaves the atom as it was is a change: the atom counts it (R12), and so does the record
      await m.update(a.id, { doc: { name: "a", type: "atom", text: "more" } });
      await m.move(a.id, b.id);
      await m.move(a.id, b.id);
      await m.remove(b.id);
      expect((await since(m, from)).map(change => [change.kind, change.id])).toEqual([
        ["created", a.id],
        ["created", b.id],
        ["updated", a.id],
        ["updated", a.id],
        ["moved", a.id],
        ["moved", a.id],
        ["removed", b.id],
      ]);

      // an operation that fails writes none
      const now = await last(m);
      await fails(m.create({ parent_id: root.id, doc: { type: "atom" } }), "atom.name_required");
      await fails(m.update(a.id, { doc: { name: "gone", type: "atom" } }), "atom.not_found");
      await fails(m.move(root.id, "nowhere"), "atom.parent_not_found");
      await fails(m.remove(a.id), "atom.not_found");
      // and reading writes none: an atom, a list, what governs it, the record itself
      await m.get(root.id);
      await m.children(root.id);
      await m.subtree(root.id);
      await m.governing(root.id);
      await m.changes(0);
      expect(await last(m)).toBe(now);
    });

    c.rule("C2", "a change says which atom, what happened, where and who, and nothing of what the atom holds", "new", async m => {
      const root = await c.root();
      const from = await last(m);

      const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
      const made = await m.create({ parent_id: folder.id, doc: { name: "one", type: "atom", secret: "in the doc" }, config: { k: "in the config" }, urn: unique("urn") });
      const plain = await m.update(made.id, { doc: { name: "one", type: "atom", secret: "another" }, config: null, urn: null });
      const renamed = await m.update(made.id, { doc: { name: "two", type: "atom.note" } });
      const moved = await m.move(made.id, root.id);
      const still = await m.move(made.id, root.id);
      const below = await m.create({ parent_id: folder.id, doc: { name: "below", type: "atom" } });
      const before = Date.now();
      expect(await m.remove(folder.id)).toBe(2);
      const after = Date.now();

      const [c1, c2, c3, c4, c5, c6, c7, c8] = await since(m, from);
      // of the atom as the change left it
      const of = (atom: typeof made) => ({ id: atom.id, parent_id: atom.parent_id, path: atom.path, name: atom.name, type: atom.type, revision: atom.revision, at: atom.updated_at, by: null });
      expect(c1).toEqual({ number: from + 1, kind: "created", ...of(folder) });
      expect(c2).toEqual({ number: from + 2, kind: "created", ...of(made) });
      // an update that leaves the name and the type says no `was`, whatever else it changed
      expect(c3).toEqual({ number: from + 3, kind: "updated", ...of(plain) });
      expect(c4).toEqual({ number: from + 4, kind: "updated", ...of(renamed), was: { name: "one", type: "atom" } });
      expect(c5).toEqual({ number: from + 5, kind: "moved", ...of(moved), from: { parent_id: folder.id, path: made.path } });
      // moved to the parent it has: where it was is where it is
      expect(c6).toEqual({ number: from + 6, kind: "moved", ...of(still), from: { parent_id: root.id, path: moved.path } });
      expect(c7).toEqual({ number: from + 7, kind: "created", ...of(below) });
      // of one that was removed: as it last was, how many went, and the time it went
      const { at, ...removed } = c8!;
      const { at: _, ...asItWas } = of(folder);
      expect(removed).toEqual({ number: from + 8, kind: "removed", ...asItWas, atoms: 2 });
      // the time it went: the clock's, and after the atom's last (a millisecond after it, where the clock has not passed it)
      const lastOfIt = Date.parse(folder.updated_at);
      expect(Date.parse(at)).toBeGreaterThanOrEqual(Math.max(before, lastOfIt + 1));
      expect(Date.parse(at)).toBeLessThanOrEqual(Math.max(after, lastOfIt + 1));
      expect(new Date(at).toISOString()).toBe(at);

      // `was` where the type alone is another, and where the name alone is
      const other = await m.create({ parent_id: root.id, doc: { name: "other", type: "atom" } });
      await m.update(other.id, { doc: { name: "other", type: "atom.folder" } });
      const again = await m.update(other.id, { doc: { name: "other still", type: "atom.folder" } });
      await m.remove(other.id);
      const [, retyped, renamedOnly, went] = await since(m, from + 8);
      expect([retyped!.was, renamedOnly!.was]).toEqual([
        { name: "other", type: "atom" },
        { name: "other", type: "atom.folder" },
      ]);
      // written in one moment, a removal is still after the atom's last change: its time is the clock's, and past the atom's own (R10)
      expect(went!.at > again.updated_at).toBe(true);
      expect(Date.parse(went!.at) - Date.parse(again.updated_at)).toBeLessThan(1000);

      // nothing of the doc, the config or the urn, before or after
      const said = JSON.stringify([c1, c2, c3, c4, c5, c6, c7, c8]);
      for (const kept of ["in the doc", "another", "in the config", made.urn!]) expect(said).not.toContain(kept);
      const fields = new Set([c1, c2, c3, c4, c5, c6, c7, c8].flatMap(change => Object.keys(change!)));
      expect([...fields].sort()).toEqual(["at", "atoms", "by", "from", "id", "kind", "name", "number", "parent_id", "path", "revision", "type", "was"]);

      // AG12: a change an agent made says the agent as `by` and the user it acted for as `for`;
      // one it made by a held call, who allowed it as `allowed_by`. A user's change says neither.
      const [owner, agent, allower] = ["user-owner", "agent-of-owner", "user-allower"];
      const mark = await last(m);
      const byAgent = await m.create({ parent_id: root.id, doc: { name: "by an agent", type: "atom" } }, { agent, for: owner });
      const allowed = await m.update(byAgent.id, { doc: { name: "by an agent", type: "atom", n: 1 } }, { agent, for: owner, allowed_by: allower });
      await m.remove(byAgent.id, { agent, for: owner });
      const [a1, a2, a3] = await since(m, mark);
      expect(a1).toEqual({ number: mark + 1, kind: "created", ...of(byAgent), by: agent, for: owner });
      expect(a2).toEqual({ number: mark + 2, kind: "updated", ...of(allowed), by: agent, for: owner, allowed_by: allower });
      expect([a3!.kind, a3!.by, a3!.for, a3!.allowed_by]).toEqual(["removed", agent, owner, undefined]);
    });

    c.rule("C3", "by is who asked, a user or an agent acting for one: every operation takes it, remove too, and it is null where none is said", "new", async m => {
      const root = await c.root();
      const from = await last(m);
      const [ada, bo] = ["user-a", "user-b"];

      const made = await m.create({ parent_id: root.id, doc: { name: "one", type: "atom" } }, ada);
      await m.update(made.id, { doc: { name: "one", type: "atom", n: 1 } }, bo);
      // where none is said, the atom goes on naming who wrote it last with a name (R10), and its change says null
      const quiet = await m.update(made.id, { doc: { name: "one", type: "atom", n: 2 } });
      expect(quiet.updated_by).toBe(bo);
      const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
      await m.move(made.id, folder.id, ada);
      await m.move(made.id, root.id);
      await m.remove(made.id, bo);
      await m.remove(folder.id);
      expect((await since(m, from)).map(change => [change.kind, change.by])).toEqual([
        ["created", ada],
        ["updated", bo],
        ["updated", null],
        ["created", null],
        ["moved", ada],
        ["moved", null],
        ["removed", bo],
        ["removed", null],
      ]);
      await fails(m.remove(root.id, 7 as unknown as string), "input.invalid");
      await fails(m.remove(root.id, "" as string), "input.invalid");

      // AG12: who asked may be an agent with the user it acts for. The atom names that user as
      // who made it and changed it last (R1, R10), and the agent beside it; the change names the agent.
      const agent = "agent-of-a";
      const at = await last(m);
      const byAgent = await m.create({ parent_id: root.id, doc: { name: "two", type: "atom" } }, { agent, for: ada });
      expect([byAgent.created_by, byAgent.updated_by, byAgent.created_via, byAgent.updated_via]).toEqual([ada, ada, agent, agent]);
      // where none is said, who wrote it last stays, the agent with them
      const unsaid = await m.update(byAgent.id, { doc: { name: "two", type: "atom", n: 1 } });
      expect([unsaid.updated_by, unsaid.updated_via]).toEqual([ada, agent]);
      // a user's write leaves no agent as who changed it last, and the one who made it stays
      const byUser = await m.move(byAgent.id, root.id, bo);
      expect([byUser.created_by, byUser.created_via, byUser.updated_by, "updated_via" in byUser]).toEqual([ada, agent, bo, false]);
      expect(await m.get(byAgent.id)).toEqual(byUser);
      // a user's atom says no agent at all
      expect(["created_via" in made, "updated_via" in made]).toEqual([false, false]);
      await m.remove(byAgent.id, { agent, for: ada });
      expect((await since(m, at)).map(change => [change.kind, change.by, change.for ?? null])).toEqual([
        ["created", agent, ada],
        ["updated", null, null],
        ["moved", bo, null],
        ["removed", agent, ada],
      ]);
      // anything else is not who asked
      for (const by of [{ agent }, { for: ada }, { agent, for: "" }, { agent: 7, for: ada }, { agent, for: ada, allowed_by: 7 }, { agent, for: ada, more: true }, [agent]]) {
        await fails(m.remove(root.id, by as unknown as string), "input.invalid");
      }
    });

    c.rule("C4", "one operation is one change, which covers what it touched by its paths", "new", async m => {
      const root = await c.root();
      // the folder of the grant lists: the seed's, or one for this rule where the store has no seed
      const lists = (await m.byUrn("rbac")) ?? (await m.create({ parent_id: null, doc: { name: unique("rbac"), type: "atom.folder" }, urn: "rbac" }));
      if (lists.parent_id === null) c.discard(lists);

      const top = await m.create({ parent_id: root.id, doc: { name: "top", type: "atom.folder" } });
      const mid = await m.create({ parent_id: top.id, doc: { name: "mid", type: "atom.folder" } });
      const leaf = await m.create({ parent_id: mid.id, doc: { name: "leaf", type: "atom" } });
      const elsewhere = await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: "atom.folder" } });
      // P9: a grant list of an atom below, with a grant in it
      const list = await m.create({ parent_id: lists.id, doc: { name: leaf.id, type: "atom.rbac" } });
      const grant = await m.create({ parent_id: list.id, doc: { name: "a-user", type: "atom.rbac.user", role_id: "a-role" } });

      const from = await last(m);
      const moved = await m.move(top.id, elsewhere.id);
      expect(await m.remove(top.id)).toBe(3);
      const [first, second, ...rest] = await since(m, from);
      expect(rest).toEqual([]);

      // a move is one change, however many atoms came to lie elsewhere: each lay at or below its `from`, and lies at or below its path
      expect([first!.kind, first!.id, first!.path, first!.from]).toEqual(["moved", top.id, moved.path, { parent_id: root.id, path: top.path }]);
      expect(leaf.path.slice(0, top.path.length)).toEqual(first!.from!.path);
      expect((await m.get(leaf.id))).toBeNull();
      // a remove is one change, of the atom that was removed, with how many went below it and itself
      expect([second!.kind, second!.id, second!.path, second!.atoms]).toEqual(["removed", top.id, moved.path, 3]);
      // the grant list of what went, and what was in it, went with it (P9), told of by no change of their own and not counted
      expect(await m.get(list.id)).toBeNull();
      expect(await m.get(grant.id)).toBeNull();
    });

    c.rule("C5", "the number orders the changes of a store: each one more than the one before, in the order they held", "new", async m => {
      const root = await c.root();
      const from = await last(m);
      const made = [];
      for (let n = 0; n < 5; n++) made.push(await m.create({ parent_id: root.id, doc: { name: `n-${n}`, type: "atom" } }));
      // one that did not hold took no number
      await fails(m.create({ parent_id: root.id, doc: { name: "n-0", type: "atom" } }), "atom.name_taken");
      made.push(await m.create({ parent_id: root.id, doc: { name: "n-5", type: "atom" } }));

      const read = await since(m, from);
      expect(read.map(change => change.number)).toEqual([1, 2, 3, 4, 5, 6].map(n => from + n));
      expect(read.map(change => change.id)).toEqual(made.map(atom => atom.id));
      expect(await last(m)).toBe(from + 6);
    });

    c.rule("C7", "a reader says the number it read last, and is told the newest and whether it missed some", "new", async m => {
      const root = await c.root();
      const from = await last(m);
      for (let n = 0; n < 7; n++) await m.create({ parent_id: root.id, doc: { name: `n-${n}`, type: "atom" } });
      const numbers = (page: { changes: Change[] }) => page.changes.map(change => change.number - from);

      // those after `after`, in their order, at most `limit`, and the newest
      const some = await m.changes(from + 2, 3);
      expect([numbers(some), some.last - from, some.missed]).toEqual([[3, 4, 5], 7, false]);
      // from the number of the last change it was given
      expect(numbers(await m.changes(from + 5, 3))).toEqual([6, 7]);
      // at the end there is nothing, and nothing was missed
      expect(await m.changes(from + 7)).toEqual({ changes: [], first: 1, last: from + 7, missed: false });
      // a hundred where no limit is said, from the first where no number is
      for (let n = 7; n < 120; n++) await m.create({ parent_id: root.id, doc: { name: `n-${n}`, type: "atom" } });
      expect((await m.changes(from)).changes).toHaveLength(100);
      const whole = await m.changes();
      expect([whole.missed, whole.changes.map(change => change.number)]).toEqual([false, Array.from({ length: 100 }, (_, n) => n + 1)]);
      expect((await m.changes(from, 1000)).changes).toHaveLength(120);

      // a number greater than the newest was not given by this record: missed, and no changes
      // the oldest change the record keeps is said with every answer, also where some were missed: the first, while it has forgotten none
      expect(await m.changes(from + 121)).toEqual({ changes: [], first: 1, last: from + 120, missed: true });
      expect((await m.changes(from, 5)).first).toBe(1);
      expect((await m.changes(Number.MAX_SAFE_INTEGER)).missed).toBe(true);

      // what is no number, and no limit
      for (const after of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
        await fails(m.changes(after as number), "input.invalid");
      }
      for (const limit of [0, -1, 1.5, 1001, Number.NaN, "3", null]) {
        await fails(m.changes(from, limit as number), "input.invalid");
      }
    });
  });
}

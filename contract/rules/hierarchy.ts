import { expect } from "bun:test";
import { DEPTH_LIMIT, DOC_LIMIT, PAGE, PAGE_BYTES, PAGE_LIMIT, type Atom } from "../model";
import { compareNames } from "../../src/shared/sort-key";
import { all, bytesOf, chapter, fails, names, unique, type Subject } from "../rule";

// .justai/expert/contract/the-hierarchy.md
export function hierarchyRules(subject: Subject) {
  chapter(subject, "hierarchy", c => {
    c.rule("H1", "an atom without a parent is a root; a parent that is given has to exist", "old", async m => {
      const root = await c.root();
      expect(root.parent_id).toBeNull();
      const gone = await m.create({ parent_id: root.id, doc: { name: "gone", type: "atom.folder" } });
      await m.remove(gone.id);
      await fails(m.create({ parent_id: gone.id, doc: { name: "a", type: "atom" } }), "atom.parent_not_found");
    });

    c.rule("H2", "two children of one parent cannot have the same name, whatever their types", "old", async m => {
      const root = await c.root();
      await m.create({ parent_id: root.id, doc: { name: "same", type: "atom" } });
      await fails(m.create({ parent_id: root.id, doc: { name: "same", type: "atom" } }), "atom.name_taken");
      await fails(m.create({ parent_id: root.id, doc: { name: "same", type: "atom.folder" } }), "atom.name_taken");

      const other = await m.create({ parent_id: root.id, doc: { name: "other", type: "atom" } });
      await fails(m.update(other.id, { doc: { name: "same", type: "atom" } }), "atom.name_taken");
    });

    c.rule("H3", "the same name under two parents is two atoms", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
      const inA = await m.create({ parent_id: a.id, doc: { name: "same", type: "atom" } });
      const inB = await m.create({ parent_id: b.id, doc: { name: "same", type: "atom" } });
      expect(inA.id).not.toBe(inB.id);
    });

    c.rule("H4", "the path of an atom is the ids from its root down to itself", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const b = await m.create({ parent_id: a.id, doc: { name: "b", type: "atom.folder" } });
      const leaf = await m.create({ parent_id: b.id, doc: { name: "leaf", type: "atom" } });
      expect(root.path).toEqual([root.id]);
      expect(leaf.path).toEqual([root.id, a.id, b.id, leaf.id]);
    });

    c.rule("H5", "an atom of any type can have children", "old", async m => {
      const root = await c.root();
      const notAFolder = await m.create({ parent_id: root.id, doc: { name: "note", type: "atom" } });
      const child = await m.create({ parent_id: notAFolder.id, doc: { name: "under-a-note", type: "atom" } });
      expect(names((await m.children(notAFolder.id)).atoms)).toEqual(["under-a-note"]);
      expect(child.path).toEqual([root.id, notAFolder.id, child.id]);
    });

    c.rule("H6", "children lists the atoms directly below, and subtree the atom with everything below it", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
      await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom" } });
      const a2 = await m.create({ parent_id: a.id, doc: { name: "a2", type: "atom.folder" } });
      await m.create({ parent_id: a2.id, doc: { name: "a2x", type: "atom" } });

      expect(names((await m.children(root.id)).atoms)).toEqual(["a", "b"]);
      expect(names((await m.subtree(a.id)).atoms)).toEqual(["a", "a1", "a2", "a2x"]);
    });

    c.rule("H7", "a move changes the parent, and the path of the atom and of everything below it follows", "old", async m => {
      const root = await c.root();
      const from = await m.create({ parent_id: root.id, doc: { name: "from", type: "atom.folder" } });
      const to = await m.create({ parent_id: root.id, doc: { name: "to", type: "atom.folder" } });
      const box = await m.create({ parent_id: from.id, doc: { name: "box", type: "atom.folder" } });
      const inner = await m.create({ parent_id: box.id, doc: { name: "inner", type: "atom.folder" } });
      const leaf = await m.create({ parent_id: inner.id, doc: { name: "leaf", type: "atom" } });

      const moved = await m.move(box.id, to.id);
      expect(moved.parent_id).toBe(to.id);
      expect(moved.path).toEqual([root.id, to.id, box.id]);
      expect((await m.get(leaf.id))?.path).toEqual([root.id, to.id, box.id, inner.id, leaf.id]);
      expect((await m.children(from.id)).atoms).toEqual([]);
      expect(names((await m.subtree(to.id)).atoms)).toEqual(["box", "inner", "leaf", "to"]);
    });

    c.rule("H8", "a move to no parent makes the atom a root", "old", async m => {
      const root = await c.root();
      const box = await m.create({ parent_id: root.id, doc: { name: unique("box"), type: "atom.folder" } });
      const leaf = await m.create({ parent_id: box.id, doc: { name: "leaf", type: "atom" } });
      c.discard(box);

      const moved = await m.move(box.id, null);
      expect(moved.parent_id).toBeNull();
      expect(moved.path).toEqual([box.id]);
      expect((await m.get(leaf.id))?.path).toEqual([box.id, leaf.id]);
    });

    c.rule("H9", "a move into a parent that has a child of that name is refused", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom.folder" } });
      const inA = await m.create({ parent_id: a.id, doc: { name: "same", type: "atom" } });
      await m.create({ parent_id: b.id, doc: { name: "same", type: "atom" } });
      await fails(m.move(inA.id, b.id), "atom.name_taken");
      expect((await m.get(inA.id))?.parent_id).toBe(a.id);
    });

    c.rule("H10", "a move to a parent that does not exist is refused", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      const gone = await m.create({ parent_id: root.id, doc: { name: "gone", type: "atom.folder" } });
      await m.remove(gone.id);
      await fails(m.move(a.id, gone.id), "atom.parent_not_found");
    });

    c.rule("H11", "an atom cannot be moved under itself or under anything below it", "new", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const b = await m.create({ parent_id: a.id, doc: { name: "b", type: "atom.folder" } });
      await fails(m.move(a.id, a.id), "atom.cycle");
      await fails(m.move(a.id, b.id), "atom.cycle");
      expect((await m.get(b.id))?.path).toEqual([root.id, a.id, b.id]);
    });

    c.rule("H12", "removing an atom removes everything below it", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const a1 = await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom.folder" } });
      const a1x = await m.create({ parent_id: a1.id, doc: { name: "a1x", type: "atom" } });
      const stays = await m.create({ parent_id: root.id, doc: { name: "stays", type: "atom" } });

      expect(await m.remove(a.id)).toBe(3);
      expect(await m.get(a.id)).toBeNull();
      expect(await m.get(a1x.id)).toBeNull();
      expect((await m.get(stays.id))?.id).toBe(stays.id);
    });

    c.rule("H13", "two roots cannot have the same name either", "new", async m => {
      const root = await c.root();
      await fails(m.create({ parent_id: null, doc: { name: root.name, type: "atom.folder" } }), "atom.name_taken");
    });

    c.rule("H14", "children come in natural, case- and accent-folded name order (`file 2` before `file 10`, `drafts` before `Work`, `café` beside `cafe`), breaking ties by raw name in UTF-8 byte order, a page at a time, and a page says where the next begins", "new", async m => {
      const root = await c.root();
      // Natural, case- and accent-folded name order, breaking ties by raw name in UTF-8 byte order.
      const made = ["delta", "Zulu", "alpha", "10", "9", "éclair", "echo", "\uffff", "\u{10000}", "a b", "Bravo", "z"];
      for (const name of made) await m.create({ parent_id: root.id, doc: { name, type: "atom" } });
      const inOrder = ["9", "10", "a b", "alpha", "Bravo", "delta", "echo", "éclair", "z", "Zulu", "\uffff", "\u{10000}"];
      expect(made.toSorted(compareNames)).toEqual(inOrder);
      expect(inOrder).not.toEqual(made.toSorted((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))));

      const first = await m.children(root.id, { limit: 5 });
      expect(first.atoms.map(a => a.name)).toEqual(inOrder.slice(0, 5));
      expect(first.next).not.toBeNull();
      const second = await m.children(root.id, { limit: 5, after: first.next! });
      expect(second.atoms.map(a => a.name)).toEqual(inOrder.slice(5, 10));
      const last = await m.children(root.id, { limit: 5, after: second.next! });
      expect(last.atoms.map(a => a.name)).toEqual(inOrder.slice(10));
      expect(last.next).toBeNull();

      expect((await all(page => m.children(root.id, page), 1)).map(a => a.name)).toEqual(inOrder);
      // a page that takes the last atom knows that it is the end
      expect((await m.children(root.id, { limit: made.length })).next).toBeNull();
    });

    c.rule("H15", "no list comes whole: a page has 100 atoms unless a size is asked for, and never more than 1,000; a size that is not a whole number from 1 to 1,000 is refused with page.invalid", "new", async m => {
      const root = await c.root();
      const count = PAGE_LIMIT + 5;
      for (let i = 0; i < count; i++) await m.create({ parent_id: root.id, doc: { name: `n-${String(i).padStart(4, "0")}`, type: "atom" } });

      for (const list of [(page?: { after?: string; limit?: number }) => m.children(root.id, page), (page?: { after?: string; limit?: number }) => m.subtree(root.id, page)]) {
        const whole = await list();
        expect(whole.atoms).toHaveLength(PAGE);
        expect(whole.next).not.toBeNull();
        expect((await list({ limit: 5 })).atoms).toHaveLength(5);
        // the largest page is filled, and is not the end
        const largest = await list({ limit: PAGE_LIMIT });
        expect(largest.atoms).toHaveLength(PAGE_LIMIT);
        expect(largest.next).not.toBeNull();

        await fails(list({ limit: PAGE_LIMIT + 1 }), "page.invalid");
        await fails(list({ limit: 0 }), "page.invalid");
        await fails(list({ limit: -1 }), "page.invalid");
        await fails(list({ limit: 2.5 }), "page.invalid");
        await fails(list({ limit: "5" as never }), "page.invalid");
        await fails(list({ after: 7 as never }), "page.invalid");
        // what is asked for a page is an object
        await fails(list(7 as never), "page.invalid");
        await fails(list("first" as never), "page.invalid");
      }
      expect(await all(page => m.children(root.id, page), PAGE_LIMIT)).toHaveLength(count);
      expect(await all(page => m.subtree(root.id, page), PAGE_LIMIT)).toHaveLength(count + 1);
    }, 60_000);

    c.rule("H16", "a subtree comes with each atom after the one it is in, a page at a time", "new", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      const a1 = await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom.folder" } });
      await m.create({ parent_id: a1.id, doc: { name: "a1x", type: "atom" } });
      await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });

      const atoms = await all(page => m.subtree(root.id, page), 2);
      expect(names(atoms)).toEqual(["a", "a1", "a1x", "b", root.name].sort());
      expect(atoms[0]!.id).toBe(root.id);
      const place = new Map(atoms.map((atom, index) => [atom.id, index]));
      for (const atom of atoms.slice(1)) expect(place.get(atom.parent_id!)!).toBeLessThan(place.get(atom.id)!);
    });

    c.rule("H17", "an atom is at most 64 levels deep; a create or a move that would go deeper is refused", "new", async m => {
      const root = await c.root();
      const chain: Atom[] = [root];
      while (chain.length < DEPTH_LIMIT) {
        chain.push(await m.create({ parent_id: chain[chain.length - 1]!.id, doc: { name: "down", type: "atom.folder" } }));
      }
      const deepest = chain[chain.length - 1]!;
      expect(deepest.path).toHaveLength(DEPTH_LIMIT);
      await fails(m.create({ parent_id: deepest.id, doc: { name: "too-deep", type: "atom" } }), "atom.too_deep");

      // a pair of atoms, two levels, fits under level 62 and not under level 63
      const pair = await m.create({ parent_id: root.id, doc: { name: "pair", type: "atom.folder" } });
      const inPair = await m.create({ parent_id: pair.id, doc: { name: "in-pair", type: "atom" } });
      await fails(m.move(pair.id, chain[DEPTH_LIMIT - 2]!.id), "atom.too_deep");
      expect((await m.get(inPair.id))?.path).toEqual([root.id, pair.id, inPair.id]);
      const moved = await m.move(pair.id, chain[DEPTH_LIMIT - 3]!.id);
      expect(moved.path).toHaveLength(DEPTH_LIMIT - 1);
      expect((await m.get(inPair.id))?.path).toHaveLength(DEPTH_LIMIT);
      // what lies at the deepest level can be reached a page at a time: its mark is one Atom reads
      expect(await all(page => m.subtree(root.id, page), 1)).toHaveLength(DEPTH_LIMIT + 2);
    }, 60_000);

    c.rule("H18", "a mark is good for the list it was given for and for no other", "new", async m => {
      const root = await c.root();
      const one = await m.create({ parent_id: root.id, doc: { name: "one", type: "atom.folder" } });
      const two = await m.create({ parent_id: root.id, doc: { name: "two", type: "atom.folder" } });
      for (const parent of [one, two]) {
        for (const name of ["a", "b", "c"]) await m.create({ parent_id: parent.id, doc: { name, type: "atom" } });
      }

      const mark = (await m.children(one.id, { limit: 1 })).next!;
      expect((await m.children(one.id, { limit: 1, after: mark })).atoms.map(a => a.name)).toEqual(["b"]);
      await fails(m.children(two.id, { limit: 1, after: mark }), "page.invalid");
      await fails(m.subtree(one.id, { limit: 1, after: mark }), "page.invalid");
      await fails(m.children(one.id, { limit: 1, after: "a" }), "page.invalid");
      await fails(m.children(one.id, { limit: 1, after: mark.slice(0, -2) }), "page.invalid");
      // nor is something far longer than any mark, or a mark for what is no longer there
      await fails(m.children(one.id, { limit: 1, after: "A".repeat(4_000_000) }), "page.invalid");
      const gone = await m.create({ parent_id: root.id, doc: { name: "gone", type: "atom.folder" } });
      for (const name of ["a", "b"]) await m.create({ parent_id: gone.id, doc: { name, type: "atom" } });
      const ofGone = (await m.subtree(gone.id, { limit: 1 })).next!;
      await m.remove(gone.id);
      await fails(m.subtree(gone.id, { limit: 1, after: ofGone }), "page.invalid");
      expect(await m.subtree(gone.id)).toEqual({ atoms: [], next: null });

      // the mark of a subtree is for the subtree where it lay: after a move it is good for nothing,
      // and does not lead into what lies between the old place and the new
      const first = await m.subtree(one.id, { limit: 2 });
      const below = first.next!;
      const second = await m.subtree(one.id, { limit: 2, after: below });
      expect(names([...first.atoms, ...second.atoms])).toEqual(["a", "b", "c", "one"]);
      await m.move(one.id, two.id);
      await fails(m.subtree(one.id, { limit: 2, after: below }), "page.invalid");
      expect(names(await all(page => m.subtree(one.id, page), 2))).toEqual(["a", "b", "c", "one"]);
    });

    c.rule("H19", "a page holds at most eight mebibytes of docs and configs: a page of large atoms is shorter, and says where the next begins", "new", async m => {
      const root = await c.root();
      // Letters of two bytes each: the size of a page is counted in bytes, and here there
      // are twice as many of them as there are characters. Each atom is about two mebibytes.
      const large = "ü".repeat((DOC_LIMIT - 200) / 2);
      const count = 9;
      const made = Array.from({ length: count }, (_, i) => `large-${i}`);
      for (const name of made) await m.create({ parent_id: root.id, doc: { name, type: "atom", text: large }, config: { text: large } });

      for (const list of [(page?: { after?: string; limit?: number }) => m.children(root.id, page), (page?: { after?: string; limit?: number }) => m.subtree(root.id, page)]) {
        const first = await list({ limit: 100 });
        expect(first.atoms.length).toBeGreaterThan(1);
        expect(first.atoms.length).toBeLessThan(count);
        expect(first.next).not.toBeNull();
        expect(bytesOf(first.atoms)).toBeLessThanOrEqual(PAGE_BYTES);
        // and it is as full as it can be: the atom that follows would not have fitted
        const following = await list({ limit: 1, after: first.next! });
        expect(bytesOf([...first.atoms, ...following.atoms])).toBeGreaterThan(PAGE_BYTES);
      }
      expect((await all(page => m.children(root.id, page), 100)).map(a => a.name)).toEqual(made);
      expect(names(await all(page => m.subtree(root.id, page), 100))).toEqual([root.name, ...made].sort());
      // one atom is never too much for a page
      expect((await m.children(root.id, { limit: 1 })).atoms).toHaveLength(1);
    }, 60_000);

    c.rule("H20", "the names of the children of an atom, or of the roots, are read alone: by the bytes of their names (not H14's order), those after a name when one is given, as many as are asked while there are so many, and never more than 1,000; how many that is not a whole number from 1 to 1,000, or a name to go on after that no name could be, is refused with input.invalid", "new", async m => {
      const root = await c.root();
      const holder = await m.create({ parent_id: root.id, doc: { name: "holder", type: "atom.folder" } });
      // Made out of order, and of names that another order would put otherwise: one that folds
      // case, one that reads digits as numbers, and the order of a JavaScript text, in which
      // "\u{10000}" comes before "\uffff" (as in H14).
      const made = ["b", "\u{10000}", "10.0.0", "B", "9.0.0", "\uffff", "a", "1.0.0-rc.1", "1.0.0"];
      for (const name of made) await m.create({ parent_id: holder.id, doc: { name, type: "atom", text: "x".repeat(1000) } });
      const below = await m.create({ parent_id: holder.id, doc: { name: "c", type: "atom.folder" } });
      await m.create({ parent_id: below.id, doc: { name: "deeper", type: "atom" } });
      const ordered = ["1.0.0", "1.0.0-rc.1", "10.0.0", "9.0.0", "B", "a", "b", "c", "\uffff", "\u{10000}"];
      const h14Ordered = ["1.0.0", "1.0.0-rc.1", "9.0.0", "10.0.0", "a", "B", "b", "c", "\uffff", "\u{10000}"];
      // `namesOfChildren` keeps raw UTF-8 byte order; `children` uses H14 order. Only the children, not what is below them.
      expect(await m.namesOfChildren(holder.id, 1000)).toEqual(ordered);
      expect((await all(page => m.children(holder.id, page), 3)).map(atom => atom.name)).toEqual(h14Ordered);
      // As many as asked, and those after a name: a name that is there, or one that is not.
      expect(await m.namesOfChildren(holder.id, 3)).toEqual(ordered.slice(0, 3));
      expect(await m.namesOfChildren(holder.id, 3, "10.0.0")).toEqual(["9.0.0", "B", "a"]);
      expect(await m.namesOfChildren(holder.id, 1000, "A")).toEqual(["B", "a", "b", "c", "\uffff", "\u{10000}"]);
      expect(await m.namesOfChildren(holder.id, 1000, "\uffff")).toEqual(["\u{10000}"]);
      expect(await m.namesOfChildren(holder.id, 1000, "\u{10000}")).toEqual([]);
      // Going on after the last name given reads every name once, whatever is asked at a time.
      for (const size of [1, 2, 7]) {
        const read: string[] = [];
        for (let names = await m.namesOfChildren(holder.id, size); names.length > 0; names = await m.namesOfChildren(holder.id, size, names.at(-1))) read.push(...names);
        expect(read).toEqual(ordered);
      }
      // As many as are asked while there are so many: more than a page of atoms has unless a size is asked for.
      const many = await m.create({ parent_id: root.id, doc: { name: "many", type: "atom.folder" } });
      for (let i = 0; i < 130; i++) await m.create({ parent_id: many.id, doc: { name: `n${String(i).padStart(3, "0")}`, type: "atom" } });
      expect(await m.namesOfChildren(many.id, 120)).toHaveLength(120);
      expect(await m.namesOfChildren(many.id, 1000)).toHaveLength(130);
      // An atom without children has none, and neither has one that is not there.
      expect(await m.namesOfChildren((await m.child(below.id, "deeper"))!.id, 1000)).toEqual([]);
      expect(await m.namesOfChildren(unique("h20-nobody"), 1000)).toEqual([]);
      // No atom stands for the roots: their names are the roots', not the store's.
      const top = unique("h20-root");
      await m.create({ parent_id: null, doc: { name: top, type: "atom.folder" } }).then(atom => c.discard(atom));
      const roots = await m.namesOfChildren(null, 1000);
      expect(roots).toContain(top);
      expect(roots).not.toContain("holder");
      expect(await m.namesOfChildren(null, 1, top.slice(0, -1))).toEqual([top]);
      // How many is asked is a whole number from 1 to 1,000.
      for (const bad of [0, 1.5, 1001]) await fails(m.namesOfChildren(holder.id, bad), "input.invalid");
      // The name to go on after is one a name could be: not empty, well formed, and no longer than a name (R13).
      for (const bad of ["", "n".repeat(256), "\ud800"]) await fails(m.namesOfChildren(holder.id, 10, bad), "input.invalid");
      expect(await m.namesOfChildren(holder.id, 10, "n".repeat(255))).toEqual(["\uffff", "\u{10000}"]);
    });
  });
}

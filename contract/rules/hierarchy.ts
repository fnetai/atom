import { expect } from "bun:test";
import { chapter, fails, names, unique, type Subject } from "../rule";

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
      expect(names(await m.children(notAFolder.id))).toEqual(["under-a-note"]);
      expect(child.path).toEqual([root.id, notAFolder.id, child.id]);
    });

    c.rule("H6", "children lists the atoms directly below, and subtree the atom with everything below it", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom.folder" } });
      await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
      await m.create({ parent_id: a.id, doc: { name: "a1", type: "atom" } });
      const a2 = await m.create({ parent_id: a.id, doc: { name: "a2", type: "atom.folder" } });
      await m.create({ parent_id: a2.id, doc: { name: "a2x", type: "atom" } });

      expect(names(await m.children(root.id))).toEqual(["a", "b"]);
      expect(names(await m.subtree(a.id))).toEqual(["a", "a1", "a2", "a2x"]);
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
      expect(await m.children(from.id)).toEqual([]);
      expect(names(await m.subtree(to.id))).toEqual(["box", "inner", "leaf", "to"]);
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
  });
}

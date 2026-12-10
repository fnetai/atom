import { expect } from "bun:test";
import { chapter, fails, unique, type Subject } from "../rule";

// .justai/expert/contract/the-types.md: what the kernel reads for the types (T14). The rules
// the server asks of a request about atoms are tested with the server.
export function typeRules(subject: Subject) {
  chapter(subject, "types", c => {
    c.rule("T14", "the kernel says whether there are at least so many atoms of a type, in the store and among a parent's children, and the types of a parent's children", "new", async m => {
      const root = await c.root();
      const kind = unique("t14.kind");
      const other = unique("t14.other");
      expect(await m.ofTypeAtLeast(kind, 1)).toBe(false);
      const holder = await m.create({ parent_id: root.id, doc: { name: "holder", type: "atom.folder" } });
      for (let i = 0; i < 3; i++) await m.create({ parent_id: holder.id, doc: { name: `a${i}`, type: kind } });
      await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: kind } });
      await m.create({ parent_id: holder.id, doc: { name: "b", type: other } });
      // Over the whole store.
      expect(await m.ofTypeAtLeast(kind, 4)).toBe(true);
      expect(await m.ofTypeAtLeast(kind, 5)).toBe(false);
      // Among one parent's children only.
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 3)).toBe(true);
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 4)).toBe(false);
      expect(await m.childrenOfTypeAtLeast(holder.id, other, 1)).toBe(true);
      expect(await m.childrenOfTypeAtLeast(root.id, other, 1)).toBe(false);
      // The types of the children, each once, in order, as many as asked.
      expect(await m.typesOfChildren(holder.id, 10)).toEqual([kind, other].sort());
      expect(await m.typesOfChildren(holder.id, 1)).toEqual([[kind, other].sort()[0]!]);
      expect(await m.typesOfChildren(root.id, 10)).toEqual(["atom.folder", kind].sort());
      // A count asked is a whole number from 1 to 1,000.
      for (const bad of [0, 1.5, 1001]) {
        await fails(m.ofTypeAtLeast(kind, bad), "input.invalid");
        await fails(m.childrenOfTypeAtLeast(holder.id, kind, bad), "input.invalid");
        await fails(m.typesOfChildren(holder.id, bad), "input.invalid");
      }
    });
  });
}

import { expect } from "bun:test";
import { chapter, fails, unique, type Subject } from "../rule";

// .justai/expert/contract/the-types.md: what the kernel reads for the types (T14). The rules
// the server asks of a request about atoms are tested with the server.
export function typeRules(subject: Subject) {
  chapter(subject, "types", c => {
    c.rule("T14", "the kernel reads what the types ask, each in a few searches of an index", "new", async m => {
      const root = await c.root();
      const p = unique("t14");
      const kind = `${p}.kind`;
      expect(await m.ofTypeAtLeast(kind, 1)).toBe(false);
      const holder = await m.create({ parent_id: root.id, doc: { name: "holder", type: "atom.folder" } });
      for (let i = 0; i < 3; i++) await m.create({ parent_id: holder.id, doc: { name: `a${i}`, type: kind } });
      await m.create({ parent_id: root.id, doc: { name: "elsewhere", type: kind } });
      // Over the whole store.
      expect(await m.ofTypeAtLeast(kind, 4)).toBe(true);
      expect(await m.ofTypeAtLeast(kind, 5)).toBe(false);
      expect(await m.ofTypeAtLeast(kind, 1000)).toBe(false);
      // Among one atom's children only.
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 3)).toBe(true);
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 4)).toBe(false);
      expect(await m.childrenOfTypeAtLeast(root.id, kind, 2)).toBe(false);
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 1000)).toBe(false);
      // The types of the children, each once, in the order of the bytes of their text (not the
      // order they were made in, nor one that folds case), as many as asked.
      const mixed = await m.create({ parent_id: root.id, doc: { name: "mixed", type: "atom.folder" } });
      for (const [name, type] of [["b1", `${p}.beta`], ["z1", `${p}.Zeta`], ["a1", `${p}.alpha`], ["b2", `${p}.beta`]]) await m.create({ parent_id: mixed.id, doc: { name: name!, type: type! } });
      expect(await m.typesOfChildren(mixed.id, 1000)).toEqual([`${p}.Zeta`, `${p}.alpha`, `${p}.beta`]);
      expect(await m.typesOfChildren(mixed.id, 2)).toEqual([`${p}.Zeta`, `${p}.alpha`]);
      // No atom stands for the roots.
      const top = `${p}.top`;
      await m.create({ parent_id: null, doc: { name: unique("t14-root"), type: top } }).then(made => c.discard(made));
      await m.create({ parent_id: holder.id, doc: { name: "top-below", type: top } });
      expect(await m.childrenOfTypeAtLeast(null, top, 1)).toBe(true);
      expect(await m.childrenOfTypeAtLeast(null, top, 2)).toBe(false);
      const roots = await m.typesOfChildren(null, 1000);
      expect(roots).toContain(top);
      // `kind` is only below the roots: the roots are the roots, not the whole store.
      expect(roots).not.toContain(kind);
      // How many is asked is a whole number: from 1 to 100,000 of the two counts (RN14 asks as many runs as an Atom keeps), from 1 to 1,000 of the types.
      for (const bad of [0, 1.5, 100_001]) {
        await fails(m.ofTypeAtLeast(kind, bad), "input.invalid");
        await fails(m.childrenOfTypeAtLeast(holder.id, kind, bad), "input.invalid");
      }
      expect(await m.ofTypeAtLeast(kind, 100_000)).toBe(false);
      expect(await m.childrenOfTypeAtLeast(holder.id, kind, 100_000)).toBe(false);
      for (const bad of [0, 1.5, 1001]) await fails(m.typesOfChildren(holder.id, bad), "input.invalid");
    });
  });
}

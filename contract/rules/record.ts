import { expect } from "bun:test";
import { chapter, fails, unique, type Subject } from "../rule";

// .justai/expert/contract/the-record.md
export function recordRules(subject: Subject) {
  chapter(subject, "record", c => {
    c.rule("R1", "an atom has an id, a parent, a doc, a config, a urn, and when and by whom", "old", async m => {
      const root = await c.root();
      const by = root.id; // any atom id will do as the one who creates
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, config: { k: 1 }, urn: unique("urn") }, by);

      expect(atom.id).toBeString();
      expect(atom.parent_id).toBe(root.id);
      expect(atom.doc).toEqual({ name: "a", type: "atom" });
      expect(atom.config).toEqual({ k: 1 });
      expect(atom.urn).toStartWith("urn-");
      expect(atom.created_by).toBe(by);
      expect(atom.updated_by).toBe(by);
      expect(Date.parse(atom.created_at)).not.toBeNaN();
      expect(Date.parse(atom.updated_at)).not.toBeNaN();
      expect(await m.get(atom.id)).toEqual(atom);
    });

    c.rule("R2", "name and type are what the doc says, and follow the doc", "old", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "before", type: "atom" } });
      expect([atom.name, atom.type]).toEqual(["before", "atom"]);

      const renamed = await m.update(atom.id, { doc: { name: "after", type: "atom.folder" } });
      expect([renamed.name, renamed.type]).toEqual(["after", "atom.folder"]);
      expect(await m.child(root.id, "before")).toBeNull();
      expect((await m.child(root.id, "after"))?.id).toBe(atom.id);
    });

    c.rule("R3", "a doc without a name or without a type is refused", "new", async m => {
      const root = await c.root();
      await fails(m.create({ parent_id: root.id, doc: { type: "atom" } }), "atom.name_required");
      await fails(m.create({ parent_id: root.id, doc: { name: "", type: "atom" } }), "atom.name_required");
      await fails(m.create({ parent_id: root.id, doc: { name: "a" } }), "atom.type_required");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await fails(m.update(atom.id, { doc: { type: "atom" } }), "atom.name_required");
    });

    c.rule("R4", "the id is given by Atom, differs for every atom and never changes", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
      expect(a.id).not.toBe(b.id);

      const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
      expect((await m.update(a.id, { doc: { name: "a2", type: "atom" } })).id).toBe(a.id);
      expect((await m.move(a.id, folder.id)).id).toBe(a.id);
    });

    c.rule("R5", "the doc is kept as it was given", "old", async m => {
      const root = await c.root();
      const doc = { name: "a", type: "atom", text: "ç ğ ö", list: [1, "two", null, { three: 3 }], deep: { er: { value: false } } };
      const atom = await m.create({ parent_id: root.id, doc });
      expect((await m.get(atom.id))?.doc).toEqual(doc);
    });

    c.rule("R6", "an atom is a system atom when its doc says system: true", "old", async m => {
      const root = await c.root();
      const plain = await m.create({ parent_id: root.id, doc: { name: "plain", type: "atom" } });
      const system = await m.create({ parent_id: root.id, doc: { name: "system", type: "atom", system: true } });
      expect(plain.system).toBe(false);
      expect(system.system).toBe(true);
    });

    c.rule("R7", "an update replaces the doc, the config or the urn as a whole and leaves the parts it does not name", "old", async m => {
      const root = await c.root();
      const urn = unique("urn");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom", keep: 1 }, config: { c: 1 }, urn });

      const docOnly = await m.update(atom.id, { doc: { name: "a", type: "atom", other: 2 } });
      expect(docOnly.doc).toEqual({ name: "a", type: "atom", other: 2 });
      expect(docOnly.config).toEqual({ c: 1 });
      expect(docOnly.urn).toBe(urn);

      const configOnly = await m.update(atom.id, { config: null });
      expect(configOnly.config).toBeNull();
      expect(configOnly.doc).toEqual({ name: "a", type: "atom", other: 2 });
    });

    c.rule("R8", "an atom is found by its urn", "old", async m => {
      const root = await c.root();
      const urn = unique("urn");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn });
      expect((await m.byUrn(urn))?.id).toBe(atom.id);
      expect(await m.byUrn(unique("no-such"))).toBeNull();
    });

    c.rule("R9", "what is not there is null to a read and atom.not_found to a change", "new", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await m.remove(atom.id);

      expect(await m.get(atom.id)).toBeNull();
      await fails(m.update(atom.id, { config: null }), "atom.not_found");
      await fails(m.move(atom.id, null), "atom.not_found");
      await fails(m.remove(atom.id), "atom.not_found");
    });

    c.rule("R10", "an update moves updated_at forward and records who made it", "new", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await Bun.sleep(5);
      const updated = await m.update(atom.id, { doc: { name: "a", type: "atom", n: 1 } }, root.id);
      expect(Date.parse(updated.updated_at)).toBeGreaterThan(Date.parse(atom.updated_at));
      expect(updated.created_at).toBe(atom.created_at);
      expect(updated.updated_by).toBe(root.id);
    });
  });
}

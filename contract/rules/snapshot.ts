import { expect } from "bun:test";
import type { JsonObject } from "../model";
import { chapter, type Subject, unique } from "../rule";
import { loadSnapshot, readSnapshot } from "../snapshot";

export const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));

// .justai/expert/contract/the-snapshot.md
export function snapshotRules(subject: Subject) {
  chapter(subject, "snapshot", c => {
    c.rule("S1", "loading the seed puts every atom of it in the store, under the parent the file gives it", "old", async m => {
      const seed = await readSnapshot(seedFile);
      const loaded = await loadSnapshot(m, seed);

      expect(loaded.atoms.size).toBe(seed.atoms.length);
      for (const atom of seed.atoms) {
        const stored = await m.get(loaded.atoms.get(atom.id)!.id);
        expect(stored).not.toBeNull();
        expect(stored!.type).toBe(atom.doc.type as string);
        // Every atom of the seed is a system atom but `registry`, on which permissions are asked as they are named (G8).
        expect(stored!.system).toBe(atom.doc.system === true);
        expect(atom.doc.system === true).toBe(atom.urn !== "registry");
        expect(stored!.parent_id).toBe(atom.parent_id === null ? null : loaded.atoms.get(atom.parent_id)!.id);
        expect(stored!.urn).toBe(atom.urn ?? null);
      }
    });

    c.rule("S2", "a reference in the file becomes the id of the atom it points at", "old", async m => {
      await loadSnapshot(m, await readSnapshot(seedFile));

      // a member of a group is named by the id of the user
      const root = (await m.byUrn("user/root"))!;
      const members = (await m.byUrn("group/administrators/members"))!;
      expect((await m.children(members.id)).atoms.map(a => a.name)).toEqual([root.id]);

      // a reference that points forward in the file
      const app = (await m.byUrn("app/atom"))!;
      const legacy = (await m.child(app.id, "legacy"))!;
      const schema = (await m.child(legacy.id, "entity-schema"))!;
      expect((app.doc.legacy as { schema_id: string }).schema_id).toBe(schema.id);
    });

    c.rule("S3", "loading the same file again creates nothing and changes nothing", "old", async m => {
      const seed = await readSnapshot(seedFile);
      await loadSnapshot(m, seed);
      const again = await loadSnapshot(m, seed);
      expect([again.created, again.updated]).toEqual([0, 0]);
    });

    c.rule("S4", "after the seed, root and the administrators own the system; the guest holds nothing", "old", async m => {
      await loadSnapshot(m, await readSnapshot(seedFile));
      const types = (await m.byUrn("types"))!;
      const root = (await m.byUrn("user/root"))!;
      const guest = (await m.byUrn("user/guest"))!;

      for (const permission of ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "atom.share"]) {
        expect(await m.can(root.id, permission, types.id)).toBe(true);
        expect(await m.can(guest.id, permission, types.id)).toBe(false);
      }
    });

    c.rule("S5", "a reference a type has by what it extends is a reference too", "new", async m => {
      const name = unique("s5");
      const atom = (id: string, parent_id: string | null, doc: JsonObject, dependsOn: string[] = parent_id === null ? [] : [parent_id]) => ({ id, parent_id, doc, config: null, urn: null, dependsOn, deferredDependsOn: [] });
      const loaded = await loadSnapshot(m, {
        version: "1",
        atoms: [
          atom("top", null, { name, type: "atom.folder" }),
          atom("folder-type", "top", { name: "atom.folder", type: "atom.type" }),
          atom("type-type", "top", { name: "atom.type", type: "atom.type" }),
          atom("base", "top", { name: `${name}.base`, type: "atom.type", paths: [{ ref: true, name: "to", type: "atom" }] }),
          atom("middle", "top", { name: `${name}.middle`, type: "atom.type", extends: `${name}.base` }),
          atom("more", "top", { name: `${name}.more`, type: "atom.type", extends: `${name}.middle` }),
          atom("target", "top", { name: "target", type: "atom.folder" }),
          atom("pointer", "top", { name: "pointer", type: `${name}.more`, to: "target" }, ["top", "target"]),
        ],
      });
      c.discard(loaded.atoms.get("top")!);
      expect((await m.get(loaded.atoms.get("pointer")!.id))!.doc.to).toBe(loaded.atoms.get("target")!.id);
    });
  });
}

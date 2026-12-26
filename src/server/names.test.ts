// SC10, SC12 (the-shell-screens.md): an Atom started on a new store keeps its secret folders,
// which the seed makes after the store is opened, and all that is written into them later,
// out of the index of names: no search answers them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Atom } from "../../contract/model";
import { SECRET_FOLDERS } from "./atoms";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
let atom: Started;

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
});

afterAll(async () => {
  await atom.stop();
});

describe("the secret folders and the index of names (SC10, SC12)", () => {
  test("SC12 on a new store, the secret folders and what is written into them later are in no search; the same name elsewhere is", async () => {
    const { kernel } = atom;
    const root = (await kernel.byUrn("user/root"))!;
    // A role that holds atom.get, granted to root on a folder of its own, where the same name is found.
    const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "finder", type: "atom.role" } });
    await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    const open = await kernel.create({ parent_id: null, doc: { name: "open", type: "atom.folder" } });
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: open.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: root.id, type: "atom.rbac.user", role_id: role.id } });
    await kernel.create({ parent_id: open.id, doc: { name: "fedcba9876543210", type: "atom" } });

    const written: Atom[] = [];
    for (const urn of SECRET_FOLDERS) {
      const folder = await kernel.byUrn(urn);
      expect([urn, folder === null]).toEqual([urn, false]);
      written.push(await kernel.create({ parent_id: folder!.id, doc: { name: "fedcba9876543210", type: "atom" } }));
      // the folder itself is not found by its name
      expect((await kernel.findAs(root.id, "atom.get", folder!.name)).atoms.map(found => found.id)).not.toContain(folder!.id);
    }
    const found = (await kernel.findAs(root.id, "atom.get", "fedcba9876543210")).atoms.map(found => found.id);
    expect(found).toHaveLength(1);
    expect(written.some(made => found.includes(made.id))).toBe(false);
    expect((await kernel.findAs(root.id, "atom.get", "543210")).atoms).toHaveLength(1);
  });
});

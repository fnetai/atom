// SC10, SR12, W14, AG3, MC8: unit tests for the shared `searchAlso` predicate.

import { describe, expect, test } from "bun:test";
import { loadSnapshot, readSnapshot } from "../../../contract/snapshot";
import { asModel, Kernel } from "../../kernel/kernel";
import { SECRET_FOLDERS } from "../atoms";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { searchAlso } from "./predicate";

async function openSeeded(): Promise<Kernel> {
  const kernel = await Kernel.open(":memory:", { unindexed: [...SECRET_FOLDERS] });
  await loadSnapshot(asModel(kernel), await readSnapshot(Bun.fileURLToPath(new URL("../../../seed/system.yaml", import.meta.url))));
  return kernel;
}

describe("searchAlso shared predicate (SC10, W14, MC8)", () => {
  test("excludes secret folders, their descendants, and governedSecret grant lists and children", async () => {
    const kernel = await openSeeded();
    try {
      const vault = (await kernel.byUrn("vault"))!;
      const signInFolder = (await kernel.byUrn("sign-in"))!;
      const nestedFolder = await kernel.create({ parent_id: signInFolder.id, doc: { name: "nested", type: "atom.folder" } });
      const rbac = (await kernel.byUrn("rbac"))!;
      const users = (await kernel.byUrn("users"))!;
      const roles = (await kernel.byUrn("roles"))!;
      const user = await kernel.create({ parent_id: users.id, doc: { name: "reader@example.com", type: "atom.user" } });
      const role = await kernel.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role" } });
      const secretList = await kernel.create({ parent_id: rbac.id, doc: { name: vault.id, type: "atom.rbac" } });
      const secretGrant = await kernel.create({ parent_id: secretList.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });
      const nestedSecretList = await kernel.create({ parent_id: rbac.id, doc: { name: nestedFolder.id, type: "atom.rbac" } });
      const plainFolder = await kernel.create({ parent_id: null, doc: { name: "public-notes", type: "atom.folder" } });
      const plainList = await kernel.create({ parent_id: rbac.id, doc: { name: plainFolder.id, type: "atom.rbac" } });
      const plainGrant = await kernel.create({ parent_id: plainList.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });

      await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        for (const urn of SECRET_FOLDERS) {
          const p = (await tx.placeByUrn(urn))!;
          expect(await also(p)).toBe(false);
        }
        expect(await also((await tx.place(nestedFolder.id))!)).toBe(false);
        expect(await also((await tx.place(secretList.id))!)).toBe(false);
        expect(await also((await tx.place(secretGrant.id))!)).toBe(false);
        expect(await also((await tx.place(nestedSecretList.id))!)).toBe(false);
        expect(await also((await tx.place(plainFolder.id))!)).toBe(true);
        expect(await also((await tx.place(plainList.id))!)).toBe(true);
        expect(await also((await tx.place(plainGrant.id))!)).toBe(true);
      });
    } finally {
      await kernel.close();
    }
  });

  test("enforces excludeSignIn on settings/sign-in and descendants", async () => {
    const kernel = await openSeeded();
    try {
      const signIn = (await kernel.byUrn(SIGN_IN_SETTINGS_URN))!;
      const child = await kernel.create({ parent_id: signIn.id, doc: { name: "child-entry", type: "atom.folder" } });

      await kernel.reading(async tx => {
        const signInPlace = (await tx.place(signIn.id))!;
        const childPlace = (await tx.place(child.id))!;
        const allowHuman = await searchAlso(tx, { excludeSignIn: false });
        const blockMcp = await searchAlso(tx, { excludeSignIn: true });

        expect(await allowHuman(signInPlace)).toBe(true);
        expect(await allowHuman(childPlace)).toBe(true);
        expect(await blockMcp(signInPlace)).toBe(false);
        expect(await blockMcp(childPlace)).toBe(false);
      });
    } finally {
      await kernel.close();
    }
  });

  test("checks scope.permissions for atom.get vs system.get", async () => {
    const kernel = await openSeeded();
    try {
      const plain = await kernel.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } });
      const sys = (await kernel.byUrn("system"))!;

      await kernel.reading(async tx => {
        const plainPlace = (await tx.place(plain.id))!;
        const sysPlace = (await tx.place(sys.id))!;
        const atomOnly = await searchAlso(tx, {
          excludeSignIn: true,
          scope: { token: "tok1", permissions: ["atom.get"], atoms: null },
        });
        const both = await searchAlso(tx, {
          excludeSignIn: true,
          scope: { token: "tok2", permissions: ["atom.get", "system.get"], atoms: null },
        });
        const sysOnly = await searchAlso(tx, {
          excludeSignIn: true,
          scope: { token: "tok3", permissions: ["system.get"], atoms: null },
        });

        expect(await atomOnly(plainPlace)).toBe(true);
        expect(await atomOnly(sysPlace)).toBe(false);
        expect(await both(plainPlace)).toBe(true);
        expect(await both(sysPlace)).toBe(true);
        expect(await sysOnly(plainPlace)).toBe(false);
        expect(await sysOnly(sysPlace)).toBe(true);
      });
    } finally {
      await kernel.close();
    }
  });
});

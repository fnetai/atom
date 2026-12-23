// MC8: what MCP never does, whoever asks; and AG3: what an agent never does, on every door
// (the API, `/mcp`, the gateway). Each refusal is asked after W3 and W14 (what the one who asks
// may not read is not there), so that it says nothing of what is not seen.

import { AtomError, PAGE_LIMIT, type Atom, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { out } from "../atoms";
import { KEPT, REMOVE_AT_MOST } from "../changes";
import { isA, remembering } from "../types/read";

export const SIGN_IN_SETTINGS_URN = "settings/sign-in";

/** MC8, AG3: URN subtrees blocked as both target atom and destination `parent_id`. */
export const BLOCKED_SUBTREE_URNS = ["system", "gateway", "triggers", "registry", "runs", "firings", "vault", "agents", "held"] as const;

/** MC8, AG3: types (and any subtype extending them via T2) blocked from creation/update/modification. */
export const FORBIDDEN_MCP_TYPES = ["gateway.host", "gateway.address", "trigger", "atom.user", "atom.user.directory", "atom.agent", "atom.held_call"] as const;

/** MC8: checks whether `atom` is `settings/sign-in` (or lies below it). */
export async function isSignInSettingsAtom(kernel: KernelReader, atom: Atom): Promise<boolean> {
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  return signInId !== null && (atom.id === signInId || atom.path.includes(signInId));
}

/** MC8: true when `atom` lies at or below a blocked subtree root, a W14 secret folder, `settings/sign-in`, or `userdirs` itself. */
export async function isInBlockedSubtree(kernel: KernelReader, atom: Atom): Promise<boolean> {
  if (await (await out(kernel)).ofReach(atom)) return true;
  if (await isSignInSettingsAtom(kernel, atom)) return true;
  for (const urn of BLOCKED_SUBTREE_URNS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null && (atom.id === place.id || atom.path.includes(place.id))) return true;
  }
  const userdirs = await kernel.placeByUrn("userdirs");
  if (userdirs !== null && atom.id === userdirs.id) return true;
  return false;
}

/** MC8: true when `atom` is blocked as a write target (permitted as destination `parent_id` unless also in a blocked subtree). */
export async function isBlockedTargetOnly(kernel: KernelReader, atom: Atom): Promise<boolean> {
  if (atom.parent_id === null) return true;
  if (atom.system) return true;
  if (atom.type === "atom.user.directory" || (await isA(kernel, atom.type, "atom.user.directory"))) return true;
  if (atom.urn !== null && (KEPT as readonly string[]).includes(atom.urn)) return true;
  return false;
}

/** MC8: true when `type` is or extends a forbidden MCP control-plane type. */
export async function isForbiddenMcpType(kernel: KernelReader, type: string): Promise<boolean> {
  for (const base of FORBIDDEN_MCP_TYPES) {
    if (type === base || (await isA(kernel, type, base))) return true;
  }
  return false;
}

/**
 * MC8: blocks recursive deletion or relocation of any put-away `atom.user.directory`, `KEPT`,
 * `system: true`, or forbidden-type descendant (checking both `listedBelow` and the full subtree
 * bounded by `REMOVE_AT_MOST`). Callers MUST check `mayDo` on `atom` first so unauthorized
 * callers cannot trigger a 10,000-row scan or size oracle.
 */
export async function assertNoProtectedDescendants(kernel: KernelReader, atom: Atom): Promise<void> {
  const blockedRootIds = new Set<string>();
  for (const urn of BLOCKED_SUBTREE_URNS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null) blockedRootIds.add(place.id);
  }
  const userdirsId = (await kernel.placeByUrn("userdirs"))?.id ?? null;
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  const hidden = await out(kernel);

  const isProtectedDesc = async (desc: Atom): Promise<boolean> => {
    if (await hidden.ofReach(desc)) return true;
    if (signInId !== null && (desc.id === signInId || desc.path.includes(signInId))) return true;
    for (const rootId of blockedRootIds) {
      if (desc.id === rootId || desc.path.includes(rootId)) return true;
    }
    if (userdirsId !== null && desc.id === userdirsId) return true;
    if (await isBlockedTargetOnly(kernel, desc)) return true;
    if (await isForbiddenMcpType(kernel, desc.type)) return true;
    return false;
  };

  const below = await kernel.listedBelow(atom.id, REMOVE_AT_MOST);
  if (below.length >= REMOVE_AT_MOST) {
    throw new AtomError("atom.too_many");
  }
  await remembering(kernel, async () => {
    const checkIds = below.filter(id => id !== atom.id);
    for (let i = 0; i < checkIds.length; i += PAGE_LIMIT) {
      const batch = await kernel.getMany(checkIds.slice(i, i + PAGE_LIMIT));
      for (const desc of batch) {
        if (await isProtectedDesc(desc)) {
          throw new AtomError("permission.denied", "atom.delete");
        }
      }
    }
    let seen = 0;
    let after: string | undefined;
    do {
      const page = await kernel.subtree(atom.id, { limit: PAGE_LIMIT, after });
      for (const desc of page.atoms) {
        if (desc.id === atom.id) continue;
        seen++;
        if (seen >= REMOVE_AT_MOST) throw new AtomError("atom.too_many");
        if (await isProtectedDesc(desc)) {
          throw new AtomError("permission.denied", "atom.delete");
        }
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
  });
}

/** MC8, AG3: a new atom under `parent` (null: a root), as `doc` says it; the parent was found readable. */
export async function refuseCreate(kernel: KernelReader, parent: Atom | null, doc: JsonObject): Promise<void> {
  if (parent === null) throw new AtomError("permission.denied", "system.create");
  if (await isInBlockedSubtree(kernel, parent)) throw new AtomError("permission.denied", "atom.create");
  if (doc.system === true) throw new AtomError("permission.denied", "system.create");
  if (typeof doc.type === "string" && (await isForbiddenMcpType(kernel, doc.type))) throw new AtomError("permission.denied", "atom.create");
}

/** MC8, AG3: a change of `target` (found readable), to `doc` when one is given. */
export async function refuseUpdate(kernel: KernelReader, target: Atom, doc: JsonObject | undefined): Promise<void> {
  if ((await isInBlockedSubtree(kernel, target)) || (await isBlockedTargetOnly(kernel, target))) throw new AtomError("permission.denied", "atom.edit");
  if (await isForbiddenMcpType(kernel, target.type)) throw new AtomError("permission.denied", "atom.edit");
  if (doc !== undefined) {
    if ((doc.system === true) !== target.system) throw new AtomError("permission.denied", "system.create");
    if (typeof doc.type === "string" && (await isForbiddenMcpType(kernel, doc.type))) throw new AtomError("permission.denied", "atom.edit");
  }
}

/** MC8, AG3: a move of `target` to `dest` (null: to the roots), both found readable. What lies below is asked after the permissions (`assertNoProtectedDescendants`). */
export async function refuseMove(kernel: KernelReader, target: Atom, dest: Atom | null): Promise<void> {
  if (dest === null) throw new AtomError("permission.denied", "system.create");
  if ((await isInBlockedSubtree(kernel, target)) || (await isBlockedTargetOnly(kernel, target)) || (await isForbiddenMcpType(kernel, target.type))) {
    throw new AtomError("permission.denied", "atom.delete");
  }
  if (await isInBlockedSubtree(kernel, dest)) throw new AtomError("permission.denied", "atom.create");
  // MC8: refuse any cross-governance move requiring `atom.share` (W2, P21), even for administrators.
  const governs = await kernel.governing(target.id);
  if (governs !== target.id && governs !== (await kernel.governing(dest.id))) throw new AtomError("permission.denied", "atom.share");
}

/** MC8, AG3: removing `target` (found readable). What lies below is asked after the permissions (`assertNoProtectedDescendants`). */
export async function refuseRemove(kernel: KernelReader, target: Atom): Promise<void> {
  if ((await isInBlockedSubtree(kernel, target)) || (await isBlockedTargetOnly(kernel, target)) || (await isForbiddenMcpType(kernel, target.type))) {
    throw new AtomError("permission.denied", "atom.delete");
  }
}

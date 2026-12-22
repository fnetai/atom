// What the registry keeps from the requests about atoms (G9, G22): what is at or below
// `registry` is what was published, a scope keeps its grant list, and the user who made a
// scope keeps its grant in that list.

import { AtomError, type Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { isAdministrator } from "../store/users";
import { isBuiltinScope } from "./names";
import { belowAnEntry, inRegistry, REGISTRY, SCOPE } from "./places";

const GRANT_TO_USER = "atom.rbac.user";

/** G22: a request about atoms makes, changes, moves and removes nothing at or below `registry`. */
export async function keptInRegistry(kernel: KernelReader, atom: Atom | null): Promise<void> {
  if (await inRegistry(kernel, atom)) throw new AtomError("atom.kept", "the registry: what is there is what was published");
}

/** FL14, G22, W17: HTTP registry and flow writes under `@avioos` (and any look-alike) are refused with `409 atom.kept`. */
export function refuseBuiltinScope(scope: string): void {
  if (isBuiltinScope(scope)) throw new AtomError("atom.kept", "the @avioos scope is reserved for Atom's built-in apps");
}

/**
 * G9: a version has no grant list of its own, and neither has a mark beside it: who may get
 * an entry may get its versions, so that what an entry holds is known from the entry alone.
 * `governed` is the atom a new grant list is named for.
 */
export async function keptList(kernel: KernelReader, governed: Atom): Promise<void> {
  if (await belowAnEntry(kernel, governed)) throw new AtomError("grant.fixed", "a version of the registry has no grant list of its own");
}

/**
 * G9: the grant list of a scope stays while the scope does, and the grant in it of the user
 * who made the scope is changed or removed only by a member of the administrators. `list` is
 * the grant list the atom is, or is in, when it is one.
 */
export async function keptGrant(kernel: KernelReader, asker: Asker, atom: Atom, list: Atom | null, removing: boolean): Promise<void> {
  if (list === null) return;
  const scope = await kernel.get(list.name);
  const registry = await kernel.byUrn(REGISTRY);
  if (scope === null || registry === null || scope.type !== SCOPE || scope.parent_id !== registry.id) return;
  if (atom.id === list.id) {
    if (removing) throw new AtomError("grant.fixed", "the grant list of a scope");
    return;
  }
  if (atom.type === GRANT_TO_USER && atom.name === scope.created_by && !(await isAdministrator(kernel, asker))) throw new AtomError("grant.fixed", "the grant of the user who made the scope");
}

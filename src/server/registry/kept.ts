// What the registry keeps from the requests about atoms (G9, G22): what is at or below
// `registry` is what was published, a scope keeps its grant list, and the user who made a
// scope keeps its grant in that list.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { isAdministrator } from "../store/users";
import { belowAnEntry, inRegistry, REGISTRY, SCOPE } from "./places";

const GRANT_TO_USER = "atom.rbac.user";

/** G22: a request about atoms makes, changes, moves and removes nothing at or below `registry`. */
export function keptInRegistry(kernel: Kernel, atom: Atom | null): void {
  if (inRegistry(kernel, atom)) throw new AtomError("atom.kept", "the registry: what is there is what was published");
}

/**
 * G9: a version has no grant list of its own, and neither has a mark beside it: who may get
 * an entry may get its versions, so that what an entry holds is known from the entry alone.
 * `governed` is the atom a new grant list is named for.
 */
export function keptList(kernel: Kernel, governed: Atom): void {
  if (belowAnEntry(kernel, governed)) throw new AtomError("grant.fixed", "a version of the registry has no grant list of its own");
}

/**
 * G9: the grant list of a scope stays while the scope does, and the grant in it of the user
 * who made the scope is changed or removed only by a member of the administrators. `list` is
 * the grant list the atom is, or is in, when it is one.
 */
export function keptGrant(kernel: Kernel, asker: Asker, atom: Atom, list: Atom | null, removing: boolean): void {
  if (list === null) return;
  const scope = kernel.get(list.name);
  const registry = kernel.byUrn(REGISTRY);
  if (scope === null || registry === null || scope.type !== SCOPE || scope.parent_id !== registry.id) return;
  if (atom.id === list.id) {
    if (removing) throw new AtomError("grant.fixed", "the grant list of a scope");
    return;
  }
  if (atom.type === GRANT_TO_USER && atom.name === scope.created_by && !isAdministrator(kernel, asker.user)) throw new AtomError("grant.fixed", "the grant of the user who made the scope");
}

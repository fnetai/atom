// G4, G8, G9: a scope is made by who may create in `registry`, and whoever makes it owns it.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { administratorsIn, changing, mayDo, need } from "../changes";
import { answer, type Handler } from "../serve";
import { changedBy, intoOf, signedIn, type Registry } from "./asked";
import { alikeUrn, readScope } from "./names";
import { placeOf, SCOPE } from "./places";
import { shownScope } from "./shown";

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";

/** G1: a scope that is another's look-alike is taken, said last (G7). */
export function alikeTaken(kernel: Kernel, scope: string): boolean {
  return kernel.byUrn(alikeUrn(scope)) !== null;
}

/**
 * G9: the scope, found by its look-alikes through its urn (W18), with a grant list in which
 * the user who asks and the administrators (W21) are owners, in the transaction that makes it.
 */
export function newScope(kernel: Kernel, asker: Asker, registry: Atom, name: string): Atom {
  const scope = kernel.create({ parent_id: registry.id, doc: { name, type: SCOPE }, urn: alikeUrn(name) }, asker.user);
  const list = kernel.create({ parent_id: kernel.byUrn("rbac")!.id, doc: { name: scope.id, type: GRANT_LIST } }, asker.user);
  kernel.create({ parent_id: list.id, doc: { name: asker.user, type: GRANT_TO_USER, role_id: kernel.byUrn("role/owner")!.id } }, asker.user);
  administratorsIn(kernel, list, asker);
  return scope;
}

/** `PUT /api/v1/registry/@scope`: `201 { scope }`, or `200` when it is there and may be got. */
export function makeScope(at: Registry): Handler {
  return (req, params) => {
    const asker = changedBy(at, req);
    const name = readScope(params.scope!);
    return changing(at.kernel, asker, () => {
      const { kernel } = at;
      const place = placeOf(kernel, name);
      const { scope, taken } = intoOf(kernel, asker, place);
      if (scope !== null) return answer({ scope: shownScope(kernel, asker, scope) });
      // One that is there and may not be got is asked as one that is not there (G7).
      need(kernel, asker, place.registry);
      signedIn(asker);
      mayDo(kernel, asker, "atom.create", place.registry);
      if (taken || alikeTaken(kernel, name)) throw new AtomError("atom.name_taken");
      return answer({ scope: shownScope(kernel, asker, newScope(kernel, asker, place.registry, name)) }, 201);
    });
  };
}

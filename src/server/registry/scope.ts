// G4, G8, G9: a scope is made by who may create in `registry`, and whoever makes it owns it.

import { AtomError, type Atom } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, type Asker } from "../asker";
import { administratorsIn, changing, mayDo, need } from "../changes";
import { answer, type Handler } from "../serve";
import { changedBy, intoOf, signedIn, type Registry } from "./asked";
import { refuseBuiltinScope } from "./kept";
import { alikeUrn, isBuiltinScope, readScope } from "./names";
import { placeOf, SCOPE } from "./places";
import { shownScope } from "./shown";

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";

/** G1: a scope that is another's look-alike is taken, said last (G7). */
export async function alikeTaken(kernel: KernelReader, scope: string): Promise<boolean> {
  return (await kernel.byUrn(alikeUrn(scope))) !== null;
}

/**
 * G9: the scope, found by its look-alikes through its urn (W18), with a grant list in which
 * the user who asks and the administrators (W21) are owners, in the transaction that makes it.
 */
export async function newScope(kernel: KernelWriter, asker: Asker, registry: Atom, name: string): Promise<Atom> {
  const scope = await kernel.create({ parent_id: registry.id, doc: { name, type: SCOPE }, urn: alikeUrn(name) }, askedBy(asker));
  const rbac = (await kernel.byUrn("rbac"))!;
  const list = await kernel.create({ parent_id: rbac.id, doc: { name: scope.id, type: GRANT_LIST } }, askedBy(asker));
  const owner = (await kernel.byUrn("role/owner"))!;
  await kernel.create({ parent_id: list.id, doc: { name: asker.user, type: GRANT_TO_USER, role_id: owner.id } }, askedBy(asker));
  await administratorsIn(kernel, list, asker);
  return scope;
}

/** `PUT /api/v1/registry/@scope`: `201 { scope }`, or `200` when it is there and may be got. */
export function makeScope(at: Registry): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    const name = readScope(params.scope!);
    if (name !== undefined && isBuiltinScope(name)) {
      signedIn(asker);
      refuseBuiltinScope(name);
    }
    return await changing(at.kernel, asker, async tx => {
      const place = await placeOf(tx, name);
      const { scope, taken } = await intoOf(tx, asker, place);
      if (scope !== null) return answer({ scope: await shownScope(tx, asker, scope) });
      // One that is there and may not be got is asked as one that is not there (G7).
      await need(tx, asker, place.registry);
      signedIn(asker);
      await mayDo(tx, asker, "atom.create", place.registry);
      if (taken || (await alikeTaken(tx, name))) throw new AtomError("atom.name_taken");
      return answer({ scope: await shownScope(tx, asker, await newScope(tx, asker, place.registry, name)) }, 201);
    });
  };
}

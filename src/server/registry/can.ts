// G11: `GET /api/v1/registry/@scope/name/can` says whether the one who asks could publish a
// new version of that name now, and whether it could let a version of it run (F2). It asks no
// permission and tells what trying would.

import type { KernelReader } from "../../kernel/kernel";
import { may, within, type Asker } from "../asker";
import { isAdministrator } from "../store/users";
import { readable } from "../atoms";
import { answer, type Handler } from "../serve";
import { intoOf, namedBy, type Registry } from "./asked";
import { isBuiltinScope } from "./names";
import { heldBy, isKind, placeOf, VERSIONS_AT_MOST } from "./places";
import { alikeTaken } from "./scope";

async function couldPublish(kernel: KernelReader, asker: Asker, scope: string, name: string): Promise<boolean> {
  if (isBuiltinScope(scope)) return false;
  const place = await placeOf(kernel, scope, name);
  const at = await intoOf(kernel, asker, place);
  // G8: the guest publishes nothing, whatever it is granted.
  if (asker.how === "guest") return false;
  if ((await readable(kernel, asker, at.into)) === null || !(await may(kernel, asker, "atom.create", at.into.id))) return false;
  // What is there, as a publish would find it last (G7): a name that is taken, a look-alike of a new scope, a kind that is none any more, an entry that is full.
  if (at.taken || (place.scope === null && (await alikeTaken(kernel, scope)))) return false;
  if (at.entry === null) return true;
  return (await isKind(kernel, at.entry.type)) && (await heldBy(kernel, at.entry.id)).versions.length < VERSIONS_AT_MOST;
}

/**
 * F2: whether a version of that name, there now or published later, could be let run by the one who asks: a member of the
 * administrators, and with a token one that names `flow.run` and `atom.get` and reaches where the version lies or would (the entry, or the
 * scope or the registry it would be made in). What it may get decides where that is, as a publish finds it (G7).
 */
async function couldLetRun(kernel: KernelReader, asker: Asker, scope: string, name: string): Promise<boolean> {
  if (isBuiltinScope(scope)) return false;
  if (asker.how === "guest" || !(await isAdministrator(kernel, asker))) return false;
  if (asker.scope === undefined) return true;
  // A token that may not get the version is answered as not there when it lets it run: it has to name `atom.get` too.
  const into = (await intoOf(kernel, asker, await placeOf(kernel, scope, name))).into;
  return (await within(kernel, asker.scope, "flow.run", into)) && (await within(kernel, asker.scope, "atom.get", into));
}

export function canPublish(at: Registry): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    const { scope, name } = namedBy(params);
    return await at.kernel.reading(async tx =>
      answer({ publish: await couldPublish(tx, asker, scope, name), runs: await couldLetRun(tx, asker, scope, name) }),
    );
  };
}

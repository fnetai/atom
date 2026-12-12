// G11: `GET /api/v1/registry/@scope/name/can` says whether the one who asks could publish a
// new version of that name now. It asks no permission and tells what trying to publish would.

import type { Kernel } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable } from "../atoms";
import { answer, type Handler } from "../serve";
import { intoOf, namedBy, type Registry } from "./asked";
import { heldBy, isKind, placeOf, VERSIONS_AT_MOST } from "./places";
import { alikeTaken } from "./scope";

function couldPublish(kernel: Kernel, asker: Asker, scope: string, name: string): boolean {
  const place = placeOf(kernel, scope, name);
  const at = intoOf(kernel, asker, place);
  // G8: the guest publishes nothing, whatever it is granted.
  if (asker.how === "guest") return false;
  if (readable(kernel, asker, at.into) === null || !may(kernel, asker, "atom.create", at.into.id)) return false;
  // What is there, as a publish would find it last (G7): a name that is taken, a look-alike of a new scope, a kind that is none any more, an entry that is full.
  if (at.taken || (place.scope === null && alikeTaken(kernel, scope))) return false;
  if (at.entry === null) return true;
  return isKind(kernel, at.entry.type) && heldBy(kernel, at.entry.id).versions.length < VERSIONS_AT_MOST;
}

export function canPublish(at: Registry): Handler {
  return (req, params) => {
    const asker = at.askerOf(req);
    const { scope, name } = namedBy(params);
    return at.kernel.reading(() => answer({ publish: couldPublish(at.kernel, asker, scope, name) }));
  };
}

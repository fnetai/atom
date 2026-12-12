// G11: `GET /api/v1/registry/@scope/name/can` says whether the one who asks could publish a
// new version of that name now. It asks no permission and tells what trying to publish would.

import type { Kernel } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable } from "../atoms";
import { answer, type Handler } from "../serve";
import { namedBy, type Registry } from "./asked";
import { heldBy, isKind, placeOf, VERSIONS_AT_MOST } from "./places";
import { alikeTaken } from "./scope";

function couldPublish(kernel: Kernel, asker: Asker, scope: string, name: string): boolean {
  const place = placeOf(kernel, scope, name);
  // G8: the guest publishes nothing, whatever it is granted.
  if (asker.how === "guest") return false;
  const into = readable(kernel, asker, place.entry ?? place.scope ?? place.registry);
  if (into === null || !may(kernel, asker, "atom.create", into.id)) return false;
  // What is there, as a publish would find it (G7): a look-alike of a new scope, a kind that is none any more, an entry that is full.
  if (place.scope === null) return !alikeTaken(kernel, scope);
  if (place.entry === null) return true;
  return isKind(kernel, place.entry.type) && heldBy(kernel, place.entry.id, VERSIONS_AT_MOST) < VERSIONS_AT_MOST;
}

export function canPublish(at: Registry): Handler {
  return (req, params) => {
    const asker = at.askerOf(req);
    const { scope, name } = namedBy(params);
    return at.kernel.reading(() => answer({ publish: couldPublish(at.kernel, asker, scope, name) }));
  };
}

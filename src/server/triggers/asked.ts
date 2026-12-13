// TR10: what a trigger's last firing came to can be asked: a request of the API, for who may
// get the trigger. It fires nothing.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { REGISTRY } from "../registry/places";
import { answer, type Handler } from "../serve";
import { firingsOf, isTrigger, TRIGGERS_AT_MOST, triggersOf } from "./places";
import { firingOf, recordOf } from "./record";
import { nextAfter, saidOf } from "./said";

const iso = (ms: number): string => new Date(ms).toISOString();

/** `GET /api/v1/triggers/<id>/firing`: `{ trigger: { id }, off, next, last }`. `longest` is how long a firing may take at most, in milliseconds. */
export function firing(kernel: Kernel, askerOf: AskerOf, now: () => number, longest: number): Handler {
  return (req, params) => {
    const asker = askerOf(req);
    return kernel.reading(() => {
      // W3: an id that names no trigger, and a trigger that may not be got, are not there alike.
      const root = triggersOf(kernel);
      const trigger = readable(kernel, asker, kernel.get(params.id!));
      if (root === null || trigger === null || trigger.parent_id !== root.id || !isTrigger(kernel, trigger.type)) throw new AtomError("atom.not_found");
      const says = saidOf(trigger.doc);
      // TR11: past the first 1,000 in the order of their names, a trigger fires nothing.
      const first = kernel.namesOfChildren(root.id, TRIGGERS_AT_MOST);
      const read = first.length < TRIGGERS_AT_MOST || first.includes(trigger.name);
      const next = says === null || says.off || !read ? null : iso(nextAfter(says, now()));
      const firings = firingsOf(kernel);
      const last = firings === null ? null : firingOf(recordOf(kernel, firings.id, trigger.id));
      // What tells of the entry's versions is said to who may get the entry (G11), as `served` says it (F13).
      const registry = kernel.byUrn(REGISTRY);
      const scope = registry === null || says === null ? null : kernel.child(registry.id, says.scope);
      const entry = scope === null || says === null ? null : kernel.child(scope.id, says.name);
      const gets = entry !== null && may(kernel, asker, "atom.get", entry.id);
      return answer({
        trigger: { id: trigger.id },
        off: says?.off ?? false,
        next,
        last:
          last === null
            ? null
            : {
                due: iso(last.due),
                began: iso(last.began),
                took: last.took,
                // TR10: a run that began longer ago than one may take is on its way no more: the Atom that began it stopped, or could not write what it came to.
                came: last.came === "running" && now() - last.began > longest ? "lost" : last.came,
                ...(last.came === "refused" && gets && last.status !== undefined ? { status: last.status } : {}),
                ...(last.came === "refused" && gets && last.name !== undefined ? { name: last.name } : {}),
                ...(last.came === "nothing" ? { why: gets || last.why === "trigger" ? last.why : "entry" } : {}),
              },
      });
    });
  };
}

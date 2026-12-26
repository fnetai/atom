// TR10, TR23: what a trigger's last firing came to can be asked: a request of the API, for
// who may get the trigger. It fires nothing.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { REGISTRY } from "../registry/places";
import { answer, type Handler } from "../serve";
import { firingsOf, isTrigger, TRIGGERS_AT_MOST, triggersOf } from "./places";
import { firingOf, recordOf, takingOf, type Firing, type Took } from "./record";
import { nextAfter, saidOf } from "./said";

const iso = (ms: number): string => new Date(ms).toISOString();

/** TR10, TR23, AC4: shared redaction and formatting of a trigger's last firing summary. */
export function formatLastFiring(
  last: Firing | Took | null,
  opts: { now: number; longest: number; getsEntry: boolean; hasPlace: boolean },
): JsonObject | null {
  if (last === null) return null;
  return {
    ...("due" in last ? { due: iso(last.due) } : { ...(opts.hasPlace ? { count: last.taken.count } : {}), missed: last.missed }),
    began: iso(last.began),
    took: last.took,
    // TR10: a run that began longer ago than one may take is on its way no more: the Atom that began it stopped, or could not write what it came to.
    came: last.came === "running" && opts.now - last.began > opts.longest ? "lost" : last.came,
    ...(last.came === "refused" && opts.getsEntry && last.status !== undefined ? { status: last.status } : {}),
    ...(last.came === "refused" && opts.getsEntry && last.name !== undefined ? { name: last.name } : {}),
    ...(last.came === "nothing" ? { why: opts.getsEntry || last.why === "trigger" || last.why === "place" ? last.why : "entry" } : {}),
    // RN4: of a firing whose leg waits, the run that is kept: what it came to is asked of the run (RN15).
    ...(last.came === "waiting" && last.run !== undefined ? { run: last.run } : {}),
  };
}

/** `GET /api/v1/triggers/<id>/firing`: `{ trigger: { id }, off, next, last }`. `longest` is how long a firing may take at most, in milliseconds. */
export function firing(kernel: Kernel, askerOf: AskerOf, now: () => number, longest: number): Handler {
  return async (req, params) => {
    const asker = await askerOf(req);
    return await kernel.reading(async tx => {
      // W3: an id that names no trigger, and a trigger that may not be got, are not there alike.
      const root = await triggersOf(tx);
      const trigger = await readable(tx, asker, await tx.get(params.id!));
      if (root === null || trigger === null || trigger.parent_id !== root.id || !(await isTrigger(tx, trigger.type))) throw new AtomError("atom.not_found");
      const says = saidOf(trigger.doc);
      // TR11: past the first 1,000 by the bytes of their names, a trigger fires nothing.
      const first = await tx.namesOfChildren(root.id, TRIGGERS_AT_MOST);
      const read = first.length < TRIGGERS_AT_MOST || first.includes(trigger.name);
      // TR23: a trigger by a change has no time.
      const next = says === null || says.on !== undefined || says.off || !read ? null : iso(nextAfter(says, now()));
      const firings = await firingsOf(tx);
      const record = firings === null ? null : await recordOf(tx, firings.id, trigger.id);
      const byChange = says?.on !== undefined;
      // TR23: of a trigger by a change, what its record says it took; none until it fired as it is written now.
      const taking = byChange ? takingOf(record) : null;
      const last: Firing | Took | null = byChange ? (taking !== null && taking.of === trigger.revision ? taking.firing : null) : firingOf(record);
      // What tells of the entry's versions is said to who may get the entry (G11), as `served` says it (F13).
      const registry = await tx.byUrn(REGISTRY);
      const scope = registry === null || says === null ? null : await tx.child(registry.id, says.scope);
      const entry = scope === null || says === null ? null : await tx.child(scope.id, says.name);
      const gets = entry !== null && (await may(tx, asker, "atom.get", entry.id));
      // TR23: how many changes a firing was given is said to who may get the place.
      const place = says?.on === undefined ? null : await readable(tx, asker, await tx.get(says.on.under));
      return answer({
        trigger: { id: trigger.id },
        off: says?.off ?? false,
        next,
        last: formatLastFiring(last, { now: now(), longest, getsEntry: gets, hasPlace: place !== null }),
      });
    });
  };
}

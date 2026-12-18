// RN15: what a run is at can be asked by who may open what began it. `GET /api/v1/runs/<id>`:
// its state, its leg, when it began and ends, what it waits for where it waits, and what it
// came to where it is over. Nothing of the params, of what it keeps, of a message, or of a
// key is answered: those are the flow's.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may } from "../asker";
import type { AskerOf } from "../atoms";
import { answer, type Handler } from "../serve";
import { runOf } from "./places";
import { isOver, owes, runIn } from "./said";
import { opens } from "./who";

const iso = (ms: number): string => new Date(ms).toISOString();

/** `GET /api/v1/runs/<id>`: `{ run: { id }, state, leg, began, ends }`, with `waits`, or `value`, `status` and `name`, `why`. */
export function asked(kernel: Kernel, askerOf: AskerOf, now: () => number): Handler {
  return async (req, params) => {
    const asker = await askerOf(req);
    return await kernel.reading(async tx => {
      const found = await runOf(tx, params.id!);
      const run = found === null ? null : runIn(found.run);
      // A run that is not there, and one whose address or trigger the one who asks may not open, are not there alike.
      if (run === null || !(await opens(tx, asker, run))) throw new AtomError("atom.not_found");
      const at = now();
      // AC2, RN15: `ends <= now` takes precedence over `until <= now` before `look()` sweeps it, keeping `leg` and omitting `waits` and `over`.
      const expiredNow = !isOver(run.state) && run.ends <= at;
      // A time that has come has ended the wait, though no look saw it yet: a leg is owed, the one after the leg that waited.
      const came = !expiredNow && run.state === "waiting" && owes(run, at);
      // TR10: what tells of the entry's versions is said to who may get the entry.
      const gets = await may(tx, asker, "atom.get", run.entry);
      return answer({
        run: { id: run.id },
        state: expiredNow ? "expired" : came ? "owed" : run.state,
        leg: came ? run.leg + 1 : run.leg,
        began: iso(run.began),
        ends: iso(run.ends),
        ...(!expiredNow && run.state === "waiting" && !came ? { waits: { ...(run.for === undefined ? {} : { for: run.for }), ...(run.until === undefined ? {} : { until: iso(run.until) }) } } : {}),
        ...(run.value === undefined ? {} : { value: run.value }),
        ...(run.status === undefined ? {} : { status: run.status }),
        ...(run.said === undefined ? {} : { name: run.said }),
        ...(run.why === undefined ? {} : { why: run.why === "legs" || gets ? run.why : "entry" }),
      });
    });
  };
}

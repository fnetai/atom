// RN6, RN7: a message ends a wait that names it. `POST /api/v1/runs/<id>/message` with
// `{ name, key, data? }`: asked of who may open what began the run and says a key of the
// run's. The run is read and written in one transaction, and what is read there decides.

import { refuseHeld } from "../agents/holds";
import { AtomError, type Id, type Json, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { writingAs } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, type Guard } from "../changes";
import { answer, type Handler } from "../serve";
import { isTooLarge, type Runs } from "./open";
import { digestOf, ID, runOf } from "./places";
import { DATA_BYTES, docOf, runIn, waits, type Run } from "./said";
import { opens } from "./who";

/** RN2: a name of a message. */
const NAME = /^[a-z0-9._-]{1,64}$/;
/** The longest body: the data, and room for the name and the key around it. */
const BODY_BYTES = DATA_BYTES + 1024;

export interface Messaging {
  kernel: Kernel;
  askerOf: AskerOf;
  /** W11: what a change asked with a session carries against forgery. */
  guard: Guard;
  runs: Runs;
  now(): number;
}

/** RN6: the body: a name, a key, and data of at most 64 KiB written; anything else is none. A key that is not 22 such characters is none too, before the run is looked at. */
function saidIn(body: JsonObject): { name: string; key: string; data?: Json } {
  const wrong = new AtomError("input.invalid", "a message: { name, key, data? }: a name of 1 to 64 of a-z 0-9 . _ -, the key of the wait, and data of at most 64 KiB as JSON writes it");
  if (!Object.keys(body).every(key => key === "name" || key === "key" || key === "data")) throw wrong;
  const { name, key, data } = body;
  if (typeof name !== "string" || !NAME.test(name) || typeof key !== "string" || !ID.test(key)) throw wrong;
  if (data !== undefined && Buffer.byteLength(JSON.stringify(data)) > DATA_BYTES) throw wrong;
  return { name, key, ...(data === undefined ? {} : { data }) };
}

/** `POST /api/v1/runs/<id>/message`: `202` with `{ run: { id }, leg }`, the leg that is owed. */
export function message(at: Messaging): Handler {
  const { kernel } = at;
  return async (req, params) => {
    // RN7: who asks; then the body; then the run, that the one who asks may open what began it, and the key; and only then whether it waits.
    const asker = await at.askerOf(req);
    at.guard(req, asker);
    const said = saidIn(await bodyOf(req, BODY_BYTES, "request.too_large"));
    const digest = digestOf(said.key);
    const taken = await writingAs(kernel, asker, async tx => {
      const found = await runOf(tx, params.id!);
      const run = found === null ? null : runIn(found.run);
      // A run that is not there, one whose address or trigger the one who asks may not open, and a key that is none of the run's, are not there alike.
      if (found === null || run === null || !(await opens(tx, asker, run)) || (digest !== run.key && digest !== run.waited)) throw new AtomError("atom.not_found");
      // AG7, AG8: an agent's message to a run that its hold rules hold is refused until held calls are built (Part 1a).
      if (asker.agent !== undefined) await refuseHeld(tx, asker, { action: "run", entry: await entryNameOf(tx, run.entry) });
      // RN6: the clock is read here, when the store is held: a time that has come has ended the wait, though no look saw it yet.
      const now = at.now();
      if (!waits(run, now) || run.for === undefined || !run.for.includes(said.name)) throw new AtomError("run.not_waiting");
      const { for: _for, until: _until, ask: _ask, asked_at: _askedAt, ...rest } = run;
      const next: Run = { ...rest, state: "owed", leg: run.leg + 1, again: 0, owed: now, message: { name: said.name, ...(said.data === undefined ? {} : { data: said.data }), by: asker.user, at: now } };
      try {
        return { atom: await tx.update(found.run.id, { doc: docOf(next), expecting: found.run.revision }), leg: next.leg };
      } catch (error) {
        // RN6: data nested deeper than a run can hold is no data of a message.
        if (isTooLarge(error)) throw new AtomError("input.invalid", "a message: data nested deeper than a run can hold");
        throw error;
      }
    });
    at.runs.wrote(taken.atom);
    return answer({ run: { id: params.id! }, leg: taken.leg }, 202);
  };
}

/** AG7: the entry of the registry a run is of, as a hold rule names it (`@scope/name`); `""` where it is not there. */
async function entryNameOf(kernel: KernelReader, entry: Id): Promise<string> {
  const place = await kernel.place(entry);
  const scope = place?.parent_id ? await kernel.place(place.parent_id) : null;
  return place === null || scope === null ? "" : `${scope.name}/${place.name}`;
}

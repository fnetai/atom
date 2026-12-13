// TR9: a trigger has one record: what its last firing came to. One atom for each trigger
// that fired, named by the trigger's id, in the folder `firings`, which is Atom's own.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Outcome } from "../flows/pool";
import { FIRING } from "./places";

/** What a firing came to. */
export type Came = "running" | "returned" | "refused" | "failed" | "timeout" | "unloadable" | "busy" | "nothing";
/** TR7: why a firing ran nothing. */
export type Why = "writer" | "version" | "flow" | "trigger";

export interface Firing {
  /** The time that was claimed, when the firing began, and how long it took: none while its run is on its way. */
  due: number;
  began: number;
  took: number | null;
  came: Came;
  /** F9: of a `refused`, the status and the name the flow's failure said. */
  status?: number;
  name?: string;
  /** TR7: of a `nothing`, why. */
  why?: Why;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The doc of a record: `name` is the trigger's id, so the name a failure said is kept as `said`. */
export function docOf(trigger: Id, firing: Firing): JsonObject {
  return {
    name: trigger,
    type: FIRING,
    due: iso(firing.due),
    began: iso(firing.began),
    took: firing.took,
    came: firing.came,
    ...(firing.status === undefined ? {} : { status: firing.status }),
    ...(firing.name === undefined ? {} : { said: firing.name }),
    ...(firing.why === undefined ? {} : { why: firing.why }),
  };
}

/** What a record says, where it says it as Atom writes one. */
export function firingOf(record: Atom | null): Firing | null {
  if (record === null) return null;
  const { due, began, took, came, status, said, why } = record.doc;
  const dueAt = typeof due === "string" ? Date.parse(due) : NaN;
  const beganAt = typeof began === "string" ? Date.parse(began) : NaN;
  if (Number.isNaN(dueAt) || Number.isNaN(beganAt) || typeof came !== "string") return null;
  return {
    due: dueAt,
    began: beganAt,
    took: typeof took === "number" ? took : null,
    came: came as Came,
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof said === "string" ? { name: said } : {}),
    ...(typeof why === "string" ? { why: why as Why } : {}),
  };
}

/** The record of a trigger, by the trigger's id. */
export function recordOf(kernel: Kernel, firings: Id, trigger: Id): Atom | null {
  return kernel.child(firings, trigger);
}

/** TR9: what a run came to, as a firing says it. */
export function cameOf(outcome: Outcome): Pick<Firing, "came" | "status" | "name"> {
  switch (outcome.kind) {
    // F9's `200` and `204`: what it returned is thrown away.
    case "value":
    case "nothing":
      return { came: "returned" };
    case "refused":
      return { came: "refused", status: outcome.status, ...(outcome.name === undefined ? {} : { name: outcome.name }) };
    case "failed":
      return { came: "failed" };
    case "timeout":
      return { came: "timeout" };
    // F9, F11: the file does not load, its process is not started again yet, or it has no flow of that name.
    case "unknown":
    case "unloadable":
      return { came: "unloadable" };
    // F6, F11, GW12: no place for it, or its file could not be unpacked then.
    case "busy":
    case "files.busy":
    case "files.no_space":
      return { came: "busy" };
    // TR7: asked again, nothing may run: the firing says why.
    case "gone":
      return { came: "nothing" };
  }
}

// TR9, TR23: a trigger has one record: what its last firing came to, and, of a trigger by a
// change, up to which change its changes were taken. One atom for each trigger, named by
// the trigger's id, in the folder `firings`, which is Atom's own.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Outcome } from "../flows/pool";
import { FIRING } from "./places";

/** What a firing came to. */
export type Came = "running" | "returned" | "waiting" | "refused" | "failed" | "timeout" | "unloadable" | "busy" | "nothing";
/** TR7, TR16: why a firing ran nothing. */
export type Why = "writer" | "version" | "flow" | "trigger" | "place";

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
  /** RN4: of a `waiting`, the id of the run that is kept. */
  run?: string;
}

/** AC4, TR9: maximum recent firings returned per trigger (1 current + up to 9 prior in `record.doc.history`). */
export const RECENT_FIRINGS_AT_MOST = 10;

const iso = (ms: number): string => new Date(ms).toISOString();

function firingEntryDoc(firing: Firing): JsonObject {
  return {
    due: iso(firing.due),
    began: iso(firing.began),
    took: firing.took,
    came: firing.came,
    ...(firing.status === undefined ? {} : { status: firing.status }),
    ...(firing.name === undefined ? {} : { said: firing.name }),
    ...(firing.why === undefined ? {} : { why: firing.why }),
    ...(firing.run === undefined ? {} : { run: firing.run }),
  };
}

function parseFiringObject(raw: unknown): Firing | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { due, began, took, came, status, said, why, run } = raw as Record<string, unknown>;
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
    ...(typeof run === "string" ? { run } : {}),
  };
}

/** The doc of a record: `name` is the trigger's id, so the name a failure said is kept as `said`. */
export function docOf(trigger: Id, firing: Firing, history: readonly Firing[] = []): JsonObject {
  const prior = history.slice(0, RECENT_FIRINGS_AT_MOST - 1);
  return {
    name: trigger,
    type: FIRING,
    ...firingEntryDoc(firing),
    ...(prior.length > 0 ? { history: prior.map(firingEntryDoc) } : {}),
  };
}

/** What a record says, where it says it as Atom writes one. */
export function firingOf(record: Atom | null): Firing | null {
  if (record === null) return null;
  return parseFiringObject(record.doc);
}

/** Prior firings stored alongside the current firing on a time trigger's record (newest first, up to 9). */
export function historyOf(record: Atom | null): Firing[] {
  if (record === null || !Array.isArray(record.doc.history)) return [];
  const out: Firing[] = [];
  for (const raw of record.doc.history) {
    const parsed = parseFiringObject(raw);
    if (parsed !== null) {
      out.push(parsed);
      if (out.length >= RECENT_FIRINGS_AT_MOST - 1) break;
    }
  }
  return out;
}

/** TR23: what a firing by a change took, and came to. */
export interface Took extends Omit<Firing, "due"> {
  /** The number of the first change that was given, that of the last, and how many. */
  taken: { from: number; to: number; count: number };
  /** TR21: what the run was told. */
  missed: boolean;
}

/** TR20, TR23: what the record of a trigger by a change says. */
export interface Taking {
  /** The revision of the trigger this is of (TR18: a new writing begins anew). */
  of: number;
  /** The number up to which the trigger's changes are taken, or were read without a match. */
  after: number;
  /** Its last firing; none where nothing fired yet for the trigger as it is written. */
  firing: Took | null;
  /** Prior firings for this trigger revision (newest first, up to 9). */
  history?: Took[];
}

function tookEntryDoc(firing: Took): JsonObject {
  return {
    taken: firing.taken,
    missed: firing.missed,
    began: iso(firing.began),
    took: firing.took,
    came: firing.came,
    ...(firing.status === undefined ? {} : { status: firing.status }),
    ...(firing.name === undefined ? {} : { said: firing.name }),
    ...(firing.why === undefined ? {} : { why: firing.why }),
    ...(firing.run === undefined ? {} : { run: firing.run }),
  };
}

/** The doc of the record of a trigger by a change. */
export function takingDoc(trigger: Id, taking: Taking): JsonObject {
  const { firing } = taking;
  const prior = (taking.history ?? []).slice(0, RECENT_FIRINGS_AT_MOST - 1);
  return {
    name: trigger,
    type: FIRING,
    of: taking.of,
    after: taking.after,
    ...(firing === null ? {} : tookEntryDoc(firing)),
    ...(prior.length > 0 ? { history: prior.map(tookEntryDoc) } : {}),
  };
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseTookObject(raw: unknown): Took | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { taken, missed, began, took, came, status, said, why, run } = raw as Record<string, unknown>;
  const beganAt = typeof began === "string" ? Date.parse(began) : NaN;
  const counted = typeof taken === "object" && taken !== null && !Array.isArray(taken) ? (taken as Record<string, unknown>) : null;
  if (Number.isNaN(beganAt) || typeof came !== "string" || counted === null || !isNumber(counted.from) || !isNumber(counted.to) || !isNumber(counted.count)) {
    return null;
  }
  return {
    taken: { from: counted.from, to: counted.to, count: counted.count },
    missed: missed === true,
    began: beganAt,
    took: typeof took === "number" ? took : null,
    came: came as Came,
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof said === "string" ? { name: said } : {}),
    ...(typeof why === "string" ? { why: why as Why } : {}),
    ...(typeof run === "string" ? { run } : {}),
  };
}

/** What the record of a trigger by a change says, where it says it as Atom writes one. */
export function takingOf(record: Atom | null): Taking | null {
  if (record === null) return null;
  const { of, after, history } = record.doc;
  if (!isNumber(of) || !isNumber(after)) return null;
  const parsedHistory: Took[] = [];
  if (Array.isArray(history)) {
    for (const raw of history) {
      const parsed = parseTookObject(raw);
      if (parsed !== null) {
        parsedHistory.push(parsed);
        if (parsedHistory.length >= RECENT_FIRINGS_AT_MOST - 1) break;
      }
    }
  }
  const firing = parseTookObject(record.doc);
  return {
    of,
    after,
    firing,
    ...(parsedHistory.length > 0 ? { history: parsedHistory } : {}),
  };
}

/** The record of a trigger, by the trigger's id. */
export function recordOf(kernel: KernelReader, firings: Id, trigger: Id): Promise<Atom | null> {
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
    // RN4: the leg waits: the firing says so once its run is kept (`fire.ts`, `follow.ts`); a wait that could not be kept has failed (RN5).
    case "wait":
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

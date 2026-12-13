// TR2, TR3: what a trigger says: what runs, as an address says it, and when: every so many
// seconds, counted from the epoch. Read here from the doc alone; whether the entry is there
// and who may get it is asked where a trigger is written and where it fires.

import type { JsonObject } from "../../../contract/model";
import { readOf, type Wrong } from "../gateway/serves";
import type { Range } from "../registry/ranges";
import { isFlowName } from "../registry/runs";

/** TR3: a trigger is due every so many seconds: from a minute to a week. */
export const EVERY_AT_LEAST = 60;
export const EVERY_AT_MOST = 604_800;
/** TR2: the longest params, as JSON writes them, in bytes. */
export const PARAMS_BYTES = 64 * 1024;

/** What a trigger says, as Atom reads it. */
export interface Said {
  /** The entry, as the registry names its scope and its name (G1). */
  scope: string;
  name: string;
  /** A version (G3), or a range (G14), found again at each firing (F4). */
  version: string;
  range: Range | null;
  /** The flow to run: `main` when it is not said. */
  flow: string;
  /** What the flow is run with, each time. */
  params: JsonObject;
  /** The seconds between two of its times, and those after the epoch at which they begin. */
  every: number;
  at: number;
  off: boolean;
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const wrong = (field: string): Wrong => ({ wrong: field });

/** TR2, TR3: `runs: { of, version?, flow?, params? }` and nothing else in it; `every`, `at`, `off`. */
export function readSaid(doc: JsonObject): Said | Wrong {
  const runs = doc.runs;
  if (!isObject(runs) || Object.keys(runs).some(key => !["of", "version", "flow", "params"].includes(key))) return wrong("runs");
  const of = readOf(runs, "runs");
  if ("wrong" in of) return of;
  const flow = runs.flow === undefined ? "main" : runs.flow;
  if (!isFlowName(flow)) return wrong("runs.flow");
  const params = runs.params === undefined ? {} : runs.params;
  if (!isObject(params) || Buffer.byteLength(JSON.stringify(params)) > PARAMS_BYTES) return wrong("runs.params");
  const every = doc.every;
  if (!Number.isSafeInteger(every) || (every as number) < EVERY_AT_LEAST || (every as number) > EVERY_AT_MOST) return wrong("every");
  const at = doc.at === undefined ? 0 : doc.at;
  if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) >= (every as number)) return wrong("at");
  const off = doc.off === undefined ? false : doc.off;
  if (typeof off !== "boolean") return wrong("off");
  return { ...of, flow, params, every: every as number, at: at as number, off };
}

/** TR11: what Atom cannot read fires nothing, as if none were said. */
export function saidOf(doc: JsonObject): Said | null {
  const read = readSaid(doc);
  return "wrong" in read ? null : read;
}

/** TR3, TR6: the latest of a trigger's times that is not after `now`, in milliseconds after the epoch. */
export function dueBy(said: Pick<Said, "every" | "at">, now: number): number {
  const every = said.every * 1000;
  const at = said.at * 1000;
  return Math.floor((now - at) / every) * every + at;
}

/** TR10: the next of its times after `now`. */
export function nextAfter(said: Pick<Said, "every" | "at">, now: number): number {
  return dueBy(said, now) + said.every * 1000;
}

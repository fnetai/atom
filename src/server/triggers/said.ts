// TR2, TR3, TR15: what a trigger says: what runs, as an address says it, and when: every so
// many seconds, counted from the epoch (a trigger by a time), or when atoms of a place
// change (a trigger by a change). Read here from the doc alone; whether the entry and the
// place are there and who may get them is asked where a trigger is written and where it fires.

import { NAME_LIMIT, type Change, type Id, type JsonObject } from "../../../contract/model";
import { readOf, type Wrong } from "../gateway/serves";
import type { Range } from "../registry/ranges";
import { isFlowName } from "../registry/runs";

/** TR3: a trigger is due every so many seconds: from a minute to a week. */
export const EVERY_AT_LEAST = 60;
export const EVERY_AT_MOST = 604_800;
/** TR2: the longest params, as JSON writes them, in bytes. */
export const PARAMS_BYTES = 64 * 1024;

/** TR15: what happens to an atom, as a change says it. */
export const KINDS = ["created", "updated", "moved", "removed"] as const satisfies readonly Change["kind"][];
/** TR15: as many types as a trigger by a change names at most. */
export const TYPES_AT_MOST = 16;

/** TR15: the place of a trigger by a change, and what of it fires. */
export interface On {
  /** The place: the id of an atom. */
  under: Id;
  /** What happened: all four where it is not said. */
  kinds: readonly Change["kind"][];
  /** The types, or any where it is not said. */
  types: readonly string[] | null;
}

/** What every trigger says, as Atom reads it. */
interface Runs {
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
  off: boolean;
}

/** TR3: a trigger by a time. */
export interface ByTime extends Runs {
  /** The seconds between two of its times, and those after the epoch at which they begin. */
  every: number;
  at: number;
  on?: undefined;
}

/** TR15: a trigger by a change. */
export interface ByChange extends Runs {
  on: On;
  every?: undefined;
  at?: undefined;
}

/** TR15: a trigger says a time or a place. */
export type Said = ByTime | ByChange;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const wrong = (field: string): Wrong => ({ wrong: field });

/** Well-formed text of 1 to 255 bytes, as an id and the name of a type are. */
const isName = (value: unknown): value is string => typeof value === "string" && value !== "" && value.isWellFormed() && Buffer.byteLength(value) <= NAME_LIMIT;
/** A list of `least` to `most` things, each once. */
const isList = (value: unknown, least: number, most: number, each: (one: unknown) => boolean): value is unknown[] =>
  Array.isArray(value) && value.length >= least && value.length <= most && value.every(each) && new Set(value).size === value.length;

/** TR15: `on: { under, kinds?, types? }` and nothing else in it. */
function readOn(on: unknown): On | Wrong {
  if (!isObject(on) || Object.keys(on).some(key => !["under", "kinds", "types"].includes(key))) return wrong("on");
  if (!isName(on.under)) return wrong("on.under");
  if (on.kinds !== undefined && !isList(on.kinds, 1, KINDS.length, kind => (KINDS as readonly unknown[]).includes(kind))) return wrong("on.kinds");
  if (on.types !== undefined && !isList(on.types, 1, TYPES_AT_MOST, isName)) return wrong("on.types");
  return { under: on.under, kinds: (on.kinds as Change["kind"][] | undefined) ?? KINDS, types: (on.types as string[] | undefined) ?? null };
}

/** TR2, TR3, TR15: `runs: { of, version?, flow?, params? }` and nothing else in it; `every` and `at`, or `on`; `off`. */
export function readSaid(doc: JsonObject): Said | Wrong {
  const runs = doc.runs;
  if (!isObject(runs) || Object.keys(runs).some(key => !["of", "version", "flow", "params"].includes(key))) return wrong("runs");
  const of = readOf(runs, "runs");
  if ("wrong" in of) return of;
  const flow = runs.flow === undefined ? "main" : runs.flow;
  if (!isFlowName(flow)) return wrong("runs.flow");
  const params = runs.params === undefined ? {} : runs.params;
  if (!isObject(params) || Buffer.byteLength(JSON.stringify(params)) > PARAMS_BYTES) return wrong("runs.params");
  // TR15: a time or a place: a doc that has both is refused by `on`, one that has neither by `every`.
  const byChange = "on" in doc;
  if (byChange && "every" in doc) return wrong("on");
  if (byChange) {
    if ("at" in doc) return wrong("at");
    const on = readOn(doc.on);
    if ("wrong" in on) return on;
    const off = doc.off === undefined ? false : doc.off;
    if (typeof off !== "boolean") return wrong("off");
    return { ...of, flow, params, on, off };
  }
  const every = doc.every;
  if (!Number.isSafeInteger(every) || (every as number) < EVERY_AT_LEAST || (every as number) > EVERY_AT_MOST) return wrong("every");
  const at = doc.at === undefined ? 0 : doc.at;
  if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) >= (every as number)) return wrong("at");
  const off = doc.off === undefined ? false : doc.off;
  if (typeof off !== "boolean") return wrong("off");
  return { ...of, flow, params, every: every as number, at: at as number, off };
}

/** TR17: whether a change matches a trigger by a change. `secret` is the ids of the secret folders (W14): no change of what lies, or lay, in one matches. */
export function matches(on: On, change: Change, secret: readonly Id[]): boolean {
  const lies = (path: readonly Id[] | undefined, id: Id): boolean => path !== undefined && path.includes(id);
  if (secret.some(folder => lies(change.path, folder) || lies(change.from?.path, folder))) return false;
  if (!lies(change.path, on.under) && !lies(change.from?.path, on.under)) return false;
  if (!on.kinds.includes(change.kind)) return false;
  return on.types === null || on.types.includes(change.type) || (change.was !== undefined && on.types.includes(change.was.type));
}

/** TR11: what Atom cannot read fires nothing, as if none were said. */
export function saidOf(doc: JsonObject): Said | null {
  const read = readSaid(doc);
  return "wrong" in read ? null : read;
}

/** TR3, TR6: the latest of a trigger's times that is not after `now`, in milliseconds after the epoch. */
export function dueBy(said: Pick<ByTime, "every" | "at">, now: number): number {
  const every = said.every * 1000;
  const at = said.at * 1000;
  return Math.floor((now - at) / every) * every + at;
}

/** TR10: the next of its times after `now`. */
export function nextAfter(said: Pick<ByTime, "every" | "at">, now: number): number {
  return dueBy(said, now) + said.every * 1000;
}

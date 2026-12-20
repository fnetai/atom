// RN3, RN11 to RN13: what a run's atom says: what began it and what is run, where it waits,
// what it keeps, the leg that is on its way, and what it came to.

import type { Atom, Change, Id, Json, JsonObject } from "../../../contract/model";
import type { Ask } from "./ask-schema";
import { RUN } from "./places";

/** RN12, RN15, AC3: what a run is over as. */
export const OVER = ["returned", "refused", "failed", "timeout", "unloadable", "nothing", "lost", "expired", "cancelled"] as const;
export type Over = (typeof OVER)[number];
/** AC1: terminal problem states (excludes `returned` and `cancelled`). */
export const PROBLEMS = ["refused", "failed", "timeout", "unloadable", "nothing", "lost", "expired"] as const;
export type Problem = (typeof PROBLEMS)[number];
/** What the store says a run is at. */
export type State = "waiting" | "owed" | "running" | Over;
/** RN10, RN13: why a run that is over says so. */
export type Why = "writer" | "version" | "flow" | "legs";

/** RN13: as many legs as a run has at most. */
export const LEGS_AT_MOST = 10_000;
/** RN11: as many times as a leg is begun again at most. */
export const AGAIN_AT_MOST = 3;
/** RN12: the longest value that is kept, as JSON writes it, in bytes. */
export const VALUE_BYTES = 256 * 1024;
/** RN6: the longest `data` of a message, as JSON writes it, in bytes. */
export const DATA_BYTES = 64 * 1024;
/** RN17: the longest `request` or `trigger` of a first leg that is kept, as JSON writes it, in bytes. */
export const BEGAN_BYTES = 256 * 1024;
/** RN14: a run that is over is kept for so long, and for so long at the least where its room is needed. */
export const KEPT_OVER_MS = 7 * 24 * 60 * 60_000;
export const KEPT_AT_LEAST_MS = 60_000;

export interface Request {
  method: string;
  path: string[];
  query: Record<string, string>;
}
export type Trigger = { id: Id; name: string; due: string } | { id: Id; name: string; changes: Change[]; missed: boolean };

export interface Run {
  id: string;
  /** What began it: the address or the trigger, and which of the two it is. */
  source: Id;
  how: "address" | "trigger";
  /** RN10: the user who answered for what began it. */
  by: Id;
  /** AG8: where an agent began this run via an owner-allowed held call, that agent's id (its messages to this run are not held again). */
  allowed_agent?: Id;
  /** RN10: what is run: the entry, the version by its number, the archive and its file, the flow; and whose the archive is counted as (GW12). */
  entry: Id;
  version: string;
  digest: string;
  file: string;
  flow: string;
  scope: string;
  params: JsonObject;
  request?: Request;
  trigger?: Trigger;
  began: number;
  ends: number;
  /** The leg it is at: the one that waited, is owed, or is on its way; the last, where it is over. */
  leg: number;
  state: State;
  /** RN2: what it waits for. */
  for?: string[];
  until?: number;
  kept?: Json;
  /** AS1, AS4: the ask of the current wait, when it began waiting, and the `of` target retained after wait end for AS7. */
  ask?: Ask;
  asked_at?: number;
  asked?: string[];
  /** RN6, AS9: the message that ended its wait, with who sent it, when, and whether it came from `POST /answer`. */
  message?: { name: string; data?: Json; by: Id; at: number; asked?: true };
  /** RN7: the digests of the key of the leg it began last, and of the key of its last wait. */
  key?: string;
  waited?: string;
  /** RN9, RN11: of the leg that is on its way or owed, when it began and how many times it was lost. */
  on?: number;
  again: number;
  /** RN12: when a leg of it could not be run after its claim. */
  tried?: number;
  /** RN6, RN8: since when its leg is owed. */
  owed?: number;
  /** What it came to, and when. */
  over?: number;
  value?: Json;
  status?: number;
  said?: string;
  why?: Why;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const time = (text: unknown): number | undefined => (typeof text === "string" && !Number.isNaN(Date.parse(text)) ? Date.parse(text) : undefined);
const given = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, said]) => said !== undefined)) as T;

/** The doc of a run: `name` is the run's id. */
export function docOf(run: Run): JsonObject {
  const { id, began, ends, until, asked_at, message, on, tried, owed, over, ...rest } = run;
  return given({
    name: id,
    type: RUN,
    ...rest,
    began: iso(began),
    ends: iso(ends),
    until: until === undefined ? undefined : iso(until),
    asked_at: asked_at === undefined ? undefined : iso(asked_at),
    message: message === undefined ? undefined : given({ ...message, at: iso(message.at) }),
    on: on === undefined ? undefined : iso(on),
    tried: tried === undefined ? undefined : iso(tried),
    owed: owed === undefined ? undefined : iso(owed),
    over: over === undefined ? undefined : iso(over),
  }) as unknown as JsonObject;
}

/** What a run's atom says, as Atom writes one. */
export function runIn(atom: Atom): Run {
  const doc = atom.doc as Record<string, unknown>;
  const message = doc.message as { name: string; data?: Json; by: Id; at: string; asked?: true } | undefined;
  const { name, type, ...rest } = doc;
  return given({
    ...(rest as unknown as Run),
    id: name as string,
    began: time(doc.began)!,
    ends: time(doc.ends)!,
    until: time(doc.until),
    asked_at: time(doc.asked_at),
    message: message === undefined ? undefined : given({ ...message, at: time(message.at)! }),
    on: time(doc.on),
    tried: time(doc.tried),
    owed: time(doc.owed),
    over: time(doc.over),
  });
}

export const isOver = (state: State): state is Over => (OVER as readonly string[]).includes(state);
export const isProblem = (state: State): state is Problem => (PROBLEMS as readonly string[]).includes(state);

/** RN6, RN8: whether the run waits still at this time: the store says so, and its time, where it has one, has not come. */
export const waits = (run: Pick<Run, "state" | "until">, now: number): boolean => run.state === "waiting" && (run.until === undefined || now < run.until);

/** RN8, RN15: whether a leg of it is owed at this time: a message was taken, its time has come, or it could not be run after its claim. */
export const owes = (run: Pick<Run, "state" | "until">, now: number): boolean => run.state === "owed" || (run.state === "waiting" && run.until !== undefined && run.until <= now);

/** RN12, AS4: the run as it is over: what it waited for, asked, kept and was sent goes (`asked` target stays like `waited`); what it came to stays. */
export function ended(run: Run, state: Over, at: number, more: Pick<Run, "value" | "status" | "said" | "why"> = {}): Run {
  const { for: _for, until: _until, ask: _ask, asked_at: _askedAt, kept: _kept, message: _message, on: _on, tried: _tried, owed: _owed, ...rest } = run;
  return { ...rest, state, over: at, ...more };
}

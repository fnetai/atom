// F5, F6, F10 to F12: the processes of flows Atom keeps. A file that may run has one process,
// started when it is first asked for and shared by the addresses that run flows of it. A
// process is ended whole, and when it is not needed; it has so many runs on their way, and
// is not started without end; and of a process Atom takes only what its caller writes.

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Change, type Id, type JsonObject } from "../../../contract/model";
import type { Unpacked } from "../gateway/unpacked";
import { ASK_BYTES, parseAsk } from "../runs/ask-schema";
import type { AskConfig } from "../runs/roles";
import { startProcess, type Process } from "./process";

/** F11: the runs a process has on their way at once. */
export const RUNS_AT_ONCE = 16;
/** TR24: of those, as many as firings by a change take at most: what users write does not take every place from the addresses. */
export const BY_CHANGE_AT_ONCE = 8;
/** F6: how long a process has to say that it loaded the file. */
export const READY_MS = 10_000;
/** F6: a process that no run was asked of for so long is ended. */
export const IDLE_MS = 5 * 60_000;
/** F10: how long after it was told to stop a run has to have ended. */
export const STOP_MS = 1000;
/** F11: so many ends of its own within so long, and a process is not started again for as long. */
export const ENDS = 3;
export const ENDS_MS = 60_000;
/** F5: what a crash left in `running` for so long goes when Atom starts. */
export const LEFT_MS = 60 * 60_000;
/** F6: how often Atom looks at its processes. */
export const LOOK_MS = 10_000;
/** F9: the longest value, as JSON writes it, in bytes. */
export const LONGEST = 1024 * 1024;
/** F9: the statuses a flow's failure may say for itself, and the names it may have. */
export const REFUSED = [400, 403, 404, 409, 410, 422] as const;
const NAME = /^[a-z0-9._-]{1,64}$/;
/** RN2: a time as `toISOString` writes one; the longest `keep` and the longest `tell`, as JSON writes them, in bytes; and as many names as a wait says at most. */
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const KEEP_BYTES = 256 * 1024;
export const TELL_BYTES = 64 * 1024;
export const NAMES_AT_MOST = 8;

/** RN2, AS1: what a leg that waits said: the names that end the wait, the time that does, and what is kept, told and asked, each as JSON wrote it. */
export interface Waits {
  for?: string[];
  until?: string;
  keep?: string;
  tell?: string;
  ask?: string;
}

/** What a run came to. */
export type Outcome =
  | { kind: "value"; text: string }
  /** RN2: the leg returned what `wait` gave it. */
  | ({ kind: "wait" } & Waits)
  | { kind: "nothing" }
  | { kind: "refused"; status: number; name?: string }
  | { kind: "failed" }
  /** The file has no flow of the name asked. */
  | { kind: "unknown" }
  /** The file did not load, or its process is not started again yet. */
  | { kind: "unloadable" }
  | { kind: "busy" }
  | { kind: "timeout" }
  /** GW12: the archive cannot be unpacked now. */
  | { kind: "files.busy"; retry: string }
  | { kind: "files.no_space" }
  /** F4: the version may run no more. */
  | { kind: "gone" };

/** What is to run: the archive and its file (F4), whose it is counted as (GW12), and the version that said so. */
export interface Asked {
  digest: string;
  file: string;
  scope: string;
  entry: Id;
  version: string;
  /** F4, F6: whether the request would still be answered by this run, asked again of the store as it was asked at first. */
  still(): boolean;
}

/** RN1, AS9: the run a leg is of, as the leg is given it. */
export interface Leg {
  id: string;
  key: string;
  leg: number;
  again: number;
  kept?: unknown;
  message?: { name: string; data?: unknown; by?: Id; asked?: true };
}

/** F7, TR8, TR22, RN1, AS3: one run: the flow, its params, what asked for it (what a request said, or the trigger and its time, or the trigger and the changes it was fired for), the run this leg is of, when that run ends, and the version's ask role names & direct flag. */
export interface Call {
  flow: string;
  params: JsonObject;
  request?: { method: string; path: string[]; query: Record<string, string> };
  trigger?: { id: Id; name: string; due: string } | { id: Id; name: string; changes: Change[]; missed: boolean };
  run: Leg;
  /** RN2, RN13: no `until` is after this, in milliseconds. */
  ends: number;
  /** AS3: mapped role names (never user/group IDs) and `direct` boolean for `context.wait({ ask })`. */
  ask?: AskConfig;
}

/** RN9, AC3: a place in the process of a file, taken before anything is written: the run is asked of it, given back, or cooperatively aborted. */
export interface Taken {
  run(call: Call): Promise<Outcome>;
  back(): void;
  /** AC3: cooperatively signals `{ stop }` (or short-circuits while loading) without killing the shared process. */
  abort(): void;
}

/** AC6: process lifecycle transitions (never per-request run ticks). */
export type PoolLifecycleEvent = "started" | "ready" | "exited" | "held" | "cooldown_ended";

/** AC5: read-only snapshot of one live flow process in this Atom's pool. */
export interface PoolProcessSnapshot {
  state: "loading" | "ready";
  sources: Array<{ entry: Id; version: string }>;
  file: string;
  running: number;
  waiting: number;
  byChange: number;
  started: number;
  asked: number;
  idleEnds?: number;
}

/** AC5: read-only snapshot of one active cooldown in this Atom's pool. */
export interface PoolHeldSnapshot {
  sources: Array<{ entry: Id; version: string }>;
  file: string;
  until: number;
}

/** AC5: read-only snapshot of this Atom's flow process pool. */
export interface PoolSnapshot {
  limits: {
    processes: number;
    runsPerProcess: number;
    changeRunsPerProcess: number;
    idleSeconds: number;
    runSeconds: number;
  };
  processes: PoolProcessSnapshot[];
  held: PoolHeldSnapshot[];
}

export interface Keeping {
  /** F6: how many processes are kept. */
  most: number;
  /** F6: how long a process has to say that it loaded the file, in milliseconds. */
  readyMs: number;
  /** F10: how long a run may take, in seconds. */
  seconds: number;
  /** F5: the folder of the archives, in which `running` lies; none for a store in memory. */
  folder: string | null;
  unpacked: Unpacked;
  /** F6: whether a version that may run still says this archive and this file. */
  still(entry: Id, version: string, digest: string, file: string): boolean;
  now(): number;
}

export interface Flows {
  /** F7: runs a flow once, in the process of its file, started when there is none. */
  run(asked: Asked, call: Call): Promise<Outcome>;
  /** RN9: takes a place in the process of the file, started when there is none; or says why there is none (`gone`, `unloadable`, `busy`). */
  take(asked: Asked, byChange?: boolean): Taken | Outcome;
  /** F11: whether the process of this file is not started again yet. */
  held(asked: Pick<Asked, "digest" | "file">): boolean;
  /** F6: a look at the processes: those not asked for long, and those no version says any more, are ended. */
  look(): void;
  /** How many processes there are. */
  size(): number;
  /** AC5: strictly read-only snapshot of this Atom's pool (never updates `asked`, never starts processes). */
  snapshot(): PoolSnapshot;
  /** AC6: subscribes to process lifecycle transitions (never per-request run ticks); returns unsubscribe. */
  onLifecycle(listener: (event: PoolLifecycleEvent) => void): () => void;
  /** F6: Atom stops: every process is ended. */
  stop(): Promise<void>;
}

interface HeldRecord {
  until: number;
  file: string;
  sources: Map<string, { entry: Id; version: string }>;
}

interface Kept {
  key: string;
  digest: string;
  file: string;
  process: Process | null;
  /** Whether it loaded the file, or what came of unpacking it. */
  loaded: Promise<"ready" | Outcome>;
  /** Whether it said that it loaded. */
  said: boolean;
  /** The requests that wait for it to load. */
  waiting: number;
  /** The runs on their way: how each is answered, or nothing when its time passed (F10). */
  runs: Map<number, ((outcome: Outcome) => void) | null>;
  /** AC5: when the process began loading. */
  started: number;
  /** When a run was last asked of it. */
  asked: number;
  /** The versions whose `runs` it was started and asked for. */
  sources: Map<string, { entry: Id; version: string }>;
  /** Atom ended it itself (F6, F10): not counted (F11). */
  byAtom: boolean;
  ended: boolean;
  /** AC6: ensures `"exited"` is emitted at most once per process. */
  notifiedExit: boolean;
  /** The number of the run sent last: its own, so that a file learns nothing of the runs of others. */
  ids: number;
  /** TR24: the firings by a change that have a place in it, those that wait for it to load among them. */
  byChange: number;
}

const keyOf = (asked: Pick<Asked, "digest" | "file">): string => `${asked.digest} ${asked.file}`;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** F12: a message as Atom's caller writes one of a run: its id and what it came to; anything else is none. */
export function answerOf(message: unknown): { id: number; outcome: Outcome } | null {
  if (!isObject(message) || !Number.isSafeInteger(message.id)) return null;
  const id = message.id as number;
  const keys = Object.keys(message).sort().join(" ");
  if (message.kind === "nothing" || message.kind === "failed" || message.kind === "unknown") return keys === "id kind" ? { id, outcome: { kind: message.kind } } : null;
 if (message.kind === "wait") return waitOf(id, message);
  if (message.kind === "value") return keys === "id kind text" && typeof message.text === "string" && Buffer.byteLength(message.text) <= LONGEST ? { id, outcome: { kind: "value", text: message.text } } : null;
  if (message.kind !== "refused" || !(REFUSED as readonly unknown[]).includes(message.status)) return null;
  const status = message.status as number;
  if (keys === "id kind status") return { id, outcome: { kind: "refused", status } };
  return keys === "id kind name status" && typeof message.name === "string" && NAME.test(message.name) ? { id, outcome: { kind: "refused", status, name: message.name } } : null;
}

/** JSON as the caller wrote it, of at most so many bytes: what a text is where it is that. */
const isKept = (text: unknown, most: number): text is string => {
  if (typeof text !== "string" || Buffer.byteLength(text) > most) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** F12, RN2, AS1, AS2: a wait as the caller writes one, held to RN2/AS1/AS2's rules again as it comes: anything else is no message of the caller's. */
function waitOf(id: number, message: Record<string, unknown>): { id: number; outcome: Outcome } | null {
  const said = Object.keys(message).filter(key => key !== "id" && key !== "kind");
  if (!said.every(key => key === "for" || key === "until" || key === "keep" || key === "tell" || key === "ask")) return null;
  const waits: Waits = {};
  if (message.for !== undefined) {
    const names = message.for;
    if (!Array.isArray(names) || names.length < 1 || names.length > NAMES_AT_MOST || !names.every(name => typeof name === "string" && NAME.test(name)) || new Set(names).size !== names.length) return null;
    waits.for = names as string[];
  }
  if (message.until !== undefined) {
    const at = typeof message.until === "string" && TIME.test(message.until) ? Date.parse(message.until) : NaN;
    if (Number.isNaN(at) || new Date(at).toISOString() !== message.until) return null;
    waits.until = message.until as string;
  }
  if (waits.for === undefined && waits.until === undefined) return null;
  if (message.ask !== undefined) {
    if (waits.for === undefined || typeof message.ask !== "string" || Buffer.byteLength(message.ask) > ASK_BYTES) return null;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(message.ask);
    } catch {
      return null;
    }
    if (parseAsk(parsedJson, waits.for) === null) return null;
    waits.ask = message.ask;
  }
  for (const key of ["keep", "tell"] as const) {
    if (message[key] === undefined) continue;
    const text = message[key];
    if (!isKept(text, key === "keep" ? KEEP_BYTES : TELL_BYTES)) return null;
    waits[key] = text;
  }
  return { id, outcome: { kind: "wait", ...waits } };
}

/** F5: `running` is a folder of its own: what stands in its place and is none, a link among them, is not followed, and Atom does not start. */
function folderAt(running: string): boolean {
  let is;
  try {
    is = lstatSync(running);
  } catch {
    return false;
  }
  if (!is.isDirectory()) throw new AtomError("settings.invalid", `files: ${running} is not a folder`);
  return true;
}

/** F5: what a crash left in `running` for more than an hour goes; a folder a process lives in is touched at every look. */
function swept(running: string, now: number): void {
  if (!folderAt(running)) return;
  for (const name of readdirSync(running)) {
    try {
      // As it stands there itself: a link is not followed to see how old what it names is.
      if (now - lstatSync(join(running, name)).mtimeMs > LEFT_MS) rmSync(join(running, name), { recursive: true, force: true });
    } catch {
      // Another Atom on the same store took it away meanwhile.
    }
  }
}

export function openFlows(at: Keeping): Flows {
  const kept = new Map<string, Kept>();
  /** F11, AC5: until when a file's process is not started again (with its file/sources for Activity), and when its processes ended by themselves. */
  const heldUntil = new Map<string, HeldRecord>();
  const ends = new Map<string, number[]>();
  const lifecycleListeners = new Set<(event: PoolLifecycleEvent) => void>();
  let root: string | null = null;
  let made: string | null = null;
  if (at.folder !== null) swept(join(at.folder, "running"), at.now());

  function emitLifecycle(event: PoolLifecycleEvent): void {
    for (const listener of [...lifecycleListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures never disturb flow pool state.
      }
    }
  }

  /** AC5, AC6: prunes expired cooldowns and crash history; returns true if any cooldown expired. */
  function pruneHeld(now: number): boolean {
    let prunedCooldown = false;
    for (const [k, record] of heldUntil) {
      if (record.until <= now) {
        heldUntil.delete(k);
        prunedCooldown = true;
      }
    }
    for (const [k, times] of ends) {
      const recent = times.filter(when => now - when < ENDS_MS);
      if (recent.length === 0) ends.delete(k);
      else if (recent.length !== times.length) ends.set(k, recent);
    }
    return prunedCooldown;
  }

  /** F5: `running`, in the folder of the archives; for a store in memory, a folder of the system's own for such things. */
  function rootOf(): string {
    if (root !== null) return root;
    if (at.folder === null) root = made = realpathSync(mkdtempSync(join(tmpdir(), "atom-running-")));
    else {
      if (!folderAt(join(at.folder, "running"))) mkdirSync(join(at.folder, "running"), { mode: 0o700 });
      // As it is named when all that links to it is followed: a process says where it is so. Only the account opens it, whoever made it.
      root = realpathSync(join(at.folder, "running"));
      chmodSync(root, 0o700);
    }
    return root;
  }

  const forget = (one: Kept): void => {
    if (kept.get(one.key) === one) kept.delete(one.key);
  };

  function notifyExit(one: Kept): void {
    if (one.notifiedExit) return;
    one.notifiedExit = true;
    emitLifecycle("exited");
  }

  /** F6: ended by Atom itself: its group, and its place given up at once. */
  function end(one: Kept): void {
    one.byAtom = true;
    one.ended = true;
    forget(one);
    one.process?.end();
    notifyExit(one);
  }

  /** F11: it ended: the runs on their way in it failed, and an end of its own is counted. */
  function exited(one: Kept): void {
    one.ended = true;
    forget(one);
    for (const answer of one.runs.values()) answer?.({ kind: "failed" });
    one.runs.clear();
    notifyExit(one);
    // A process Atom ended itself is not counted; one that never loaded is held by what found that (F6).
    if (one.byAtom || !one.said) return;
    const now = at.now();
    const recent = [...(ends.get(one.key) ?? []), now].filter(when => now - when < ENDS_MS);
    ends.set(one.key, recent);
    if (recent.length >= ENDS) {
      heldUntil.set(one.key, { until: now + ENDS_MS, file: one.file, sources: new Map(one.sources) });
      emitLifecycle("held");
    }
  }

  /** F12: what is no message of the caller's ends the process, counted as one that ended by itself. */
  function heard(one: Kept, message: unknown): void {
    const answer = answerOf(message);
    if (answer === null) {
      one.ended = true;
      forget(one);
      one.process?.end();
      return;
    }
    // An answer to no run that is on its way is thrown away; one to a run whose time passed has nobody to tell.
    const settle = one.runs.get(answer.id);
    one.runs.delete(answer.id);
    settle?.(answer.outcome);
  }

  /** F5, F6: the file out of its archive (GW12), a process started with it, and its word that it loaded, within ten seconds. */
  async function load(one: Kept, asked: Asked): Promise<"ready" | Outcome> {
    let code: Uint8Array;
    try {
      const opened = await at.unpacked.of(asked.digest, asked.scope);
      const place = opened.files.get(asked.file);
      // F3 saw the file when it was let run: an archive that has it no more is no file to load.
      if (place === undefined) throw new AtomError("address.unknown");
      const part = opened.part(place);
      code = part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer());
    } catch (error) {
      forget(one);
      one.ended = true;
      notifyExit(one);
      if (error instanceof AtomError && error.code === "files.busy") return { kind: "files.busy", retry: error.about ?? "1" };
      if (error instanceof AtomError && error.code === "files.no_space") return { kind: "files.no_space" };
      // An archive that went meanwhile is `address.unknown` as it is thrown: the address gives nothing.
      throw error;
    }
    // Ended while its file was read (Atom stops, its version runs no more): nothing is started.
    if (one.ended) return { kind: "failed" };
    let say: (loaded: boolean) => void = () => {};
    const loaded = new Promise<boolean>(resolve => (say = resolve));
    try {
      one.process = startProcess(join(rootOf(), crypto.randomUUID()), code, {
        message(message) {
          // What it says after it was ended is heard no more: its word that it loaded neither.
          if (one.ended) return;
          if (one.said) heard(one, message);
          else if (isObject(message) && message.ready === true && Object.keys(message).length === 1) {
            one.said = true;
            say(true);
            emitLifecycle("ready");
          } else heard(one, null);
        },
        exit() {
          say(false);
          exited(one);
        },
      });
    } catch (error) {
      // F14: a process that cannot be started at all is a failure of Atom's own.
      forget(one);
      one.ended = true;
      notifyExit(one);
      throw error;
    }
    const late = setTimeout(() => say(false), at.readyMs);
    const ready = await loaded;
    clearTimeout(late);
    if (ready) return "ready";
    // F6, F11: it did not say in time that it loaded, or ended first: not started again for a minute.
    heldUntil.set(one.key, { until: at.now() + ENDS_MS, file: one.file, sources: new Map(one.sources) });
    emitLifecycle("held");
    end(one);
    return { kind: "unloadable" };
  }

  function begin(asked: Asked): Kept {
    const now = at.now();
    const one: Kept = { key: keyOf(asked), digest: asked.digest, file: asked.file, process: null, loaded: Promise.resolve("ready"), said: false, waiting: 0, runs: new Map(), started: now, asked: now, sources: new Map(), byAtom: false, ended: false, notifiedExit: false, ids: 0, byChange: 0 };
    kept.set(one.key, one);
    emitLifecycle("started");
    one.loaded = load(one, asked);
    // Who waits for it hears what came of it; nobody waiting is no failure left unheard.
    one.loaded.catch(() => {});
    return one;
  }

  /** F10, AC3: the run is sent, and has its time; optionally registers its IPC id for cooperative cancel abort. */
  function sent(one: Kept, call: Call, onId?: (id: number) => void): Promise<Outcome> {
    const id = ++one.ids;
    onId?.(id);
    return new Promise<Outcome>(resolve => {
      const late = setTimeout(() => {
        if (!one.runs.has(id)) return;
        // Its time is over: the request is answered, whatever the run returns after, and the run is told to stop.
        one.runs.set(id, null);
        resolve({ kind: "timeout" });
        one.process!.send({ stop: id });
        // A second later a run that has not ended ends with its process, and with every run on its way in it.
        setTimeout(() => {
          if (one.runs.has(id)) end(one);
        }, STOP_MS);
      }, at.seconds * 1000);
      one.runs.set(id, outcome => {
        clearTimeout(late);
        resolve(outcome);
      });
      one.process!.send({ id, flow: call.flow, params: call.params, ...(call.trigger === undefined ? { request: call.request } : { trigger: call.trigger }), run: call.run, ends: call.ends, ...(call.ask === undefined ? {} : { ask: call.ask }) });
    });
  }

  /** F6, F11, RN9: a place in the process of the file, one started for it where there is none: counted from here on, as a request that waits for its file to load is. */
  function take(asked: Asked, byChange: boolean): Taken | Outcome {
    const key = keyOf(asked);
    // F4, F6: asked again here, as the request's body was read since the address and its version were found: what may run no more starts nothing.
    if (!asked.still()) return { kind: "gone" };
    if ((heldUntil.get(key)?.until ?? 0) > at.now()) return { kind: "unloadable" };
    let one = kept.get(key);
    if (one === undefined) {
      if (kept.size >= at.most) {
        // F6: one more takes the place of the one asked longest ago that has no run on its way.
        const idle = [...kept.values()].filter(other => other.runs.size === 0 && other.waiting === 0).sort((a, b) => a.asked - b.asked)[0];
        if (idle === undefined) return { kind: "busy" };
        end(idle);
      }
      one = begin(asked);
    }
    // F11: sixteen at once, those that wait for it to load among them.
    if (one.runs.size + one.waiting >= RUNS_AT_ONCE) return { kind: "busy" };
    // TR24: and of those, eight firings by a change at most.
    if (byChange && one.byChange >= BY_CHANGE_AT_ONCE) return { kind: "busy" };
    const process = one;
    if (byChange) process.byChange++;
    process.asked = at.now();
    process.sources.set(`${asked.entry} ${asked.version}`, { entry: asked.entry, version: asked.version });
    process.waiting++;
    /** Whether the place was given back, or its run asked. */
    let used = false;
    let aborted = false;
    let ipcId: number | null = null;
    let wakeAbort: (() => void) | null = null;
    return {
      back() {
        if (used) return;
        used = true;
        process.waiting--;
        if (byChange) process.byChange--;
      },
      abort() {
        if (aborted) return;
        aborted = true;
        if (!used) {
          used = true;
          process.waiting--;
          if (byChange) process.byChange--;
          return;
        }
        if (wakeAbort !== null) {
          const wake = wakeAbort;
          wakeAbort = null;
          wake();
          return;
        }
        // AC3: cooperative `{ stop }` to abort `context.signal` — never kills the shared flow process (`end(process)`).
        if (ipcId !== null && !process.ended && process.process !== null && process.runs.has(ipcId)) {
          process.process.send({ stop: ipcId });
        }
      },
      async run(call) {
        if (used || aborted) return { kind: "failed" };
        used = true;
        try {
          let loaded: "ready" | Outcome;
          try {
            const abortRace = new Promise<"aborted">(resolve => {
              wakeAbort = () => resolve("aborted");
            });
            const raced = await Promise.race([process.loaded, abortRace]);
            wakeAbort = null;
            if (raced === "aborted" || aborted) return { kind: "failed" };
            loaded = raced;
          } finally {
            wakeAbort = null;
            process.waiting--;
          }
          if (loaded !== "ready") return loaded;
          // And again once it loaded, which may have taken ten seconds: no run is sent for what may run no more.
          if (!asked.still()) return { kind: "gone" };
          // It ended between its loading and this run (it was ended, or ended by itself).
          if (process.ended || aborted) return { kind: "failed" };
          return await sent(process, call, id => {
            ipcId = id;
          });
        } finally {
          if (byChange) process.byChange--;
        }
      },
    };
  }

  return {
    async run(asked, call) {
      const taken = take(asked, call.trigger !== undefined && "changes" in call.trigger);
      return "kind" in taken ? taken : taken.run(call);
    },
    take: (asked, byChange = false) => take(asked, byChange),
    held: asked => (heldUntil.get(keyOf(asked))?.until ?? 0) > at.now(),
    look() {
      const now = at.now();
      if (pruneHeld(now)) emitLifecycle("cooldown_ended");
      for (const one of [...kept.values()]) {
        if (one.process === null) continue;
        if (one.runs.size === 0 && one.waiting === 0 && now - one.asked >= IDLE_MS) {
          end(one);
          continue;
        }
        // F6: no version that may run says its archive and its file any more.
        for (const [name, source] of one.sources) if (!at.still(source.entry, source.version, one.digest, one.file)) one.sources.delete(name);
        if (one.sources.size === 0) {
          end(one);
          continue;
        }
        // F5: a folder a process lives in is no leftover of a crash.
        try {
          utimesSync(one.process.folder, new Date(now), new Date(now));
        } catch {
          // It went with its process meanwhile.
        }
      }
    },
    size: () => kept.size,
    snapshot() {
      const now = at.now();
      if (pruneHeld(now)) emitLifecycle("cooldown_ended");
      const processes: PoolProcessSnapshot[] = [];
      for (const one of kept.values()) {
        if (one.ended) continue;
        const state = one.said ? "ready" : "loading";
        const running = one.runs.size;
        const waiting = one.waiting;
        processes.push({
          state,
          sources: [...one.sources.values()],
          file: one.file,
          running,
          waiting,
          byChange: one.byChange,
          started: one.started,
          asked: one.asked,
          ...(state === "ready" && running === 0 && waiting === 0 ? { idleEnds: one.asked + IDLE_MS } : {}),
        });
      }
      const held: PoolHeldSnapshot[] = [];
      for (const record of heldUntil.values()) {
        if (record.until <= now) continue;
        held.push({
          sources: [...record.sources.values()],
          file: record.file,
          until: record.until,
        });
      }
      return {
        limits: {
          processes: at.most,
          runsPerProcess: RUNS_AT_ONCE,
          changeRunsPerProcess: BY_CHANGE_AT_ONCE,
          idleSeconds: IDLE_MS / 1000,
          runSeconds: at.seconds,
        },
        processes,
        held,
      };
    },
    onLifecycle(listener) {
      lifecycleListeners.add(listener);
      return () => {
        lifecycleListeners.delete(listener);
      };
    },
    async stop() {
      const all = [...kept.values()];
      for (const one of all) end(one);
      await Promise.all(all.map(one => one.process?.ended));
      if (made !== null) rmSync(made, { recursive: true, force: true });
      root = made = null;
    },
  };
}

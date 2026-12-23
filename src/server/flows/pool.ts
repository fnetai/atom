// F5, F6, F10 to F12: the processes of flows Atom keeps. A file that may run has one process,
// started when it is first asked for and shared by the addresses that run flows of it. A
// process is ended whole, and when it is not needed; it has so many runs on their way, and
// is not started without end; and of a process Atom takes only what its caller writes.

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Change, type Id, type JsonObject } from "../../../contract/model";
import {
  openCrashRecordStore,
  touchNoFollow,
  type CrashProcessRef,
  type CrashRecordStore,
} from "../../process/crash";
import { endProcessTree } from "../../process/end";
import {
  assertArchiveRelativeFile,
  isArchiveRelativeFile,
  type ProcessEndReason,
  type ProcessFirstAsker,
  type ProcessKind,
  type ProcessLedger,
  type ProcessSource,
} from "../../process/records";
import type { TreeFollower } from "../../process/tree";
import type { Unpacked } from "../gateway/unpacked";
import { ASK_BYTES, parseAsk } from "../runs/ask-schema";
import type { AskConfig } from "../runs/roles";
import type { Log } from "../serve";
import type { LegSecretResult, ReadRecordTask } from "../vault/bindings";
import { findLeakedSecret, leakForms, type GivenSecret } from "../vault/leak";
import { DECLARED_NAME, READS_AT_MOST } from "../vault/places";
import { endings, removeFlowDir, startProcess, type Process, type ProcessExitInfo } from "./process";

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
/** DI5, F14: per-minute cap on flow process lifecycle info logs so eviction/timeout thrashing cannot fill the daily log. */
export const POOL_LOG_WINDOW_MS = 60_000;
export const POOL_LOG_MAX_PER_WINDOW = 30;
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
  /** PT1: administrator user id who last wrote this version's `runs` mark (server only; omitted in runner). */
  allowedBy?: Id;
  /** PT1: opaque identifier of what first asked for this process (`address`, `trigger`, or `run`). */
  first?: ProcessFirstAsker;
  /** F4, F6: whether the request would still be answered by this run, asked again of the store as it was asked at first. */
  still(): boolean | Promise<boolean>;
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

/** AC6, PT7: process lifecycle transitions (never per-request run ticks). */
export type PoolLifecycleEvent = "started" | "ready" | "ending" | "exited" | "held" | "cooldown_ended";

export type PoolProcessOutputState = "available" | "empty" | "remote";
export type PoolEndedOutputState = "available" | "empty" | "expired" | "remote";

export interface PoolProcessSource {
  entry: Id;
  version: string;
  /** PT1, PT7: administrator user id who last wrote this version's `runs` mark (omitted in `avioos runner`, CL11). */
  allowedBy?: Id;
}

/** AC5, PT7: read-only snapshot of one live (or ending) flow process in this Atom's pool. */
export interface PoolProcessSnapshot {
  id: string;
  kind: ProcessKind;
  state: "loading" | "ready" | "ending";
  sources: PoolProcessSource[];
  file: string;
  first: ProcessFirstAsker;
  running: number;
  waiting: number;
  byChange: number;
  started: number;
  asked: number;
  idleEnds?: number;
  descendants: {
    count: number;
    names: string[];
  };
  memoryBytes: number | null;
  output?: PoolProcessOutputState;
}

/** AC5, PT1, PT7: read-only snapshot of one recently ended flow process (in-memory FIFO ring, up to 100). */
export interface PoolEndedProcessSnapshot {
  id: string;
  kind: ProcessKind;
  sources: PoolProcessSource[];
  file: string;
  first: ProcessFirstAsker;
  started: number;
  ended: number;
  why: ProcessEndReason;
  exitCode?: number | null;
  signal?: string | null;
  endedBy?: Id;
  descendants: {
    count: number;
    names: string[];
  };
  stray: number;
  output?: PoolEndedOutputState;
}

/** AC5: read-only snapshot of one active cooldown in this Atom's pool. */
export interface PoolHeldSnapshot {
  sources: Array<{ entry: Id; version: string }>;
  file: string;
  until: number;
}

/** AC5, PT7: read-only snapshot of this Atom's flow process pool. */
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
  /** PT1, PT7: recently ended processes newest first (up to 100, local/connected-runner only). */
  ended?: PoolEndedProcessSnapshot[];
}

/** PT7: synchronous result of an administrator-initiated `POST /api/v1/activity/processes/:id/end`. */
export type EndProcessResult =
  | { kind: "ending"; id: string; affectedRuns: number }
  | { kind: "already_over" }
  | { kind: "not_found" };

export interface Keeping {
  /** F6: how many processes are kept. */
  most: number;
  /** F6: how long a process has to say that it loaded the file, in milliseconds. */
  readyMs: number;
  /** F6: how long a process told to end has to do so in order (for tests; `GRACE_MS`). */
  graceMs?: number;
  /** F10: how long a run may take, in seconds. */
  seconds: number;
  /** F5: the folder of the archives, in which `running` lies; none for a store in memory. */
  folder: string | null;
  /** PT12: whether to write `<uuid>.process.json` beside persistent `running/` folders (defaults to `folder !== null`; false for `:memory:` stores). */
  crashRecords?: boolean;
  unpacked: Unpacked;
  /** F6: whether a version that may run still says this archive and this file. */
  still(entry: Id, version: string, digest: string, file: string): boolean | Promise<boolean>;
  now(): number;
  /** VT8: Atom's log for leak-guard failures (logs only the secret's name, never its value). */
  log?: Log;
  /** VT6: whether `(entry, version)` has vault secrets bound (isolates its process from other versions). */
  hasSecrets?: (entry: Id, version: string) => boolean | Promise<boolean>;
  /** VT6: resolves and unseals one bound secret for an active leg. */
  secret?: (entry: Id, version: string, name: string, runId: string, leg: number) => LegSecretResult | null | Promise<LegSecretResult | null>;
  /** VT7: best-effort last-read record write (dropped on `store.busy` without delaying the read). */
  recordRead?: (task: ReadRecordTask) => void | Promise<void>;
  /** PT1: optional in-memory process record ledger (live + last 100 ended). */
  ledger?: ProcessLedger;
  /** PT2: optional OS process tree follower. */
  tree?: TreeFollower;
  /** PT1: optional fallback lookup for `(entry, version)`'s `runs`-mark admin id when `asked.allowedBy` is absent. */
  allowedBy?: (entry: Id, version: string) => Id | null | Promise<Id | null>;
  /** PT14: optional hook invoked after a flow run finishes (triggers throttled Linux PID 1 zombie reaper). */
  onRunFinished?: () => void;
  /** PT14: optional hook invoked when a flow child process actually exits (not merely when SIGTERM is sent). */
  onProcessExited?: () => void;
}

export interface Flows {
  /** F7: runs a flow once, in the process of its file, started when there is none. */
  run(asked: Asked, call: Call): Promise<Outcome>;
  /** RN9: takes a place in the process of the file, started when there is none; or says why there is none (`gone`, `unloadable`, `busy`). */
  take(asked: Asked, byChange?: boolean): Promise<Taken | Outcome>;
  /** F11: whether the process of this file is not started again yet. */
  held(asked: Pick<Asked, "digest" | "file"> & Partial<Pick<Asked, "entry" | "version">>): Promise<boolean>;
  /** F6: a look at the processes: those not asked for long, and those no version says any more, are ended. */
  look(): Promise<void>;
  /** How many processes there are. */
  size(): number;
  /** AC5: strictly read-only snapshot of this Atom's pool (never updates `asked`, never starts processes). */
  snapshot(): PoolSnapshot;
  /** PT7: synchronously marks one live process `ending` (`why: "person"`), fails its in-flight runs, and starts `F6` + `PT3` tree termination. */
  endProcess?(id: string, byUserId: Id): EndProcessResult;
  /** AC6: subscribes to process lifecycle transitions (never per-request run ticks); returns unsubscribe. */
  onLifecycle(listener: (event: PoolLifecycleEvent) => void): () => void;
  /** CL10, CL11: when backed by a remote `avioos runner`, returns its namespaced `runner:<id>` row key (or null if disconnected). */
  runnerReplicaId?: () => string | null;
  /** F6: Atom stops: every process is ended. */
  stop(): Promise<void>;
}

interface HeldRecord {
  until: number;
  file: string;
  sources: Map<string, { entry: Id; version: string }>;
}

interface ActiveRun {
  /** How the run is settled, or null once its time passed (F10) or its 65th secret read failed it (VT6). */
  settle: ((outcome: Outcome) => void) | null;
  entry: Id;
  version: string;
  runId: string;
  leg: number;
  /** VT6: how many `context.secret` reads this leg has made (max 64; 65th fails the leg). */
  reads: number;
  /** VT8: secret values given to this leg (in up to 4 leak-check forms each), dropped when the leg ends. */
  given: GivenSecret[];
  /** F10, VT6: optional kill timer started after sending `{ stop }`, cleared when the leg or process ends. */
  stopTimer: ReturnType<typeof setTimeout> | null;
  clearLate: () => void;
}

interface Kept {
  /** PT1, PT7: single opaque UUID assigned once at `"loading"` and kept through `"ready"`, `"ending"`, and `"ended"`. */
  readonly id: string;
  key: string;
  digest: string;
  file: string;
  /** VT6: true when this process belongs solely to one `(entry, version)` that has secrets bound. */
  isolated: boolean;
  entry: Id | null;
  version: string | null;
  process: Process | null;
  /** Whether it loaded the file, or what came of unpacking it. */
  loaded: Promise<"ready" | Outcome>;
  /** Whether it said that it loaded. */
  said: boolean;
  /** The requests that wait for it to load. */
  waiting: number;
  /** The runs on their way, by IPC id. */
  runs: Map<number, ActiveRun>;
  /** AC5: when the process began loading. */
  started: number;
  /** When a run was last asked of it. */
  asked: number;
  /** DI5: initial `entry@version` that started this process (IDs only, never user-authored names). */
  primary: string;
  /** The versions whose `runs` it was started and asked for. */
  sources: Map<string, { entry: Id; version: string }>;
  /** PT1: per-source `allowedBy` admin user ids collected on Atom server (never exposed in runner or AC5). */
  sourceAllowedBy: Map<string, Id>;
  /** PT1: opaque asker that caused this process to start. */
  first: ProcessFirstAsker;
  /** PT1: equals `id` once `at.ledger.start` succeeds. */
  recordId: string | null;
  /** PT12: UUID folder name in `running/` (used for `<uuid>.process.json` beside persistent folders). */
  folderUuid: string | null;
  /** PT12: captured root process identity for updating `<uuid>.process.json` as descendants change. */
  rootCrashRef: CrashProcessRef | null;
  /** PT12: sticky flag once `<uuid>.process.json` is removed after PT3 so late callbacks never recreate it. */
  crashRemoved: boolean;
  /** PT1: end reason recorded when Atom initiates termination (or F12 malformed IPC). */
  endReason: ProcessEndReason | null;
  /** PT7: administrator user id when `endReason === "person"`. */
  endedBy?: Id;
  /** Atom ended it itself (F6, F10, PT7): not counted (F11). */
  byAtom: boolean;
  ended: boolean;
  /** PT7: true once `afterRootExit` finished `PT3` and moved the record to `ended[]`. */
  afterExitDone: boolean;
  /** PT7: optional wake callback for `load()` waiting on `{ ready: true }`. */
  wakeLoad: (() => void) | null;
  /** AC6, PT7: ensures `"ending"` and `"exited"` are each emitted at most once per process. */
  notifiedEnding: boolean;
  notifiedExit: boolean;
  /** The number of the run sent last: its own, so that a file learns nothing of the runs of others. */
  ids: number;
  /** TR24: the firings by a change that have a place in it, those that wait for it to load among them. */
  byChange: number;
}

export const keyOf = (asked: Pick<Asked, "digest" | "file"> & Partial<Pick<Asked, "entry" | "version">>, isolated = false): string =>
  isolated && asked.entry !== undefined && asked.version !== undefined
    ? `i\0${asked.digest}\0${asked.file}\0${asked.entry}\0${asked.version}`
    : `s\0${asked.digest}\0${asked.file}`;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** VT6, F12: a secret read message from Atom's caller: `{ kind: "secret", id, name }`, nothing else. */
function secretRequestOf(message: Record<string, unknown>): { id: number; name: string } | null {
  if (!Number.isSafeInteger(message.id) || typeof message.name !== "string" || !DECLARED_NAME.test(message.name)) return null;
  return Object.keys(message).sort().join(" ") === "id kind name" ? { id: message.id as number, name: message.name } : null;
}

/** VT8: all text fields a leg may send back out through Atom. */
export function outcomeTexts(outcome: Outcome): string[] {
  if (outcome.kind === "value") return [outcome.text];
  if (outcome.kind === "refused") return outcome.name === undefined ? [] : [outcome.name];
  if (outcome.kind === "wait") {
    const texts: string[] = [];
    if (outcome.for !== undefined) texts.push(...outcome.for);
    if (outcome.keep !== undefined) texts.push(outcome.keep);
    if (outcome.tell !== undefined) texts.push(outcome.tell);
    if (outcome.ask !== undefined) texts.push(outcome.ask);
    return texts;
  }
  return [];
}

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

/** F5, PT12: what a crash left in `running` for more than an hour goes (including stale other-`pid_ns` `.process.json` files); a folder a process lives in is touched at every look. */
export function swept(running: string, now: number): void {
  if (!folderAt(running)) return;
  for (const name of readdirSync(running)) {
    try {
      // As it stands there itself: a link is not followed to see how old what it names is, nor to remove it (#262).
      const entry = join(running, name);
      if (now - lstatSync(entry).mtimeMs > LEFT_MS) removeFlowDir(entry);
    } catch {
      // Another Atom on the same store took it away meanwhile.
    }
  }
}

export function openFlows(at: Keeping): Flows {
  const kept = new Map<string, Kept>();
  /** PT7: started processes currently in `F6` grace + `PT3` cleanup, visible as `state: "ending"` until `afterRootExit` moves them to `ended[]`. */
  const endingById = new Map<string, Kept>();
  /** PT7: fallback ring of recently ended ids when `openFlows` is constructed without an external `ledger`. */
  const fallbackEndedIds = new Set<string>();
  /** F6: the processes told to end, whose places are given up already. */
  const leaving = endings(at.most);
  /** PT3: all started processes whose `ended` (including post-exit PT3 cleanup) has not settled yet. */
  const cleaning = new Set<Promise<void>>();
  /** F11, AC5: until when a file's process is not started again (with its file/sources for Activity), and when its processes ended by themselves. */
  const heldUntil = new Map<string, HeldRecord>();
  const ends = new Map<string, number[]>();
  const lifecycleListeners = new Set<(event: PoolLifecycleEvent) => void>();
  let logWindowStart = at.now();
  let logWindowCount = 0;
  let logSuppressed = 0;
  let root: string | null = null;
  let made: string | null = null;
  let crashStore: CrashRecordStore | null = null;
  if (at.folder !== null) swept(join(at.folder, "running"), at.now());

  /** DI5, F14: non-fatal, rate-limited lifecycle info logger (shutdown/changed exempt from throttling). */
  function logLifecycle(line: string, exempt = false): void {
    if (at.log === undefined) return;
    try {
      const now = at.now();
      if (now - logWindowStart >= POOL_LOG_WINDOW_MS) {
        if (logSuppressed > 0) {
          const count = logSuppressed;
          logSuppressed = 0;
          at.log.info(`flow process log suppressed: count=${count}`);
        }
        logWindowStart = now;
        logWindowCount = 0;
      }
      if (!exempt && logWindowCount >= POOL_LOG_MAX_PER_WINDOW) {
        logSuppressed++;
        return;
      }
      if (!exempt) logWindowCount++;
      at.log.info(line);
    } catch {
      // Never allow a failing logger to leak a child process or disrupt pool state.
    }
  }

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
      // PT12: write `<uuid>.process.json` crash records ONLY for persistent stores (never `:memory:`).
      if (at.crashRecords !== false) {
        crashStore = openCrashRecordStore(root, { log: at.log });
      }
    }
    return root;
  }

  const forget = (one: Kept): void => {
    if (kept.get(one.key) === one) kept.delete(one.key);
  };

  function notifyEnding(one: Kept): void {
    if (one.notifiedEnding || one.notifiedExit) return;
    one.notifiedEnding = true;
    emitLifecycle("ending");
  }

  function notifyExit(one: Kept): void {
    if (one.notifiedExit) return;
    one.notifiedExit = true;
    emitLifecycle("exited");
  }

  function rememberFallbackEnded(id: string): void {
    if (at.ledger !== undefined) return;
    fallbackEndedIds.delete(id);
    fallbackEndedIds.add(id);
    while (fallbackEndedIds.size > 100) {
      const oldest = fallbackEndedIds.values().next().value;
      if (oldest === undefined) break;
      fallbackEndedIds.delete(oldest);
    }
  }

  function buildSourcesWithAllowedBy(one: Kept): PoolProcessSource[] {
    const out: PoolProcessSource[] = [];
    for (const [k, s] of one.sources) {
      const allowedBy = one.sourceAllowedBy.get(k);
      out.push(allowedBy !== undefined ? { entry: s.entry, version: s.version, allowedBy } : { entry: s.entry, version: s.version });
    }
    return out;
  }

  function failInFlightRuns(one: Kept): void {
    for (const active of one.runs.values()) {
      active.clearLate();
      active.given.length = 0;
      active.settle?.({ kind: "failed" });
    }
    one.runs.clear();
  }

  function mapPoolEndReason(reason: "evicted" | "idle" | "changed" | "timeout" | "unloadable" | "shutdown" | "person"): ProcessEndReason {
    if (reason === "changed") return "revoked";
    if (reason === "shutdown") return "stopping";
    return reason;
  }

  /** F6, PT7: ended by Atom itself (or an administrator): its group told to end, and its place and its runs given up at once. */
  function end(
    one: Kept,
    reason: "evicted" | "idle" | "changed" | "timeout" | "unloadable" | "shutdown" | "person",
    endedBy?: Id,
  ): void {
    const hadProcess = !one.ended && one.process !== null;
    one.byAtom = true;
    one.ended = true;
    if (one.endReason === null) one.endReason = mapPoolEndReason(reason);
    if (reason === "person" && endedBy !== undefined && one.endedBy === undefined) {
      one.endedBy = endedBy;
    }
    if (one.recordId !== null) {
      const seen = at.tree?.lookNow(one.recordId);
      if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
        crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
      }
    }
    forget(one);
    one.wakeLoad?.();
    failInFlightRuns(one);
    if (one.process !== null) {
      if (!one.afterExitDone) endingById.set(one.id, one);
      leaving.end(one.process);
      notifyEnding(one);
    } else {
      // Ended while still unpacking before OS spawn: record in ledger immediately on the same UUID.
      if (at.ledger !== undefined && one.recordId === null && isArchiveRelativeFile(one.file)) {
        try {
          one.recordId = at.ledger.start({
            id: one.id,
            kind: "flow",
            sources: buildSourcesWithAllowedBy(one),
            file: one.file,
            first: one.first,
            started: one.started,
          });
          const why = one.endReason ?? "unloadable";
          at.ledger.end(one.recordId, {
            ended: at.now(),
            why,
            ...(why === "person" && one.endedBy !== undefined ? { endedBy: one.endedBy } : {}),
            stray: 0,
          });
        } catch {
          // Best-effort ledger entry on pre-spawn cancellation.
        }
      }
      rememberFallbackEnded(one.id);
      notifyExit(one);
    }
    if (hadProcess && reason !== "person") {
      logLifecycle(
        `flow process ${reason === "evicted" ? "evicted" : "stopped"}: ${one.primary} reason=${reason}`,
        reason === "shutdown" || reason === "changed",
      );
    }
  }

  /** F11: it ended (or was told to end): the runs on their way in it failed, and an end of its own is counted. */
  function exited(one: Kept): void {
    one.ended = true;
    forget(one);
    failInFlightRuns(one);
    if (one.process !== null && !one.afterExitDone) {
      endingById.set(one.id, one);
      notifyEnding(one);
    } else {
      notifyExit(one);
    }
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

  /** PT3, PT7, PT14: runs strictly after the root OS process has exited (after F6 grace/SIGKILL or self-exit). */
  async function afterRootExit(one: Kept, exitInfo: ProcessExitInfo): Promise<void> {
    let stray: number | undefined;
    const recordId = one.recordId;
    one.recordId = null;
    try {
      if (recordId !== null && at.tree !== undefined) {
        const res = await endProcessTree({ recordId, tree: at.tree, log: at.log });
        stray = res.stray;
      }
    } finally {
      one.afterExitDone = true;
      endingById.delete(one.id);
      if (recordId !== null) {
        at.tree?.untrack(recordId);
        // PT1: a child that exits before `{ ready: true }` without F12 malformed IPC is `"unloadable"`.
        const why = one.endReason ?? (!one.said ? "unloadable" : "self");
        at.ledger?.end(recordId, {
          ended: at.now(),
          why,
          ...(why === "self" ? { exitCode: exitInfo.exitCode, signal: exitInfo.signal } : {}),
          ...(why === "person" && one.endedBy !== undefined ? { endedBy: one.endedBy } : {}),
          ...(stray !== undefined ? { stray } : {}),
        });
      }
      rememberFallbackEnded(one.id);
      // PT12: remove `<uuid>.process.json` strictly AFTER `PT3` completes (and before `removeFlowDir` / `ended`).
      one.crashRemoved = true;
      if (one.folderUuid !== null) crashStore?.remove(one.folderUuid);
      notifyExit(one);
      at.onProcessExited?.();
    }
  }

  /** VT6, VT7, VT8: resolves one secret read asynchronously, preserving leak-guard ordering and timer/exit checks. */
  async function resolveSecret(one: Kept, active: ActiveRun, req: { id: number; name: string }): Promise<void> {
    let found: LegSecretResult | null = null;
    try {
      found = (await at.secret?.(active.entry, active.version, req.name, active.runId, active.leg)) ?? null;
    } catch {
      found = null;
    }
    if (one.ended || one.runs.get(req.id) !== active) return;
    if (active.settle === null || found === null) {
      one.process?.send({ secret: req.id });
      return;
    }
    // VT8: record leak-guard forms for the life of this leg (deduplicated, bounded by READS_AT_MOST).
    const forms = leakForms(found.value);
    if (forms.length > 0 && !active.given.some(g => g.name === found.secretName && g.forms[0] === forms[0])) {
      active.given.push({ name: found.secretName, forms });
    }
    one.process?.send({ secret: req.id, value: found.value });
    // VT7: record last read without failing or delaying the read.
    if (found.record !== null) {
      try {
        await at.recordRead?.(found.record);
      } catch {
        // VT7: drop on failure without disturbing the read or process.
      }
    }
  }

  /** F12, VT6, VT8: what is no message of the caller's ends the process, counted as one that ended by itself. */
  function heard(one: Kept, message: unknown): void {
    // VT6: secret read request from Atom's caller.
    if (isObject(message) && message.kind === "secret") {
      const req = secretRequestOf(message);
      if (req === null) {
        one.ended = true;
        if (one.endReason === null) one.endReason = "self";
        if (one.recordId !== null) {
          const seen = at.tree?.lookNow(one.recordId);
          if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
            crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
          }
        }
        forget(one);
        if (one.process !== null && !one.afterExitDone) endingById.set(one.id, one);
        leaving.end(one.process);
        notifyEnding(one);
        return;
      }
      const active = one.runs.get(req.id);
      if (active === undefined || active.settle === null) {
        one.process?.send({ secret: req.id });
        return;
      }
      active.reads++;
      if (active.reads > READS_AT_MOST) {
        const settle = active.settle;
        active.settle = null;
        active.given.length = 0;
        active.clearLate();
        settle({ kind: "failed" });
        one.process?.send({ secret: req.id, failed: true });
        one.process?.send({ stop: req.id });
        const stopTimer = setTimeout(() => {
          if (one.runs.has(req.id)) end(one, "timeout");
        }, STOP_MS);
        stopTimer.unref?.();
        active.stopTimer = stopTimer;
        return;
      }
      // VT6: secrets are answered only in a process dedicated to the run's version alone.
      if (!one.isolated || one.entry !== active.entry || one.version !== active.version) {
        one.process?.send({ secret: req.id });
        return;
      }
      void resolveSecret(one, active, req);
      return;
    }

    const answer = answerOf(message);
    if (answer === null) {
      one.ended = true;
      if (one.endReason === null) one.endReason = "self";
      if (one.recordId !== null) {
        const seen = at.tree?.lookNow(one.recordId);
        if (seen !== undefined && !one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null) {
          crashStore?.write(one.folderUuid, one.rootCrashRef, seen, { force: true });
        }
      }
      forget(one);
      if (one.process !== null && !one.afterExitDone) endingById.set(one.id, one);
      leaving.end(one.process);
      notifyEnding(one);
      return;
    }
    // An answer to no run that is on its way is thrown away; one to a run whose time passed has nobody to tell.
    const active = one.runs.get(answer.id);
    one.runs.delete(answer.id);
    if (active === undefined) return;
    active.clearLate();
    if (active.settle === null) {
      active.given.length = 0;
      return;
    }
    const settle = active.settle;
    active.settle = null;
    // VT8: guard against accidentally sending back a secret value given to this leg.
    const given = active.given;
    active.given = [];
    if (given.length > 0) {
      const leaked = findLeakedSecret(given, outcomeTexts(answer.outcome));
      if (leaked !== null) {
        at.log?.error(`a flow leg failed because its output held vault secret ${JSON.stringify(leaked)}`);
        settle({ kind: "failed" });
        return;
      }
    }
    settle(answer.outcome);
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
    // PT1: validate archive-relative `file` BEFORE spawning, and resolve `allowedBy` for every source collected so far.
    if (at.ledger !== undefined) {
      try {
        assertArchiveRelativeFile(one.file);
      } catch (error) {
        forget(one);
        one.ended = true;
        notifyExit(one);
        throw error;
      }
    }
    const initialSourceKey = `${asked.entry} ${asked.version}`;
    if (asked.allowedBy !== undefined) {
      one.sourceAllowedBy.set(initialSourceKey, asked.allowedBy);
    }
    if (at.allowedBy !== undefined) {
      const missing: Array<{ key: string; entry: Id; version: string }> = [];
      if (!one.sourceAllowedBy.has(initialSourceKey)) {
        missing.push({ key: initialSourceKey, entry: asked.entry, version: asked.version });
      }
      for (const [k, s] of one.sources) {
        if (k !== initialSourceKey && !one.sourceAllowedBy.has(k)) {
          missing.push({ key: k, entry: s.entry, version: s.version });
        }
      }
      for (const item of missing) {
        try {
          const who = await at.allowedBy(item.entry, item.version);
          if (who !== null) one.sourceAllowedBy.set(item.key, who);
        } catch {
          // Best-effort metadata lookup.
        }
      }
    }
    if (one.ended) return { kind: "failed" };
    let say: (loaded: boolean) => void = () => {};
    const loaded = new Promise<boolean>(resolve => (say = resolve));
    one.wakeLoad = () => say(false);
    const folderUuid = crypto.randomUUID();
    try {
      one.process = startProcess(join(rootOf(), folderUuid), code, {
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
        afterRootExit(info) {
          return afterRootExit(one, info);
        },
      }, at.graceMs);
      one.folderUuid = folderUuid;
      if (crashStore !== null && crashStore.enabled && !one.crashRemoved) {
        const rootRow = at.tree?.readProcess(one.process.pid) ?? crashStore.readProcess(one.process.pid);
        if (rootRow !== null && !rootRow.zombie) {
          one.rootCrashRef = {
            pid: rootRow.pid,
            startTime: rootRow.startTime,
            ...(rootRow.uniqueId !== undefined ? { uniqueId: rootRow.uniqueId } : {}),
          };
          crashStore.write(folderUuid, one.rootCrashRef, []);
        }
      }
      const pending = one.process.ended;
      cleaning.add(pending);
      void pending.finally(() => cleaning.delete(pending));
    } catch (error) {
      // F14: a process that cannot be started at all is a failure of Atom's own.
      forget(one);
      one.ended = true;
      notifyExit(one);
      throw error;
    }
    if (at.ledger !== undefined) {
      try {
        const recordSources: ProcessSource[] = [];
        for (const [k, s] of one.sources) {
          const allowedBy = one.sourceAllowedBy.get(k);
          recordSources.push(allowedBy !== undefined ? { entry: s.entry, version: s.version, allowedBy } : { entry: s.entry, version: s.version });
        }
        if (recordSources.length === 0) {
          const allowedBy = one.sourceAllowedBy.get(initialSourceKey);
          recordSources.push(
            allowedBy !== undefined
              ? { entry: asked.entry, version: asked.version, allowedBy }
              : { entry: asked.entry, version: asked.version },
          );
        }
        one.recordId = at.ledger.start({
          id: one.id,
          kind: "flow",
          sources: recordSources,
          file: one.file,
          first: one.first,
          started: one.started,
        });
        at.tree?.track({
          recordId: one.recordId,
          rootPid: one.process.pid,
          folder: one.process.folder,
          onDescendantsChanged: descendants => {
            if (!one.crashRemoved && one.folderUuid !== null && one.rootCrashRef !== null && crashStore !== null) {
              const res = crashStore.writeOutcome(one.folderUuid, one.rootCrashRef, descendants);
              if (res.status === "throttled") return res.retryAfterMs;
            }
          },
        });
      } catch (error) {
        forget(one);
        one.ended = true;
        leaving.end(one.process);
        notifyExit(one);
        throw error;
      }
    }
    logLifecycle(`flow process started: ${one.primary}`);
    const late = setTimeout(() => say(false), at.readyMs);
    const ready = await loaded;
    clearTimeout(late);
    one.wakeLoad = null;
    if (ready) return "ready";
    // PT7, F6: if Atom or an administrator already ended this loading process, do not penalize it with a cooldown.
    if (one.byAtom) return { kind: "failed" };
    // F6, F11: it did not say in time that it loaded, or ended first: not started again for a minute.
    heldUntil.set(one.key, { until: at.now() + ENDS_MS, file: one.file, sources: new Map(one.sources) });
    emitLifecycle("held");
    end(one, "unloadable");
    return { kind: "unloadable" };
  }

  function begin(asked: Asked, isolated: boolean): Kept {
    const now = at.now();
    const one: Kept = {
      id: crypto.randomUUID(),
      key: keyOf(asked, isolated),
      digest: asked.digest,
      file: asked.file,
      isolated,
      entry: isolated ? asked.entry : null,
      version: isolated ? asked.version : null,
      process: null,
      loaded: Promise.resolve("ready"),
      said: false,
      waiting: 0,
      runs: new Map(),
      started: now,
      asked: now,
      primary: `${asked.entry}@${asked.version}`,
      sources: new Map(),
      sourceAllowedBy: new Map(),
      first: asked.first ?? { kind: "run", id: "unknown" },
      recordId: null,
      folderUuid: null,
      rootCrashRef: null,
      crashRemoved: false,
      endReason: null,
      byAtom: false,
      ended: false,
      afterExitDone: false,
      wakeLoad: null,
      notifiedEnding: false,
      notifiedExit: false,
      ids: 0,
      byChange: 0,
    };
    kept.set(one.key, one);
    emitLifecycle("started");
    one.loaded = load(one, asked);
    // Who waits for it hears what came of it; nobody waiting is no failure left unheard.
    one.loaded.catch(() => {});
    return one;
  }

  /** F10, AC3, VT6, VT8: the run is sent, and has its time; optionally registers its IPC id for cooperative cancel abort. */
  function sent(one: Kept, asked: Asked, call: Call, onId?: (id: number) => void): Promise<Outcome> {
    const id = ++one.ids;
    onId?.(id);
    return new Promise<Outcome>(resolve => {
      const late = setTimeout(() => {
        const active = one.runs.get(id);
        if (active === undefined || active.settle === null) return;
        // Its time is over: the request is answered, whatever the run returns after, and the run is told to stop.
        const settle = active.settle;
        active.settle = null;
        active.given.length = 0;
        settle({ kind: "timeout" });
        one.process!.send({ stop: id });
        // A second later a run that has not ended ends with its process, and with every run on its way in it.
        const stopTimer = setTimeout(() => {
          if (one.runs.has(id)) end(one, "timeout");
        }, STOP_MS);
        stopTimer.unref?.();
        active.stopTimer = stopTimer;
      }, at.seconds * 1000);
      const record: ActiveRun = {
        settle: outcome => resolve(outcome),
        entry: asked.entry,
        version: asked.version,
        runId: call.run.id,
        leg: call.run.leg,
        reads: 0,
        given: [],
        stopTimer: null,
        clearLate: () => {
          clearTimeout(late);
          if (record.stopTimer !== null) {
            clearTimeout(record.stopTimer);
            record.stopTimer = null;
          }
        },
      };
      one.runs.set(id, record);
      if (one.recordId !== null) at.tree?.onRunStarted(one.recordId);
      one.process!.send({ id, flow: call.flow, params: call.params, ...(call.trigger === undefined ? { request: call.request } : { trigger: call.trigger }), run: call.run, ends: call.ends, ...(call.ask === undefined ? {} : { ask: call.ask }) });
    });
  }

  /** F6, F11, RN9, VT6: a place in the process of the file, one started for it where there is none: counted from here on, as a request that waits for its file to load is. */
  async function take(asked: Asked, byChange: boolean): Promise<Taken | Outcome> {
    // F4, F6: asked again here, as the request's body was read since the address and its version were found: what may run no more starts nothing.
    if (!(await asked.still())) return { kind: "gone" };
    // VT6: a version with bound secrets runs in a process of its own (keyed by digest, file, entry, version).
    const isolated = (await at.hasSecrets?.(asked.entry, asked.version)) ?? false;
    const key = keyOf(asked, isolated);
    const sourceKey = `${asked.entry} ${asked.version}`;
    // PT1: resolve `allowedBy` BEFORE the synchronous slot-reservation critical section so `RUNS_AT_ONCE`
    // (`F11`), `BY_CHANGE_AT_ONCE` (`TR24`), and eviction checks run atomically with zero `await`s.
    let resolvedAllowedBy = asked.allowedBy;
    if (resolvedAllowedBy === undefined && at.allowedBy !== undefined && !kept.get(key)?.sourceAllowedBy.has(sourceKey)) {
      try {
        const who = await at.allowedBy(asked.entry, asked.version);
        if (who !== null) resolvedAllowedBy = who;
      } catch {
        // Best-effort metadata lookup.
      }
    }
    if ((heldUntil.get(key)?.until ?? 0) > at.now()) return { kind: "unloadable" };
    let one = kept.get(key);
    if (one === undefined) {
      if (kept.size >= at.most) {
        // F6: one more takes the place of the one asked longest ago that has no run on its way.
        const idle = [...kept.values()].filter(other => other.runs.size === 0 && other.waiting === 0).sort((a, b) => a.asked - b.asked)[0];
        if (idle === undefined) return { kind: "busy" };
        end(idle, "evicted");
      }
      one = begin(resolvedAllowedBy !== undefined ? { ...asked, allowedBy: resolvedAllowedBy } : asked, isolated);
    }
    // F11: sixteen at once, those that wait for it to load among them.
    if (one.runs.size + one.waiting >= RUNS_AT_ONCE) return { kind: "busy" };
    // TR24: and of those, eight firings by a change at most.
    if (byChange && one.byChange >= BY_CHANGE_AT_ONCE) return { kind: "busy" };
    const process = one;
    if (byChange) process.byChange++;
    process.asked = at.now();
    process.sources.set(sourceKey, { entry: asked.entry, version: asked.version });
    if (resolvedAllowedBy !== undefined) {
      process.sourceAllowedBy.set(sourceKey, resolvedAllowedBy);
    }
    if (process.recordId !== null) {
      const allowedBy = resolvedAllowedBy ?? process.sourceAllowedBy.get(sourceKey);
      at.ledger?.addSource(
        process.recordId,
        allowedBy !== undefined
          ? { entry: asked.entry, version: asked.version, allowedBy }
          : { entry: asked.entry, version: asked.version },
      );
    }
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
          if (!(await asked.still())) return { kind: "gone" };
          // It ended between its loading and this run (it was ended, or ended by itself).
          if (process.ended || aborted) return { kind: "failed" };
          try {
            return await sent(process, asked, call, id => {
              ipcId = id;
            });
          } finally {
            at.onRunFinished?.();
          }
        } finally {
          if (byChange) process.byChange--;
        }
      },
    };
  }

  return {
    async run(asked, call) {
      const taken = await take(asked, call.trigger !== undefined && "changes" in call.trigger);
      return "kind" in taken ? taken : taken.run(call);
    },
    take: (asked, byChange = false) => take(asked, byChange),
    async held(asked) {
      const isolated =
        asked.entry !== undefined && asked.version !== undefined && ((await at.hasSecrets?.(asked.entry, asked.version)) ?? false);
      return (heldUntil.get(keyOf(asked, isolated))?.until ?? 0) > at.now();
    },
    async look() {
      const now = at.now();
      if (pruneHeld(now)) emitLifecycle("cooldown_ended");
      for (const one of [...kept.values()]) {
        if (one.ended || one.process === null) continue;
        if (one.runs.size === 0 && one.waiting === 0 && now - one.asked >= IDLE_MS) {
          end(one, "idle");
          continue;
        }
        // F6: no version that may run says its archive and its file any more.
        for (const [name, source] of [...one.sources]) {
          if (!(await at.still(source.entry, source.version, one.digest, one.file))) one.sources.delete(name);
        }
        if (one.ended) continue;
        if (one.sources.size === 0) {
          end(one, "changed");
          continue;
        }
        // VT6: when a version is given secrets, the shared process it ran in is ended at the next look.
        if (!one.isolated && at.hasSecrets !== undefined) {
          let anySecrets = false;
          for (const source of [...one.sources.values()]) {
            if (await at.hasSecrets(source.entry, source.version)) {
              anySecrets = true;
              break;
            }
          }
          if (one.ended) continue;
          if (anySecrets) {
            end(one, "changed");
            continue;
          }
        }
        // VT6: an idle isolated process whose version no longer has secrets bound is ended.
        if (one.isolated && one.runs.size === 0 && one.waiting === 0 && one.entry !== null && one.version !== null) {
          const has = (await at.hasSecrets?.(one.entry, one.version)) ?? false;
          if (one.ended) continue;
          if (!has && one.runs.size === 0 && one.waiting === 0) {
            end(one, "changed");
            continue;
          }
        }
        // F5, PT12: touch both the folder and its `.process.json` without following symlinks (`lutimesSync`/`O_NOFOLLOW`).
        if (one.ended || one.process === null) continue;
        if (crashStore !== null && one.folderUuid !== null) {
          crashStore.touch(one.folderUuid, now);
        } else {
          touchNoFollow(one.process.folder, now);
        }
      }
    },
    size: () => kept.size,
    snapshot() {
      const now = at.now();
      if (pruneHeld(now)) emitLifecycle("cooldown_ended");
      const processes: PoolProcessSnapshot[] = [];
      const toLiveSnapshot = (one: Kept, state: "loading" | "ready" | "ending"): PoolProcessSnapshot => {
        const rec = at.ledger?.get(one.id);
        const running = state === "ending" ? 0 : one.runs.size;
        const waiting = state === "ending" ? 0 : one.waiting;
        const byChange = state === "ending" ? 0 : one.byChange;
        return {
          id: one.id,
          kind: "flow",
          state,
          sources: buildSourcesWithAllowedBy(one),
          file: one.file,
          first: rec !== undefined ? { kind: rec.first.kind, id: rec.first.id } : { kind: one.first.kind, id: one.first.id },
          running,
          waiting,
          byChange,
          started: one.started,
          asked: one.asked,
          ...(state === "ready" && running === 0 && waiting === 0 ? { idleEnds: one.asked + IDLE_MS } : {}),
          descendants: rec !== undefined ? { count: rec.descendants.count, names: [...rec.descendants.names] } : { count: 0, names: [] },
          memoryBytes: rec !== undefined ? rec.memoryBytes : null,
          output: "empty",
        };
      };
      for (const one of kept.values()) {
        if (one.ended) continue;
        processes.push(toLiveSnapshot(one, one.said ? "ready" : "loading"));
      }
      for (const one of endingById.values()) {
        processes.push(toLiveSnapshot(one, "ending"));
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
      const endedRecords = at.ledger?.ended() ?? [];
      const ended: PoolEndedProcessSnapshot[] = [];
      for (let i = endedRecords.length - 1; i >= 0; i--) {
        const rec = endedRecords[i]!;
        if (rec.ended === undefined || rec.why === undefined) continue;
        ended.push({
          id: rec.id,
          kind: rec.kind,
          sources: rec.sources.map(s =>
            s.allowedBy !== undefined ? { entry: s.entry, version: s.version, allowedBy: s.allowedBy } : { entry: s.entry, version: s.version },
          ),
          file: rec.file,
          first: { kind: rec.first.kind, id: rec.first.id },
          started: rec.started,
          ended: rec.ended,
          why: rec.why,
          ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
          ...(rec.signal !== undefined ? { signal: rec.signal } : {}),
          ...(rec.endedBy !== undefined ? { endedBy: rec.endedBy } : {}),
          descendants: { count: rec.descendants.count, names: [...rec.descendants.names] },
          stray: rec.stray ?? 0,
          output: "empty",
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
        ended,
      };
    },
    endProcess(id, byUserId) {
      if (endingById.has(id)) return { kind: "already_over" };
      for (const one of kept.values()) {
        if (one.id === id) {
          if (one.ended) return { kind: "already_over" };
          const affectedRuns = one.runs.size + one.waiting;
          end(one, "person", byUserId);
          return { kind: "ending", id: one.id, affectedRuns };
        }
      }
      const existing = at.ledger?.get(id);
      if (existing !== undefined && existing.ended !== undefined) return { kind: "already_over" };
      if (fallbackEndedIds.has(id)) return { kind: "already_over" };
      return { kind: "not_found" };
    },
    onLifecycle(listener) {
      lifecycleListeners.add(listener);
      return () => {
        lifecycleListeners.delete(listener);
      };
    },
    async stop() {
      const all = [...kept.values()];
      for (const one of all) end(one, "shutdown");
      // F6, PT3: wait for every ending process (and any self-exited process still running PT3).
      await leaving.gone();
      while (cleaning.size > 0) await Promise.all([...cleaning]);
      try {
        if (made !== null) removeFlowDir(made);
      } catch {
        // What refused to go in the system's temp folder stays: Atom stops all the same.
      }
      root = made = null;
      crashStore = null;
    },
  };
}

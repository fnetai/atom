// RN3, RN5, RN8 to RN14, RN16, RN18, AS3, AS4, AS9: the runs that wait, as an Atom looks after
// them. A run is made when a first leg waits; after that every Atom on the store knows of it,
// by its own cursor on the record of changes (`sync()`), and at each look begins the legs that
// are owed, takes the legs that were lost, ends the runs past their end, removes those that
// were over for a week, and asks of a hundred of them whether they may go on. What is begun is
// decided in the store: a leg is claimed in one transaction that reads the run as the store has
// it, before anything is run. Looking after the runs has no request behind it, and stops as Atom does.

import { authorOf } from "../agents/seen";
import { AtomError, type Asked as ModelAsked, type Atom, type Change, type Id, type Json, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader, ReadTx, WriteTx } from "../../kernel/kernel";
import { out } from "../atoms";
import type { Asked, Flows, Leg, Outcome, Taken, Waits } from "../flows/pool";
import type { Ran } from "../gateway/flow";
import type { Log } from "../serve";
import { parseAsk, type Ask } from "./ask-schema";
import { stops } from "./goes";
import { openMemory, type Known, type RunBucket, type RunScope } from "./memory";
import { chance, digestOf, RUN, RUN_ENTRY, runOf, runsOf, SOURCE, sourceOf } from "./places";
import { askConfigOf, principalBounds, readRunRoles, resolveGroupSuffix } from "./roles";
import { AGAIN_AT_MOST, BEGAN_BYTES, docOf, ended, isOver, KEPT_AT_LEAST_MS, KEPT_OVER_MS, LEGS_AT_MOST, owes, runIn, VALUE_BYTES, type Request, type Run, type Trigger } from "./said";

/** RN8: how often an Atom looks at the runs. */
export const LOOK_MS = 1000;
/** RN16: as many of each (legs begun, legs lost, runs ended, runs removed, runs asked anew) as an Atom sees to at a look. */
export const AT_A_LOOK = 100;
/** RN12: a leg that could not be run after its claim is tried no sooner than this later, in milliseconds. */
export const APART_MS = 1000;
/** RN16: as many folders of runs as an Atom asks at a look whether what they are named for is there. */
const FOLDERS_AT_A_LOOK = 10;
const DAY_MS = 24 * 60 * 60_000;
const PAGE = 1000;
/** AS4, AS5: max change-record entries scanned incrementally in one `sync()` before rebuilding from `runs`. */
const SYNC_CHANGES_AT_MOST = 10_000;

export interface RunsAt {
  kernel: Kernel;
  flows: Flows;
  log: Log;
  now(): number;
  /** RN14: how many runs are kept at most (`AVIOOS_RUNS`). */
  most: number;
  /** RN13: how many days a run lives at most (`AVIOOS_RUN_DAYS`). */
  days: number;
  /** RN11: how long a leg may be on its way at most, in milliseconds: one that is longer was lost. */
  longest: number;
  /** For tests: override `sync()` before `look()` (e.g. simulating an Atom that has not heard a claim yet, RN9). */
  follow?: () => void | Promise<void>;
  /** For tests: another time than RN8's. */
  lookMs?: number;
}

/** RN1: the first leg of a run that may come to wait: its id, the key of the leg, and when the run began and ends. */
export interface First {
  run: Leg;
  began: number;
  ends: number;
}

/** RN3: what a run is made of when its first leg waits. */
export interface Keeping {
  first: First;
  /** What began it: the address or the trigger. */
  source: Id;
  how: "address" | "trigger";
  ran: Omit<Ran, "allowedBy">;
  scope: string;
  params: JsonObject;
  request?: Request;
  trigger?: Trigger;
  /** C3, AG12: in whose name it is written: who asked the request (user or agent with allowed_by); nobody, of a firing. */
  by: ModelAsked | null;
  /** AG8: if an agent began this run via an owner-allowed held call, that agent's id. */
  allowedAgent?: Id;
  /** F4, F6, TR7: whether what began the run would begin it still, asked in the transaction that makes it. */
  still(tx?: KernelReader): boolean | Promise<boolean>;
  /** RN4: of a firing, the trigger's record, written in the transaction that makes the run. */
  also?(tx: WriteTx): void | Promise<void>;
}

/** RN5: why a run could not be kept: there are so many, it is too long, the store has no `runs`, or what began it would begin it no more. */
export type Unkept = "too_many" | "long" | "none" | "gone";

export interface Runs {
  /** RN1: what a first leg is given of its run. */
  first(): First;
  /** RN3, RN5, RN14, AS4: makes the run of a first leg that waits; or says why it cannot be kept. */
  keep(keeping: Keeping, waits: Waits): Promise<Unkept | null>;
  /** A run as this Atom wrote it just now. */
  wrote(atom: Atom): void;
  /** AS4, AS5: advances `Memory` up to the current `kernel.reading` snapshot (multi-Atom read-after-write consistency). */
  sync(tx?: ReadTx): Promise<void>;
  /** AS5: active waiting asks in deterministic order (`until` asc nulls last → `asked_at` asc → `id` asc by bytes). */
  sortedAsks(): readonly Known[];
  /** AC1: lazily-rebuilt bucketed sorted runs (`updated desc, id asc by ASCII bytes`), doc-free. */
  sortedRuns(scope: RunScope, bucket: RunBucket, source?: Id): readonly Known[];
  /** AC3: cooperatively aborts an in-flight leg on this Atom (`{ stop }` or short-circuit while loading) without killing the shared process. */
  abortLocal(id: string): void;
  /** RN16: one look; resolves when the legs it began have ended. */
  look(): Promise<void>;
  /** How many runs this Atom knows of. */
  known(): number;
  /** Resolves once the initial startup sync finishes. */
  ready: Promise<void>;
  /** RN18: no leg is begun after this, and a leg that ends after it writes nothing. */
  stop(): Promise<void>;
}

/** What one transaction about a run left: a leg that was claimed, the run as it was read or written, or what is gone. */
type Seen = { kind: "claimed"; atom: Atom; run: Run; key: string } | { kind: "read"; atom: Atom } | { kind: "gone"; atom: Id; folder: boolean } | null;

class Unkeepable extends Error {
  constructor(readonly why: Unkept) {
    super(why);
  }
}

const isRefused = (error: unknown): boolean => error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.name_taken" || error.code === "atom.not_found");
/** R13: what an atom cannot hold: longer, or nested deeper, than a doc may be. */
export const isTooLarge = (error: unknown): boolean => error instanceof AtomError && error.code === "atom.too_large";
/** Since when a leg is owed: those not tried yet come before those that were. */
const since = (one: Known): number => one.tried ?? one.owed ?? one.until ?? 0;

/**
 * AS4: validates a leg's `ask` against live store state inside the persistence transaction:
 * checks roles exist in `run.roles`, `direct: true` holds for literal targets, no literal
 * target resolves to `user/guest` or `group/unauthenticated`, canonicalizes resolvable
 * `group:<urn>` targets to `group:<id>`, and silently omits `about` if it falls under W14.
 */
async function prepareAsk(kernel: KernelReader, entry: Id, version: string, askText: string, forNames: readonly string[] | undefined): Promise<Ask | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(askText);
  } catch {
    return null;
  }
  const parsed = parseAsk(raw, forNames);
  if (parsed === null) return null;
  const ask = parsed.ask;
  const cfg = await readRunRoles(kernel, entry, version);
  const bounds = await principalBounds(kernel);
  const canonicalOf: string[] = [];
  const seen = new Set<string>();
  for (const target of ask.of) {
    if (target.startsWith("user:")) {
      if (cfg?.direct !== true) return null;
      const suffix = target.slice(5);
      if (bounds.guestId !== null && suffix === bounds.guestId) return null;
      if (!seen.has(target)) {
        seen.add(target);
        canonicalOf.push(target);
      }
    } else if (target.startsWith("group:")) {
      if (cfg?.direct !== true) return null;
      const suffix = target.slice(6);
      if (bounds.unauthId !== null && suffix === bounds.unauthId) return null;
      // Reject if suffix names `group/unauthenticated` by URN too.
      const byUrn = await kernel.byUrn(suffix);
      if (byUrn !== null && bounds.unauthId !== null && byUrn.id === bounds.unauthId) return null;
      const resolvedId = await resolveGroupSuffix(kernel, suffix, bounds);
      const norm = resolvedId !== null ? `group:${resolvedId}` : target;
      if (!seen.has(norm)) {
        seen.add(norm);
        canonicalOf.push(norm);
      }
    } else {
      if (cfg?.roles === undefined || !Object.hasOwn(cfg.roles, target)) return null;
      if (!seen.has(target)) {
        seen.add(target);
        canonicalOf.push(target);
      }
    }
  }
  let about = ask.about;
  if (about !== undefined) {
    const aboutAtom = await kernel.get(about);
    if (aboutAtom !== null && (await (await out(kernel)).ofReach(aboutAtom))) {
      // AS4: silently omit `about` when out of reach under W14 — zero secret-atom existence oracle.
      about = undefined;
    }
  }
  const { about: _dropped, ...rest } = ask;
  return { ...rest, of: canonicalOf, ...(about === undefined ? {} : { about }) };
}

export function openRuns(at: RunsAt): Runs {
  const { kernel } = at;
  const memory = openMemory();
  /** RN11, AC3: the legs this Atom has on their way itself (with claimed revision and cooperative abort handle). */
  const mine = new Map<string, { revision: number; abort: () => void }>();
  /** RN14: of one address or trigger, a tenth of the runs, rounded down, and one at least. */
  const share = Math.max(1, Math.floor(at.most / 10));
  let stopped = false;
  /** RN18: the failure that lasts, said once until a look holds again. */
  let failing: string | null = null;
  /** RN16: where among the runs, and among the folders, the next look goes on asking. */
  let turn = 0;
  let folderAfter: string | undefined;
  /** The id of `runs`: the folder is kept (W17), so it is found once. */
  let root: Id | null = null;
  /** AS4: this Atom's own change-record cursor for `Memory` (decoupled from `triggers/follow.ts`). */
  let position: number | null = null;

  /** RN18: a failure of Atom's own in looking after the runs is logged once for as long as it lasts. */
  function failed(error: unknown): void {
    // ST13: a closed store ends run housekeeping quietly on shutdown.
    if (error instanceof AtomError && error.code === "store.closed") {
      stopped = true;
      return;
    }
    if (error instanceof AtomError && error.code === "store.too_new") {
      stopped = true;
      at.log.error("no run that waits is looked after: the store is of a newer Atom");
      return;
    }
    // What the store could not take in time is tried at the next look.
    if (error instanceof AtomError && error.code === "store.busy") return;
    const line = error instanceof AtomError ? error.message : String(error);
    if (failing === line) return;
    failing = line;
    at.log.error(`looking after the runs failed: ${JSON.stringify(line)}`, error);
  }

  /** RN14: where there are so many, a run that is over is removed for the new one: the one over longest that this Atom knows, asked again here that it is over for a minute. */
  async function room(tx: WriteTx, folder: Atom, source: Id, now: number, removed: Id[]): Promise<void> {
    for (const of of [source, null]) {
      const full = of === null ? await tx.ofTypeAtLeast(RUN, at.most) : await tx.childrenOfTypeAtLeast(folder.id, RUN, share);
      if (!full) continue;
      let made = false;
      for (const one of memory.overBy(now - KEPT_AT_LEAST_MS, of)) {
        if (removed.includes(one.atom)) continue;
        const found = await runOf(tx, one.id);
        const run = found === null ? null : runIn(found.run);
        // Gone already, or not over so long as the store has it: the next that this Atom knows.
        if (found === null || run === null || !isOver(run.state) || run.over === undefined || run.over > now - KEPT_AT_LEAST_MS) continue;
        await tx.remove(found.run.id);
        removed.push(found.run.id);
        made = true;
        break;
      }
      if (!made) throw new Unkeepable("too_many");
    }
  }

  async function keep(keeping: Keeping, waits: Waits): Promise<Unkept | null> {
    const { first, ran } = keeping;
    // RN17: what began it is kept with it, and is so long at most.
    if (Buffer.byteLength(JSON.stringify(keeping.request ?? keeping.trigger ?? null)) > BEGAN_BYTES) return "long";
    const until = waits.until === undefined ? undefined : Date.parse(waits.until);
    // RN2: asked again as it comes: no wait ends after its run.
    if (until !== undefined && until > first.ends) return "long";
    const removed: Id[] = [];
    let made: Atom;
    try {
      made = await kernel.transaction(async tx => {
        const runs = await runsOf(tx);
        if (runs === null) throw new Unkeepable("none");
        // RN3: what RN10 asks of a leg is asked here too: what began it is there, and would begin it still.
        const began = await tx.get(keeping.source);
        // AG12: what an agent wrote last begins no run.
        if (began === null || authorOf(began) === null || !(await keeping.still(tx))) throw new Unkeepable("gone");
        // AS4: verify roles, direct, guest/unauth, and W14 `about` inside the persistence transaction.
        let preparedAsk: Ask | undefined;
        if (waits.ask !== undefined) {
          const prepared = await prepareAsk(tx, ran.entry, ran.version, waits.ask, waits.for);
          if (prepared === null) throw new Unkeepable("gone");
          preparedAsk = prepared;
        }
        const now = at.now();
        // The folder of what began it: read, and made where it is not there, here.
        const folder = (await sourceOf(tx, runs.id, keeping.source)) ?? (await tx.create({ parent_id: runs.id, doc: { name: keeping.source, type: SOURCE } }));
        await room(tx, folder, keeping.source, now, removed);
        const key = digestOf(first.run.key);
        const run: Run = {
          id: first.run.id,
          source: keeping.source,
          how: keeping.how,
          by: authorOf(began)!,
          ...(keeping.allowedAgent === undefined ? {} : { allowed_agent: keeping.allowedAgent }),
          entry: ran.entry,
          version: ran.version,
          digest: ran.digest,
          file: ran.file,
          flow: ran.flow,
          scope: keeping.scope,
          params: keeping.params,
          ...(keeping.trigger === undefined ? { request: keeping.request } : { trigger: keeping.trigger }),
          began: first.began,
          ends: first.ends,
          leg: 1,
          state: "waiting",
          ...(waits.for === undefined ? {} : { for: waits.for }),
          ...(until === undefined ? {} : { until }),
          ...(waits.keep === undefined ? {} : { kept: JSON.parse(waits.keep) as Json }),
          ...(preparedAsk === undefined ? {} : { ask: preparedAsk, asked_at: now, asked: preparedAsk.of }),
          key,
          waited: key,
          again: 0,
        };
        const atom = await tx.create({ parent_id: folder.id, urn: `run/${run.id}`, doc: docOf(run) });
        await keeping.also?.(tx);
        return atom;
      }, keeping.by ?? undefined);
    } catch (error) {
      if (error instanceof Unkeepable) return error.why;
      // RN5, RN17: what the run would hold is more than an atom holds (params nested as deep as a doc may be, with what is kept): it cannot be kept.
      if (isTooLarge(error)) return "long";
      throw error;
    }
    for (const atom of removed) memory.forgetRun(atom);
    memory.put(made);
    return null;
  }

  /** What is run of a run, and whether it may go on still (RN10), asked of the store as it is then. */
  function askedOf(one: Pick<Run, "id" | "source" | "by" | "entry" | "version" | "digest" | "file" | "flow" | "scope">): Asked {
    return {
      digest: one.digest,
      file: one.file,
      scope: one.scope,
      entry: one.entry,
      version: one.version,
      first: { kind: "run", id: one.id },
      still: () => kernel.reading(async tx => (await stops(tx, one)) === null),
    };
  }

  /**
   * One transaction about one run, read as the store has it: what an Atom remembers decides
   * nothing here. A run that is gone, over for a week, past its end, or that may not go on
   * (RN10, RN13, RN14) is seen to; then, where a leg is asked for, RN9 and RN11: a leg that
   * is owed, or was lost, is claimed by writing that it is on its way.
   */
  async function see(id: string, leg: boolean): Promise<Seen> {
    const known = memory.get(id);
    return await kernel.transaction(async tx => {
      const found = await runOf(tx, id);
      if (found === null) return known === undefined ? null : { kind: "gone", atom: known.atom, folder: false };
      const run = runIn(found.run);
      const now = at.now();
      if (isOver(run.state)) {
        // RN14: asked again that it is over so long.
        if (run.over === undefined || now - run.over < KEPT_OVER_MS) return { kind: "read", atom: found.run };
        await tx.remove(found.run.id);
        return { kind: "gone", atom: found.run.id, folder: false };
      }
      const write = (next: Run): Promise<Atom> => tx.update(found.run.id, { doc: docOf(next), expecting: found.run.revision });
      // RN13: a run that is not over at its end is over then; no leg of it is begun after.
      if (run.ends <= now) return { kind: "read", atom: await write(ended(run, "expired", now)) };
      const why = await stops(tx, run);
      // RN14: the runs of an address or a trigger that is gone go with their folder, in one operation.
      if (why === "gone") {
        await tx.remove(found.source.id);
        return { kind: "gone", atom: found.source.id, folder: true };
      }
      if (why !== null) return { kind: "read", atom: await write(ended(run, "nothing", now, { why })) };
      if (!leg) return { kind: "read", atom: found.run };
      let next: Run;
      if (run.state === "waiting") {
        // RN8, AS4: a time ends a wait by itself: the leg is given no message; `ask` and `asked_at` leave while `asked` stays.
        if (run.until === undefined || now < run.until) return { kind: "read", atom: found.run };
        const { message: _message, ...rest } = run;
        next = { ...rest, leg: run.leg + 1, again: 0 };
      } else if (run.state === "owed") {
        // RN12: a leg that could not be run after its claim is tried no sooner than a second later.
        if (run.tried !== undefined && now - run.tried < APART_MS) return { kind: "read", atom: found.run };
        next = run;
      } else {
        // RN11: on its way for longer than a leg may be, and not this Atom's own: lost with its Atom.
        if (mine.has(id) || run.on === undefined || now - run.on <= at.longest) return { kind: "read", atom: found.run };
        if (run.again >= AGAIN_AT_MOST) return { kind: "read", atom: await write(ended(run, "lost", now)) };
        next = { ...run, again: run.again + 1 };
      }
      const key = chance();
      const { for: _for, until: _until, ask: _ask, asked_at: _askedAt, tried: _tried, owed: _owed, ...rest } = next;
      const claimed: Run = { ...rest, state: "running", on: now, key: digestOf(key) };
      return { kind: "claimed", atom: await write(claimed), run: claimed, key };
    });
  }

  /** What this Atom knows of a run is changed only when the transaction about it has held. */
  function held(seen: Seen): void {
    if (seen === null) return;
    if (seen.kind === "gone") {
      if (seen.folder) memory.forgetFolder(seen.atom);
      else memory.forgetRun(seen.atom);
    } else memory.put(seen.atom);
  }

  /** RN12, AS4: what a leg came to is written to the run, where the run is still as the claim left it. */
  async function finish(atom: Atom, run: Run, key: string, outcome: Outcome): Promise<void> {
    // AS4: a leg 2+ wait with `ask` wraps RN10 + role/direct/about verification and the update in one transaction, updating `Memory` strictly after commit.
    if (outcome.kind === "wait" && outcome.ask !== undefined) {
      let updated: Atom | null = null;
      try {
        updated = await kernel.transaction(async tx => {
          const now = at.now();
          const until = outcome.until === undefined ? undefined : Date.parse(outcome.until);
          let next: Run;
          const why = await stops(tx, run);
          if (why === "gone") return null;
          if (why !== null) {
            next = ended(run, "nothing", now, { why });
          } else if (until !== undefined && until > run.ends) {
            next = ended(run, "failed", now);
          } else if (run.leg >= LEGS_AT_MOST) {
            next = ended(run, "failed", now, { why: "legs" });
          } else {
            const prepared = await prepareAsk(tx, run.entry, run.version, outcome.ask!, outcome.for);
            if (prepared === null) {
              next = ended(run, "failed", now);
            } else {
              const { message: _message, on: _on, kept: _kept, ask: _ask, asked_at: _askedAt, asked: _asked, ...rest } = run;
              next = {
                ...rest,
                state: "waiting",
                ...(outcome.for === undefined ? {} : { for: outcome.for }),
                ...(until === undefined ? {} : { until }),
                ...(outcome.keep === undefined ? {} : { kept: JSON.parse(outcome.keep) as Json }),
                ask: prepared,
                asked_at: now,
                asked: prepared.of,
                waited: digestOf(key),
                again: 0,
              };
            }
          }
          try {
            return await tx.update(atom.id, { doc: docOf(next), expecting: atom.revision });
          } catch (error) {
            if (!isTooLarge(error)) throw error;
            return await tx.update(atom.id, { doc: docOf(ended(run, "failed", now)), expecting: atom.revision });
          }
        });
      } catch (error) {
        if (!isRefused(error)) failed(error);
        return;
      }
      if (updated !== null) memory.put(updated);
      return;
    }

    const now = at.now();
    let next: Run;
    switch (outcome.kind) {
      case "wait": {
        const until = outcome.until === undefined ? undefined : Date.parse(outcome.until);
        // RN2: asked again as it comes. RN13: where the 10,000th leg waits, the run is over.
        if (until !== undefined && until > run.ends) next = ended(run, "failed", now);
        else if (run.leg >= LEGS_AT_MOST) next = ended(run, "failed", now, { why: "legs" });
        else {
          // AS4: a later leg's wait without `ask` strips `ask`, `asked_at`, AND `asked` so a prior leg's `asked` never causes 409 during a non-ask wait.
          const { message: _message, on: _on, kept: _kept, ask: _ask, asked_at: _askedAt, asked: _asked, ...rest } = run;
          next = { ...rest, state: "waiting", ...(outcome.for === undefined ? {} : { for: outcome.for }), ...(until === undefined ? {} : { until }), ...(outcome.keep === undefined ? {} : { kept: JSON.parse(outcome.keep) as Json }), waited: digestOf(key), again: 0 };
        }
        break;
      }
      case "value":
        next = Buffer.byteLength(outcome.text) > VALUE_BYTES ? ended(run, "failed", now) : ended(run, "returned", now, { value: JSON.parse(outcome.text) as Json });
        break;
      case "nothing":
        next = ended(run, "returned", now);
        break;
      case "refused":
        next = ended(run, "refused", now, { status: outcome.status, ...(outcome.name === undefined ? {} : { said: outcome.name }) });
        break;
      case "failed":
        next = ended(run, "failed", now);
        break;
      case "timeout":
        next = ended(run, "timeout", now);
        break;
      case "unknown":
      case "unloadable":
        next = ended(run, "unloadable", now);
        break;
      // RN10: asked again when its file had loaded, it may not go on: over, where what began it is there still; else its folder goes at a look.
      case "gone": {
        let why: Awaited<ReturnType<typeof stops>>;
        try {
          why = await kernel.reading(tx => stops(tx, run));
        } catch (error) {
          failed(error);
          return;
        }
        if (why === "gone") return;
        next = why === null ? owedAgain(run, now) : ended(run, "nothing", now, { why });
        break;
      }
      // RN12: it could not be run after all, for want of a place that was there at the claim: owed again, and that is no leg lost.
      case "busy":
      case "files.busy":
      case "files.no_space":
        next = owedAgain(run, now);
        break;
    }
    const write = async (as: Run): Promise<void> => memory.put(await kernel.update(atom.id, { doc: docOf(as), expecting: atom.revision }));
    try {
      try {
        await write(next);
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        // RN12: what it kept or returned is nested deeper than an atom holds: as a value that JSON cannot write, the run has failed.
        await write(ended(run, "failed", now));
      }
    } catch (error) {
      // RN11: taken for lost, ended or removed meanwhile: what the leg came to is thrown away.
      if (!isRefused(error)) failed(error);
    }
  }

  function owedAgain(run: Run, now: number): Run {
    const { on: _on, ...rest } = run;
    return { ...rest, state: "owed", tried: now };
  }

  /** RN1, AS3, AS9: the leg that was claimed is run, in the place taken for it before the claim. */
  async function run(claimed: { atom: Atom; run: Run; key: string }, taken: Taken): Promise<void> {
    const { run } = claimed;
    let outcome: Outcome;
    try {
      const ask = await kernel.reading(tx => askConfigOf(tx, run.entry, run.version));
      const message =
        run.message === undefined
          ? undefined
          : run.message.asked === true
            ? { name: run.message.name, ...(run.message.data === undefined ? {} : { data: run.message.data }), by: run.message.by, asked: true as const }
            : { name: run.message.name, ...(run.message.data === undefined ? {} : { data: run.message.data }) };
      outcome = await taken.run({
        flow: run.flow,
        params: run.params,
        ...(run.trigger === undefined ? { request: run.request } : { trigger: run.trigger }),
        run: {
          id: run.id,
          key: claimed.key,
          leg: run.leg,
          again: run.again,
          ...(run.kept === undefined ? {} : { kept: run.kept }),
          ...(message === undefined ? {} : { message }),
        },
        ends: run.ends,
        ask,
      });
    } catch (error) {
      // F14: a process that cannot be started at all is a failure of Atom's own: logged, and the leg it struck failed.
      failed(error);
      outcome = { kind: "failed" };
    }
    const active = mine.get(run.id);
    if (active?.revision === claimed.atom.revision) mine.delete(run.id);
    // RN18: a leg that ends after Atom was told to stop writes nothing: it is lost, and begun again by an Atom that is there.
    if (stopped) return;
    await finish(claimed.atom, run, claimed.key, outcome);
  }

  /**
   * RN9: a place is taken before the claim, and given back where the claim did not hold; a leg whose file has no place is not
   * claimed, and nothing is written of it (`null`). Else the store was asked: the leg that was claimed, on its way; or `"seen"`,
   * where none was.
   */
  async function begin(one: Known): Promise<{ leg: Promise<void> } | "seen" | null> {
    // RN11: a leg lost for the last time is not begun: saying so needs no place.
    const last = one.state === "running" && one.again >= AGAIN_AT_MOST;
    const taken = last ? null : await at.flows.take(askedOf(one));
    // RN10: where it may not go on, the store says so, in the transaction below.
    if (taken !== null && "kind" in taken && taken.kind !== "gone") return null;
    const place = taken !== null && !("kind" in taken) ? taken : null;
    let seen: Seen;
    try {
      seen = await see(one.id, true);
    } catch (error) {
      place?.back();
      // Another Atom wrote the run meanwhile: nothing is run.
      if (isRefused(error)) return "seen";
      throw error;
    }
    held(seen);
    if (seen === null || seen.kind !== "claimed") {
      place?.back();
      return "seen";
    }
    if (place === null) {
      // It may go on after all, and has no place: owed again.
      await finish(seen.atom, seen.run, seen.key, { kind: "busy" });
      return "seen";
    }
    mine.set(one.id, { revision: seen.atom.revision, abort: () => place.abort() });
    return { leg: run(seen, place) };
  }

  /** One run seen to without a leg: ended, removed, or read anew. */
  async function tend(id: string): Promise<void> {
    try {
      held(await see(id, false));
    } catch (error) {
      if (!isRefused(error)) throw error;
    }
  }

  /** RN16, AS4: the runs as the store has them, read a page at a time (skipping non-`run.source` folders such as `run.entry`). */
  async function anew(tx: KernelReader): Promise<void> {
    memory.clear();
    const runs = await runsOf(tx);
    if (runs === null) return;
    root = runs.id;
    for (let after: string | undefined; ; ) {
      const names = await tx.namesOfChildren(runs.id, PAGE, after);
      for (const name of names) {
        const folder = await sourceOf(tx, runs.id, name);
        if (folder === null) continue;
        for (let next: string | undefined; ; ) {
          const page = await tx.children(folder.id, { limit: PAGE, ...(next === undefined ? {} : { after: next }) });
          for (const atom of page.atoms) if (atom.type === RUN) memory.put(atom);
          if (page.next === null) break;
          next = page.next;
        }
      }
      if (names.length < PAGE) break;
      after = names.at(-1);
    }
  }

  /** RN16, AS4: a change met by `sync()`: of a run, read anew where this Atom did not write it itself; a run or `run.source` that went is forgotten. */
  async function change(tx: KernelReader, entry: Change): Promise<void> {
    root ??= (await runsOf(tx))?.id ?? null;
    if (root === null || !entry.path.includes(root)) return;
    if (entry.kind === "removed") {
      // AS4: guard forget to `RUN` (O(1)) / `SOURCE` (folder scan) so removing `run.roles`, `run.entry`, or already-forgotten runs never scans `Memory`.
      if (entry.type === RUN) memory.forgetRun(entry.id);
      else if (entry.type === SOURCE) memory.forgetFolder(entry.id);
      return;
    }
    if (entry.type !== RUN) return;
    const known = memory.at(entry.id);
    if (known !== undefined && known.revision >= entry.revision) return;
    const atom = await tx.get(entry.id);
    if (atom !== null && atom.type === RUN) memory.put(atom);
  }

  /** AC3: reconciles locally running legs against `Memory` after every `sync()` (including `anew()` and `SOURCE` removal) for cross-Atom cancel propagation. */
  function reconcileMine(): void {
    for (const [id, active] of mine) {
      const known = memory.get(id);
      if (known === undefined || isOver(known.state) || known.revision !== active.revision) {
        active.abort();
      }
    }
  }

  async function syncWith(tx: ReadTx): Promise<void> {
    const folder = await runsOf(tx);
    if (folder === null) {
      memory.clear();
      position = null;
      root = null;
      reconcileMine();
      return;
    }
    root = folder.id;
    let page = await tx.changes(position ?? Number.MAX_SAFE_INTEGER, PAGE);
    if (position === null || page.missed || page.last - position > SYNC_CHANGES_AT_MOST) {
      await anew(tx);
      position = page.last;
      reconcileMine();
      return;
    }
    while (position < page.last) {
      for (const entry of page.changes) {
        await change(tx, entry);
        position = entry.number;
      }
      if (page.changes.length < PAGE || position >= page.last) break;
      page = await tx.changes(position, PAGE);
    }
    reconcileMine();
  }

  /**
   * AS4, AS5, AC3: advances `Memory` to the exact `page.last` of the caller's `kernel.reading`
   * snapshot (decoupled from `triggers/follow.ts`, so multi-Atom reads see writes immediately
   * and work even on stores without `triggers`/`firings`) and reconciles `mine` for cross-Atom aborts.
   */
  async function sync(tx?: ReadTx): Promise<void> {
    if (tx !== undefined) {
      await syncWith(tx);
      return;
    }
    await kernel.reading(syncWith);
  }

  /** RN14, RN16, AS3: ten folders at a look, in turn: a `run.source` or `run.entry` whose address, trigger, or entry is gone is removed. */
  async function folders(runs: Atom): Promise<void> {
    const names = await kernel.namesOfChildren(runs.id, FOLDERS_AT_A_LOOK, folderAfter);
    folderAfter = names.length < FOLDERS_AT_A_LOOK ? undefined : names.at(-1);
    for (const name of names) {
      if (stopped) return;
      if ((await kernel.get(name)) !== null) continue;
      const gone = await kernel.transaction(async tx => {
        const folder = await tx.child(runs.id, name);
        if (folder === null || (folder.type !== SOURCE && folder.type !== RUN_ENTRY) || (await tx.get(name)) !== null) return null;
        await tx.remove(folder.id);
        return folder.type === SOURCE ? folder.id : null;
      });
      if (gone !== null) memory.forgetFolder(gone);
    }
  }

  const runs: Runs = {
    first() {
      const began = at.now();
      return { run: { id: chance(), key: chance(), leg: 1, again: 0 }, began, ends: began + at.days * DAY_MS };
    },
    async keep(keeping, waits) {
      const res = await keep(keeping, waits);
      if (res === null) scheduleRunLook(0);
      return res;
    },
    wrote: atom => {
      memory.put(atom);
      scheduleRunLook(0);
    },
    sync,
    sortedAsks: () => memory.sortedAsks(),
    sortedRuns: (scope, bucket, source) => memory.sortedRuns(scope, bucket, source),
    abortLocal: id => {
      mine.get(id)?.abort();
    },
    async look() {
      if (stopped) return;
      const legs: Promise<void>[] = [];
      try {
        const folder = await runsOf(kernel);
        // RN19: a store without `runs` keeps none, and nothing is looked after.
        if (folder === null) {
          memory.clear();
          position = null;
          root = null;
          return;
        }
        if (at.follow) await at.follow();
        else await sync();
        const now = at.now();
        const all = memory.all();
        // RN8, RN9: the legs that are owed, those owed longest first; one whose file has no place is passed over.
        let begun = 0;
        let skippedBusy = false;
        for (const one of all.filter(one => owes(one, now) && (one.tried === undefined || now - one.tried >= APART_MS)).sort((a, b) => since(a) - since(b))) {
          if (begun >= AT_A_LOOK || stopped) break;
          const started = await begin(one);
          if (started === null) {
            skippedBusy = true;
            continue;
          }
          if (started !== "seen") legs.push(started.leg);
          begun++;
        }
        // RN11: the legs that were lost: counted as the owed ones are, so that those whose file has no place hold back no others.
        let lost = 0;
        for (const one of all.filter(one => one.state === "running" && !mine.has(one.id) && one.on !== undefined && now - one.on > at.longest)) {
          if (lost >= AT_A_LOOK || stopped) break;
          const started = await begin(one);
          if (started === null) {
            skippedBusy = true;
            continue;
          }
          if (started !== "seen") legs.push(started.leg);
          lost++;
        }
        // RN13: the runs past their end. RN14: those that were over for a week.
        for (const one of all.filter(one => !isOver(one.state) && one.ends <= now).slice(0, AT_A_LOOK)) {
          if (stopped) break;
          await tend(one.id);
        }
        for (const one of all.filter(one => isOver(one.state) && one.over !== undefined && now - one.over >= KEPT_OVER_MS).slice(0, AT_A_LOOK)) {
          if (stopped) break;
          await tend(one.id);
        }
        // RN16: and of a hundred of the runs that are not over, in turn, what RN10 asks of a leg.
        const live = all.filter(one => !isOver(one.state));
        if (live.length > 0 && !stopped) {
          turn %= live.length;
          const asked = [...live.slice(turn), ...live.slice(0, turn)].slice(0, AT_A_LOOK);
          turn += AT_A_LOOK;
          // Asked in one reading; the store is written only for a run that may not go on, in a transaction that asks again.
          const stopping = await kernel.reading(async tx => {
            const list: Known[] = [];
            for (const one of asked) if ((await stops(tx, one)) !== null) list.push(one);
            return list;
          });
          for (const one of stopping) {
            if (stopped) break;
            await tend(one.id);
          }
        }
        if (!stopped) await folders(folder);
        failing = null;
        lastLookBackoff = skippedBusy;
      } catch (error) {
        lastLookBackoff = true;
        failed(error);
      }
      await Promise.all(legs);
    },
    known: () => memory.all().length,
    ready: Promise.resolve(),
    async stop() {
      stopped = true;
      unsubCommit?.();
      if (looking !== null) {
        clearTimeout(looking);
        looking = null;
        lookingAt = null;
      }
      if (lookingInterval !== null) {
        clearInterval(lookingInterval);
        lookingInterval = null;
      }
      await Promise.allSettled([inFlightSync, inFlightLook].filter((p): p is Promise<void> => p !== null));
    },
  };

  // DI14: event-driven when no explicit test interval is supplied — hold ZERO timers when `memory`
  // holds no runs; wake on `keep()`/`wrote()`/relevant commits and sleep until next run deadline.
  const eventDriven = at.lookMs === undefined;
  let looking: ReturnType<typeof setTimeout> | null = null;
  let lookingAt: number | null = null;
  let lookingInterval: ReturnType<typeof setInterval> | null = null;
  let unsubCommit: (() => void) | null = null;
  let lastLookBackoff = false;
  let busy = false;
  let pendingTick = false;
  let inFlightSync: Promise<void> | null = null;
  let inFlightLook: Promise<void> | null = null;

  const tick = () => {
    if (stopped) return;
    if (busy) {
      pendingTick = true;
      return;
    }
    busy = true;
    pendingTick = false;
    const p = runs
      .look()
      .catch(failed)
      .finally(() => {
        if (inFlightLook === p) inFlightLook = null;
        busy = false;
        if (!stopped && eventDriven) {
          if (pendingTick) {
            pendingTick = false;
            scheduleRunLook(0);
          } else {
            scheduleRunLook();
          }
        }
      });
    inFlightLook = p;
  };

  const nextRunDelay = (): number | null => {
    const all = memory.all();
    if (all.length === 0) return null;
    if (lastLookBackoff) return LOOK_MS;
    const now = at.now();
    let liveCount = 0;
    let earliest = Infinity;
    for (const one of all) {
      if (owes(one, now)) {
        liveCount++;
        const retryAt = one.tried === undefined ? now : one.tried + APART_MS;
        earliest = Math.min(earliest, Math.max(10, retryAt - now));
      } else if (!isOver(one.state)) {
        liveCount++;
        if (one.state === "running") {
          const lostAt = (one.on ?? now) + at.longest;
          earliest = Math.min(earliest, Math.max(LOOK_MS, lostAt - now));
        }
        if (one.until !== undefined) earliest = Math.min(earliest, Math.max(10, one.until - now));
        earliest = Math.min(earliest, Math.max(10, one.ends - now));
      } else if (one.over !== undefined) {
        earliest = Math.min(earliest, Math.max(10, one.over + KEPT_OVER_MS - now));
      }
    }
    if (!Number.isFinite(earliest)) return null;
    // RN16: keep 1s sweep cadence when > AT_A_LOOK live runs exist; otherwise cap sleep at 60s.
    const cap = liveCount > AT_A_LOOK ? LOOK_MS : 60_000;
    return Math.max(10, Math.min(earliest, cap));
  };

  const scheduleRunLook = (delayOverride?: number) => {
    if (stopped || !eventDriven) return;
    const rawDelay = delayOverride !== undefined ? delayOverride : nextRunDelay();
    if (rawDelay === null) {
      if (looking !== null) {
        clearTimeout(looking);
        looking = null;
        lookingAt = null;
      }
      return;
    }
    const delay = Math.max(10, rawDelay);
    const targetAt = Date.now() + delay;
    // Never postpone an already-scheduled earlier timer (prevents starvation under sustained commits).
    if (looking !== null && lookingAt !== null && targetAt >= lookingAt) return;
    if (looking !== null) {
      clearTimeout(looking);
      looking = null;
      lookingAt = null;
    }
    lookingAt = targetAt;
    looking = setTimeout(() => {
      looking = null;
      lookingAt = null;
      tick();
    }, delay);
    looking.unref();
  };

  // AS4, RN16: initialize `Memory` once at Atom startup (inside one reading) so the first request never pays a cold full scan.
  const initialSync = sync()
    .then(() => {
      if (!stopped && eventDriven) scheduleRunLook();
    })
    .catch(failed)
    .finally(() => {
      if (inFlightSync === initialSync) inFlightSync = null;
    });
  inFlightSync = initialSync;
  runs.ready = initialSync;

  if (eventDriven) {
    unsubCommit = kernel.onCommit(paths => {
      if (stopped) return;
      // Only wake when commits touch `runs` (or when live runs exist that might be invalidated by a revocation/removal).
      const runsRoot = root;
      const touchesRuns = runsRoot !== null && paths.some(p => p.split("/")[0] === runsRoot);
      if (touchesRuns || memory.all().length > 0) scheduleRunLook(50);
    });
  } else {
    lookingInterval = setInterval(tick, at.lookMs);
    lookingInterval.unref();
  }
  return runs;
}

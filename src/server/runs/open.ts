// RN3, RN5, RN8 to RN14, RN16, RN18: the runs that wait, as an Atom looks after them. A run
// is made when a first leg waits; after that every Atom on the store knows of it, by the
// record of changes, and at each look begins the legs that are owed, takes the legs that
// were lost, ends the runs past their end, removes those that were over for a week, and asks
// of a hundred of them whether they may go on. What is begun is decided in the store: a leg
// is claimed in one transaction that reads the run as the store has it, before anything is
// run. Looking after the runs has no request behind it, and stops as Atom does.

import { AtomError, type Atom, type Change, type Id, type Json, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asked, Flows, Leg, Outcome, Taken, Waits } from "../flows/pool";
import type { Ran } from "../gateway/flow";
import type { Log } from "../serve";
import { stops } from "./goes";
import { openMemory, type Known } from "./memory";
import { chance, digestOf, RUN, runOf, runsOf, SOURCE, sourceOf } from "./places";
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

export interface RunsAt {
  kernel: Kernel;
  flows: Flows;
  log: Log;
  now(): number;
  /** RN14: how many runs are kept at most (`ATOM_RUNS`). */
  most: number;
  /** RN13: how many days a run lives at most (`ATOM_RUN_DAYS`). */
  days: number;
  /** RN11: how long a leg may be on its way at most, in milliseconds: one that is longer was lost. */
  longest: number;
  /** RN16: the following of the record of changes is brought up to now; what it meets under `runs` is `heard`. */
  follow(): void;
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
  ran: Ran;
  scope: string;
  params: JsonObject;
  request?: Request;
  trigger?: Trigger;
  /** C3: in whose name it is written: who asked the request; nobody, of a firing. */
  by: Id | null;
  /** F4, F6, TR7: whether what began the run would begin it still, asked in the transaction that makes it. */
  still(): boolean;
  /** RN4: of a firing, the trigger's record, written in the transaction that makes the run. */
  also?(): void;
}

/** RN5: why a run could not be kept: there are so many, it is too long, the store has no `runs`, or what began it would begin it no more. */
export type Unkept = "too_many" | "long" | "none" | "gone";

export interface Runs {
  /** RN1: what a first leg is given of its run. */
  first(): First;
  /** RN3, RN5, RN14: makes the run of a first leg that waits; or says why it cannot be kept. */
  keep(keeping: Keeping, waits: Waits): Unkept | null;
  /** A run as this Atom wrote it just now. */
  wrote(atom: Atom): void;
  /** RN16: what the following of the record of changes met, and that it begins anew. */
  heard: { change(change: Change): void; anew(): void };
  /** RN16: one look; resolves when the legs it began have ended. */
  look(): Promise<void>;
  /** How many runs this Atom knows of. */
  known(): number;
  /** RN18: no leg is begun after this, and a leg that ends after it writes nothing. */
  stop(): void;
}

/** What one transaction about a run left: a leg that was claimed, the run as it was read or written, or what is gone. */
type Seen = { kind: "claimed"; atom: Atom; run: Run; key: string } | { kind: "read"; atom: Atom } | { kind: "gone"; atom: Id } | null;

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

export function openRuns(at: RunsAt): Runs {
  const { kernel } = at;
  const memory = openMemory();
  /** RN11: the legs this Atom has on their way itself: it does not take them for lost. */
  const mine = new Set<string>();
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

  /** RN18: a failure of Atom's own in looking after the runs is logged once for as long as it lasts. */
  function failed(error: unknown): void {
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
  function room(folder: Atom, source: Id, now: number, removed: Id[]): void {
    for (const of of [source, null]) {
      const full = of === null ? kernel.ofTypeAtLeast(RUN, at.most) : kernel.childrenOfTypeAtLeast(folder.id, RUN, share);
      if (!full) continue;
      let made = false;
      for (const one of memory.overBy(now - KEPT_AT_LEAST_MS, of)) {
        if (removed.includes(one.atom)) continue;
        const found = runOf(kernel, one.id);
        const run = found === null ? null : runIn(found.run);
        // Gone already, or not over so long as the store has it: the next that this Atom knows.
        if (found === null || run === null || !isOver(run.state) || run.over === undefined || run.over > now - KEPT_AT_LEAST_MS) continue;
        kernel.remove(found.run.id);
        removed.push(found.run.id);
        made = true;
        break;
      }
      if (!made) throw new Unkeepable("too_many");
    }
  }

  function keep(keeping: Keeping, waits: Waits): Unkept | null {
    const { first, ran } = keeping;
    // RN17: what began it is kept with it, and is so long at most.
    if (Buffer.byteLength(JSON.stringify(keeping.request ?? keeping.trigger ?? null)) > BEGAN_BYTES) return "long";
    const until = waits.until === undefined ? undefined : Date.parse(waits.until);
    // RN2: asked again as it comes: no wait ends after its run.
    if (until !== undefined && until > first.ends) return "long";
    const removed: Id[] = [];
    let made: Atom;
    try {
      made = kernel.transaction(() => {
        const runs = runsOf(kernel);
        if (runs === null) throw new Unkeepable("none");
        // RN3: what RN10 asks of a leg is asked here too: what began it is there, and would begin it still.
        const began = kernel.get(keeping.source);
        if (began === null || began.updated_by === null || !keeping.still()) throw new Unkeepable("gone");
        const now = at.now();
        // The folder of what began it: read, and made where it is not there, here.
        const folder = sourceOf(kernel, runs.id, keeping.source) ?? kernel.create({ parent_id: runs.id, doc: { name: keeping.source, type: SOURCE } });
        room(folder, keeping.source, now, removed);
        const key = digestOf(first.run.key);
        const run: Run = {
          id: first.run.id,
          source: keeping.source,
          how: keeping.how,
          by: began.updated_by,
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
          key,
          waited: key,
          again: 0,
        };
        const atom = kernel.create({ parent_id: folder.id, urn: `run/${run.id}`, doc: docOf(run) });
        keeping.also?.();
        return atom;
      }, keeping.by ?? undefined);
    } catch (error) {
      if (error instanceof Unkeepable) return error.why;
      // RN5, RN17: what the run would hold is more than an atom holds (params nested as deep as a doc may be, with what is kept): it cannot be kept.
      if (isTooLarge(error)) return "long";
      throw error;
    }
    for (const atom of removed) memory.forget(atom);
    memory.put(made);
    return null;
  }

  /** What is run of a run, and whether it may go on still (RN10), asked of the store as it is then. */
  function askedOf(one: Pick<Run, "source" | "by" | "entry" | "version" | "digest" | "file" | "flow" | "scope">): Asked {
    return { digest: one.digest, file: one.file, scope: one.scope, entry: one.entry, version: one.version, still: () => kernel.reading(() => stops(kernel, one) === null) };
  }

  /**
   * One transaction about one run, read as the store has it: what an Atom remembers decides
   * nothing here. A run that is gone, over for a week, past its end, or that may not go on
   * (RN10, RN13, RN14) is seen to; then, where a leg is asked for, RN9 and RN11: a leg that
   * is owed, or was lost, is claimed by writing that it is on its way.
   */
  function see(id: string, leg: boolean): Seen {
    const known = memory.get(id);
    return kernel.transaction(() => {
      const found = runOf(kernel, id);
      if (found === null) return known === undefined ? null : { kind: "gone", atom: known.atom };
      const run = runIn(found.run);
      const now = at.now();
      if (isOver(run.state)) {
        // RN14: asked again that it is over so long.
        if (run.over === undefined || now - run.over < KEPT_OVER_MS) return { kind: "read", atom: found.run };
        kernel.remove(found.run.id);
        return { kind: "gone", atom: found.run.id };
      }
      const write = (next: Run): Atom => kernel.update(found.run.id, { doc: docOf(next), expecting: found.run.revision });
      // RN13: a run that is not over at its end is over then; no leg of it is begun after.
      if (run.ends <= now) return { kind: "read", atom: write(ended(run, "expired", now)) };
      const why = stops(kernel, run);
      // RN14: the runs of an address or a trigger that is gone go with their folder, in one operation.
      if (why === "gone") {
        kernel.remove(found.source.id);
        return { kind: "gone", atom: found.source.id };
      }
      if (why !== null) return { kind: "read", atom: write(ended(run, "nothing", now, { why })) };
      if (!leg) return { kind: "read", atom: found.run };
      let next: Run;
      if (run.state === "waiting") {
        // RN8: a time ends a wait by itself: the leg is given no message.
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
        if (run.again >= AGAIN_AT_MOST) return { kind: "read", atom: write(ended(run, "lost", now)) };
        next = { ...run, again: run.again + 1 };
      }
      const key = chance();
      const { for: _for, until: _until, tried: _tried, owed: _owed, ...rest } = next;
      const claimed: Run = { ...rest, state: "running", on: now, key: digestOf(key) };
      return { kind: "claimed", atom: write(claimed), run: claimed, key };
    });
  }

  /** What this Atom knows of a run is changed only when the transaction about it has held. */
  function held(seen: Seen): void {
    if (seen === null) return;
    if (seen.kind === "gone") memory.forget(seen.atom);
    else memory.put(seen.atom);
  }

  /** RN12: what a leg came to is written to the run, where the run is still as the claim left it. */
  function finish(atom: Atom, run: Run, key: string, outcome: Outcome): void {
    const now = at.now();
    let next: Run | null;
    switch (outcome.kind) {
      case "wait": {
        const until = outcome.until === undefined ? undefined : Date.parse(outcome.until);
        // RN2: asked again as it comes. RN13: where the 10,000th leg waits, the run is over.
        if (until !== undefined && until > run.ends) next = ended(run, "failed", now);
        else if (run.leg >= LEGS_AT_MOST) next = ended(run, "failed", now, { why: "legs" });
        else {
          // What it waits for and what it keeps take the place of what the run had; its key is that of the run's last wait.
          const { message: _message, on: _on, kept: _kept, ...rest } = run;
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
        const why = kernel.reading(() => stops(kernel, run));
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
    const write = (as: Run): void => memory.put(kernel.update(atom.id, { doc: docOf(as), expecting: atom.revision }));
    try {
      try {
        write(next);
      } catch (error) {
        if (!isTooLarge(error)) throw error;
        // RN12: what it kept or returned is nested deeper than an atom holds: as a value that JSON cannot write, the run has failed.
        write(ended(run, "failed", now));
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

  /** RN1: the leg that was claimed is run, in the place taken for it before the claim. */
  async function run(claimed: { atom: Atom; run: Run; key: string }, taken: Taken): Promise<void> {
    const { run } = claimed;
    let outcome: Outcome;
    try {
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
          ...(run.message === undefined ? {} : { message: { name: run.message.name, ...(run.message.data === undefined ? {} : { data: run.message.data }) } }),
        },
        ends: run.ends,
      });
    } catch (error) {
      // F14: a process that cannot be started at all is a failure of Atom's own: logged, and the leg it struck failed.
      failed(error);
      outcome = { kind: "failed" };
    }
    mine.delete(run.id);
    // RN18: a leg that ends after Atom was told to stop writes nothing: it is lost, and begun again by an Atom that is there.
    if (stopped) return;
    finish(claimed.atom, run, claimed.key, outcome);
  }

  /**
   * RN9: a place is taken before the claim, and given back where the claim did not hold; a leg whose file has no place is not
   * claimed, and nothing is written of it (`null`). Else the store was asked: the leg that was claimed, on its way; or `"seen"`,
   * where none was.
   */
  function begin(one: Known): Promise<void> | "seen" | null {
    // RN11: a leg lost for the last time is not begun: saying so needs no place.
    const last = one.state === "running" && one.again >= AGAIN_AT_MOST;
    const taken = last ? null : at.flows.take(askedOf(one));
    // RN10: where it may not go on, the store says so, in the transaction below.
    if (taken !== null && "kind" in taken && taken.kind !== "gone") return null;
    const place = taken !== null && !("kind" in taken) ? taken : null;
    let seen: Seen;
    try {
      seen = see(one.id, true);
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
      finish(seen.atom, seen.run, seen.key, { kind: "busy" });
      return "seen";
    }
    mine.add(one.id);
    return run(seen, place);
  }

  /** One run seen to without a leg: ended, removed, or read anew. */
  function tend(id: string): void {
    try {
      held(see(id, false));
    } catch (error) {
      if (!isRefused(error)) throw error;
    }
  }

  /** RN16: the runs as the store has them, read a page at a time. */
  function anew(): void {
    memory.clear();
    const runs = runsOf(kernel);
    if (runs === null) return;
    for (let after: string | undefined; ; ) {
      const names = kernel.namesOfChildren(runs.id, PAGE, after);
      for (const name of names) {
        const folder = sourceOf(kernel, runs.id, name);
        if (folder === null) continue;
        for (let next: string | undefined; ; ) {
          const page = kernel.children(folder.id, { limit: PAGE, ...(next === undefined ? {} : { after: next }) });
          for (const atom of page.atoms) if (atom.type === RUN) memory.put(atom);
          if (page.next === null) break;
          next = page.next;
        }
      }
      if (names.length < PAGE) break;
      after = names.at(-1);
    }
  }

  /** RN16: a change that the following met: of a run, it is read anew, where this Atom did not write it itself; a run or a folder that went is forgotten. */
  function change(change: Change): void {
    root ??= runsOf(kernel)?.id ?? null;
    if (root === null || !change.path.includes(root)) return;
    if (change.kind === "removed") {
      memory.forget(change.id);
      return;
    }
    if (change.type !== RUN) return;
    const known = memory.at(change.id);
    if (known !== undefined && known.revision >= change.revision) return;
    const atom = kernel.get(change.id);
    if (atom !== null && atom.type === RUN) memory.put(atom);
  }

  /** RN14, RN16: ten folders at a look, in turn: one whose address or trigger is gone is removed, with the runs in it. */
  function folders(runs: Atom): void {
    const names = kernel.namesOfChildren(runs.id, FOLDERS_AT_A_LOOK, folderAfter);
    folderAfter = names.length < FOLDERS_AT_A_LOOK ? undefined : names.at(-1);
    for (const name of names) {
      if (kernel.get(name) !== null) continue;
      const gone = kernel.transaction(() => {
        const folder = sourceOf(kernel, runs.id, name);
        if (folder === null || kernel.get(name) !== null) return null;
        kernel.remove(folder.id);
        return folder.id;
      });
      if (gone !== null) memory.forget(gone);
    }
  }

  const runs: Runs = {
    first() {
      const began = at.now();
      return { run: { id: chance(), key: chance(), leg: 1, again: 0 }, began, ends: began + at.days * DAY_MS };
    },
    keep,
    wrote: atom => memory.put(atom),
    heard: { change, anew },
    async look() {
      if (stopped) return;
      const legs: Promise<void>[] = [];
      try {
        const folder = runsOf(kernel);
        // RN19: a store without `runs` keeps none, and nothing is looked after.
        if (folder === null) {
          memory.clear();
          return;
        }
        at.follow();
        const now = at.now();
        const all = memory.all();
        // RN8, RN9: the legs that are owed, those owed longest first; one whose file has no place is passed over.
        let begun = 0;
        for (const one of all.filter(one => owes(one, now) && (one.tried === undefined || now - one.tried >= APART_MS)).sort((a, b) => since(a) - since(b))) {
          if (begun >= AT_A_LOOK) break;
          const leg = begin(one);
          if (leg === null) continue;
          if (leg !== "seen") legs.push(leg);
          begun++;
        }
        // RN11: the legs that were lost: counted as the owed ones are, so that those whose file has no place hold back no others.
        let lost = 0;
        for (const one of all.filter(one => one.state === "running" && !mine.has(one.id) && one.on !== undefined && now - one.on > at.longest)) {
          if (lost >= AT_A_LOOK) break;
          const leg = begin(one);
          if (leg === null) continue;
          if (leg !== "seen") legs.push(leg);
          lost++;
        }
        // RN13: the runs past their end. RN14: those that were over for a week.
        for (const one of all.filter(one => !isOver(one.state) && one.ends <= now).slice(0, AT_A_LOOK)) tend(one.id);
        for (const one of all.filter(one => isOver(one.state) && one.over !== undefined && now - one.over >= KEPT_OVER_MS).slice(0, AT_A_LOOK)) tend(one.id);
        // RN16: and of a hundred of the runs that are not over, in turn, what RN10 asks of a leg.
        const live = all.filter(one => !isOver(one.state));
        if (live.length > 0) {
          turn %= live.length;
          const asked = [...live.slice(turn), ...live.slice(0, turn)].slice(0, AT_A_LOOK);
          turn += AT_A_LOOK;
          // Asked in one reading; the store is written only for a run that may not go on, in a transaction that asks again.
          for (const one of kernel.reading(() => asked.filter(one => stops(kernel, one) !== null))) tend(one.id);
        }
        folders(folder);
        failing = null;
      } catch (error) {
        failed(error);
      }
      await Promise.all(legs);
    },
    known: () => memory.all().length,
    stop() {
      stopped = true;
      clearInterval(looking);
    },
  };
  const looking = setInterval(() => void runs.look(), at.lookMs ?? LOOK_MS);
  looking.unref();
  return runs;
}

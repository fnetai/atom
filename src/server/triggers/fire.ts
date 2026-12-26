// TR5 to TR9, TR11 to TR13: firing by a time. Each Atom reads the triggers every ten seconds and looks
// every second whether one of them is due. What is fired is decided in the store, in one
// transaction for all that is due at one look: the trigger is read again as the store has it
// then, and its time is claimed by writing its record, before anything is run. Firing has no
// request behind it: it is the one thing Atom writes of its own accord, and stops as Atom does.

import { AtomError, type Atom, type Id } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter, WriteTx } from "../../kernel/kernel";
import type { Flows } from "../flows/pool";
import { ranBy, type Ran } from "../gateway/flow";
import type { Held } from "../registry/places";
import type { Runs, Unkept } from "../runs/open";
import { askConfigOf } from "../runs/roles";
import type { Log } from "../serve";
import { firingsOf, isTrigger, TRIGGERS_AT_MOST, triggersOf } from "./places";
import { cameOf, docOf, firingOf, historyOf, RECENT_FIRINGS_AT_MOST, recordOf, type Firing, type Why } from "./record";
import { dueBy, nextAfter, saidOf, type ByTime } from "./said";

/** TR5: how often an Atom reads the triggers, and how often it looks whether one is due. */
export const READ_MS = 10_000;
export const LOOK_MS = 1000;

export interface FiringAt {
  kernel: Kernel;
  flows: Flows;
  /** RN3: the runs that wait: a firing whose leg waits is kept as one. */
  runs: Runs;
  log: Log;
  now(): number;
  /** For tests: other times than TR5's. */
  readMs?: number;
  lookMs?: number;
}

export interface Fires {
  /** TR5: the triggers are read anew. */
  read(): Promise<void>;
  /** TR5: what is due now is claimed and fired; resolves when what this look fired has ended. */
  look(): Promise<void>;
  /** Resolves once the initial startup read finishes. */
  ready: Promise<void>;
  /** TR13: no claim is begun after this, and a run that ends after it writes no record. */
  stop(): Promise<void>;
}

/** A time that was claimed, and what is to run for it; or that nothing may. */
interface Claimed {
  trigger: Atom;
  said: ByTime;
  due: number;
  began: number;
  ran: Ran | null;
  /** The record as the claim left it: what a later write of it expects (R12). */
  record: Atom;
  /** Prior firings preserved on this trigger's record. */
  history: Firing[];
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isRefused = (error: unknown): boolean => error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.name_taken" || error.code === "atom.not_found");

export function openFires(at: FiringAt): Fires {
  const { kernel } = at;
  /** The triggers as they were read: by their ids, with when each is due. */
  let read = new Map<Id, Pick<ByTime, "every" | "at">>();
  /** The time of each trigger that this Atom has seen to: claimed, or found to be none of its own to fire. */
  const seen = new Map<Id, number>();
  /** What was said in the log, so that it is said once (TR5, TR6, TR13). */
  const said = new Set<string>();
  let stopped = false;
  /** TR13: the failure that lasts, of reading the triggers, of a look's claims and of starting a run: each said once until what failed holds again. */
  const failing: { read: string | null; look: string | null; run: string | null } = { read: null, look: null, run: null };

  const once = (what: string, line: string): void => {
    if (said.has(what)) return;
    said.add(what);
    at.log.error(line);
  };

  /** TR13: a failure of Atom's own in firing is logged once for as long as it lasts. */
  function failed(error: unknown, of: "read" | "look" | "run"): void {
    // ST13: a closed store ends firing quietly on shutdown.
    if (error instanceof AtomError && error.code === "store.closed") {
      stopped = true;
      return;
    }
    // A store this Atom may not write ends it.
    if (error instanceof AtomError && error.code === "store.too_new") {
      // Said once: nothing is read or claimed after it.
      stopped = true;
      at.log.error("no trigger is fired: the store is of a newer Atom");
      return;
    }
    // TR5: a claim the store could not take in time is tried at the next look.
    if (error instanceof AtomError && error.code === "store.busy") return;
    const line = error instanceof AtomError ? error.message : String(error);
    if (failing[of] === line) return;
    failing[of] = line;
    at.log.error(`firing a trigger failed: ${JSON.stringify(line)}`, error);
  }

  /** TR9: a record whose trigger is no more there is removed, asked again in its own transaction that the trigger is not there. */
  async function tidy(firings: Atom): Promise<void> {
    let after: string | undefined;
    for (;;) {
      if (stopped) return;
      const names = await kernel.namesOfChildren(firings.id, 1000, after);
      for (const name of names) {
        if (stopped) return;
        if ((await kernel.get(name)) !== null) continue;
        try {
          await kernel.transaction(async tx => {
            const record = await recordOf(tx, firings.id, name);
            if (record !== null && (await tx.get(name)) === null) await tx.remove(record.id);
          });
        } catch (error) {
          // Another Atom removed it first.
          if (!isRefused(error)) throw error;
        }
      }
      if (names.length < 1000) break;
      after = names.at(-1);
    }
  }

  /**
   * TR5 to TR7, in the transaction of a look: the trigger as the store has it now; its time,
   * the latest that is not after now; fired where it is on, was last written before that
   * time, and its record says no later or equal time. Then what may run is asked (F1, F4),
   * and the time is claimed by writing the record as a change that expects the one before
   * (R12): refused, another Atom fired it.
   */
  async function claim(tx: WriteTx, firings: Atom, root: Atom, id: Id, now: number, held: Map<Id, Held>): Promise<Claimed | null> {
    const trigger = await tx.get(id);
    if (trigger === null || trigger.parent_id !== root.id || !(await isTrigger(tx, trigger.type))) return null;
    const says = saidOf(trigger.doc);
    // TR15: one that says a place is fired by what changes there (`follow.ts`), not by a time.
    if (says === null || says.on !== undefined) return null;
    const due = dueBy(says, now);
    seen.set(id, due);
    if (says.off) return null;
    const period = says.every * 1000;
    // TR6: a trigger begins when it is written: one written in the very moment of its time is not before it.
    const written = Date.parse(trigger.updated_at);
    if (!(written < due)) {
      if (written > now + period) once(`written ${id}`, `the trigger ${id} says it was written after now, by more than its period: it fires nothing until this clock has passed that time`);
      return null;
    }
    const record = await recordOf(tx, firings.id, id);
    const last = firingOf(record);
    if (last !== null && last.due >= due) {
      // TR5: a record is never moved back: clocks that disagree stop a trigger, and say so.
      if (last.due > now + period) once(`ahead ${id}`, `the trigger ${id} was fired for a time that is more than its period after now: another clock's; it fires nothing here until this clock has passed that time`);
      return null;
    }
    // TR12: an entry that several of the triggers of this look name is read once.
    const ran = await ranBy(tx, trigger, says, held);
    const nothing = "nothing" in ran ? ran.nothing : null;
    // TR5, TR6: it fires by this clock again: what was said of its waiting may be said anew.
    said.delete(`written ${id}`);
    said.delete(`ahead ${id}`);
    const firing: Firing = nothing === null ? { due, began: now, took: null, came: "running" } : { due, began: now, took: 0, came: "nothing", why: nothing };
    const prevHistory = historyOf(record);
    const nextHistory = last !== null ? [last, ...prevHistory].slice(0, RECENT_FIRINGS_AT_MOST - 1) : prevHistory;
    let kept: Atom;
    try {
      // Alone among the claims of this look: refused, it is undone alone.
      kept = await tx.transaction(async inner =>
        record === null
          ? await inner.create({ parent_id: firings.id, doc: docOf(id, firing, nextHistory) })
          : await inner.update(record.id, { doc: docOf(id, firing, nextHistory), expecting: record.revision }),
      );
    } catch (error) {
      if (isRefused(error)) return null;
      throw error;
    }
    return { trigger, said: says, due, began: now, ran: nothing === null ? (ran as Ran) : null, record: kept, history: nextHistory };
  }

  /** TR9: what the run came to is written where the record is still as the claim left it; else it is another firing's, or gone. RN4: of a leg that waits, `within` the transaction that makes its run. */
  async function ended(claimed: Claimed, firing: Firing, within?: (write: (tx: WriteTx) => Promise<void>) => Promise<void>): Promise<void> {
    if (stopped) return;
    const write = async (tx: KernelWriter): Promise<void> => {
      await tx.update(claimed.record.id, { doc: docOf(claimed.trigger.id, firing, claimed.history), expecting: claimed.record.revision });
    };
    try {
      if (within === undefined) await write(kernel);
      else await within(write);
    } catch (error) {
      if (!isRefused(error)) failed(error, "run");
    }
  }

  /** TR7, TR8: the run of a time that was claimed. */
  async function fire(claimed: Claimed): Promise<void> {
    const { trigger, said: says, due, ran } = claimed;
    if (ran === null) return;
    let why: Why = "trigger";
    /** TR7: asked again before a process is started and once the file loaded: of the trigger too. */
    const checkStill = async (tx: KernelReader): Promise<boolean> => {
      why = "trigger";
      const now = await tx.get(trigger.id);
      // No more there, off, or changed since the claim (R12).
      if (now === null || now.revision !== trigger.revision) return false;
      const again = await ranBy(tx, now, says);
      if ("nothing" in again) {
        why = again.nothing;
        return false;
      }
      // Another version, or another file of it, than the one that was claimed for: its version runs no more as it was.
      why = "version";
      return (["digest", "file", "flow", "version", "entry"] as const).every(key => again[key] === ran[key]);
    };
    const still = (tx?: KernelReader): Promise<boolean> => (tx !== undefined ? checkStill(tx) : kernel.reading(checkStill));
    let firing: Firing;
    try {
      // RN1, AS3: a firing is the first leg of a run.
      const first = at.runs.first();
      const ask = await kernel.reading(tx => askConfigOf(tx, ran.entry, ran.version));
      const given = { id: trigger.id, name: trigger.name, due: iso(due) };
      const outcome = await at.flows.run(
        {
          digest: ran.digest,
          file: ran.file,
          scope: says.scope,
          entry: ran.entry,
          version: ran.version,
          allowedBy: ran.allowedBy,
          first: { kind: "trigger", id: trigger.id },
          still,
        },
        { flow: ran.flow, params: says.params, trigger: given, run: first.run, ends: first.ends, ask },
      );
      firing = { due, began: claimed.began, took: at.now() - claimed.began, ...cameOf(outcome), ...(outcome.kind === "gone" ? { why } : {}) };
      failing.run = null;
      if (outcome.kind === "wait") {
        // RN3, RN4: the run and the trigger's record are written in one transaction, by nobody; where the run cannot be kept, the firing has failed (RN5).
        let unkept: Unkept | null = null;
        await ended(claimed, { ...firing, came: "waiting", run: first.run.id }, async write => {
          unkept = await at.runs.keep({ first, source: trigger.id, how: "trigger", ran, scope: says.scope, params: says.params, trigger: given, by: null, still, also: write }, outcome);
        });
        if (unkept === null) return;
      }
    } catch (error) {
      // F14, TR13: a process that cannot be started at all is a failure of Atom's own: logged, and the firing it struck failed.
      failed(error, "run");
      firing = { due, began: claimed.began, took: at.now() - claimed.began, came: "failed" };
    }
    await ended(claimed, firing);
  }

  let watchedRoots: { triggers: Id | null; types: Id | null } = { triggers: null, types: null };
  let readInFlight: Promise<void> | null = null;
  let readBusy = false;
  let pendingRead = false;
  let lookBusy = false;

  async function doRead(): Promise<void> {
    if (stopped) return;
    try {
      const scanned = await kernel.reading(async tx => {
        const root = await triggersOf(tx);
        const firings = await firingsOf(tx);
        const typesRoot = await tx.byUrn("types");
        watchedRoots = { triggers: root?.id ?? null, types: typesRoot?.id ?? null };
        // TR13: a store without them fires nothing, and nothing is said of it.
        if (root === null || firings === null) return null;
        const next = new Map<Id, Pick<ByTime, "every" | "at">>();
        // TR11: the first 1,000 by the bytes of their names, each read by its name: a page of atoms ends where it is long (H19), and a trigger's params may be.
        for (const name of await tx.namesOfChildren(root.id, TRIGGERS_AT_MOST)) {
          const atom = await tx.child(root.id, name);
          const says = atom !== null && (await isTrigger(tx, atom.type)) ? saidOf(atom.doc) : null;
          if (atom !== null && says !== null && says.on === undefined) next.set(atom.id, { every: says.every, at: says.at });
        }
        return { next, firings };
      });
      if (stopped) return;
      if (scanned === null) {
        read = new Map();
        return;
      }
      read = scanned.next;
      for (const id of seen.keys()) if (!scanned.next.has(id)) seen.delete(id);
      await tidy(scanned.firings);
      failing.read = null;
    } catch (error) {
      failed(error, "read");
    }
  }

  const fires: Fires = {
    async read() {
      if (stopped) return;
      if (readInFlight !== null) await readInFlight;
      if (stopped) return;
      const run = doRead();
      readInFlight = run;
      try {
        await run;
      } finally {
        if (readInFlight === run) readInFlight = null;
      }
    },
    async look() {
      if (stopped) return;
      if (readInFlight !== null) await readInFlight;
      if (stopped) return;
      const now = at.now();
      // Only what may be due and was not seen to yet goes to the store.
      const due = [...read].filter(([id, when]) => dueBy(when, now) > (seen.get(id) ?? -Infinity)).map(([id]) => id);
      if (due.length === 0) return;
      let claims: Claimed[] = [];
      const before = new Map(seen);
      try {
        // One transaction for all that is due at this look: committed before anything is run.
        claims = await kernel.transaction(async tx => {
          const root = await triggersOf(tx);
          const firings = await firingsOf(tx);
          if (root === null || firings === null) return [];
          const held = new Map<Id, Held>();
          const made: Claimed[] = [];
          for (const id of due) {
            const claimed = await claim(tx, firings, root, id, now, held);
            if (claimed !== null) made.push(claimed);
          }
          return made;
        });
        // TR13: what failed of a look's claims before did not fail now: it is said anew if it comes back.
        failing.look = null;
        lastLookFailed = false;
        // TR8: started one after another, none waiting for another's run.
        await Promise.all(claims.map(claimed => fire(claimed)));
      } catch (error) {
        // What the store did not take was not seen to: it is tried at the next look.
        if (claims.length === 0) for (const id of due) before.has(id) ? seen.set(id, before.get(id)!) : seen.delete(id);
        lastLookFailed = true;
        failed(error, "look");
      }
    },
    ready: Promise.resolve(),
    async stop() {
      stopped = true;
      unsubCommit?.();
      if (reading !== null) {
        clearInterval(reading);
        reading = null;
      }
      if (looking !== null) {
        clearTimeout(looking);
        looking = null;
      }
      if (lookingInterval !== null) {
        clearInterval(lookingInterval);
        lookingInterval = null;
      }
      if (readNudge !== null) {
        clearTimeout(readNudge);
        readNudge = null;
      }
      await Promise.allSettled([inFlightRead, readInFlight, inFlightLook].filter((p): p is Promise<void> => p !== null));
    },
  };

  // DI14: event-driven idle scheduling when no explicit test interval is requested:
  // hold NO timer when there are no time-based triggers, wake on relevant commits (`triggers`/`types`),
  // and sleep directly until the earliest due trigger when triggers exist.
  const eventDriven = at.readMs === undefined && at.lookMs === undefined;
  let reading: ReturnType<typeof setInterval> | null = null;
  let looking: ReturnType<typeof setTimeout> | null = null;
  let lookingInterval: ReturnType<typeof setInterval> | null = null;
  let readNudge: ReturnType<typeof setTimeout> | null = null;
  let lastLookFailed = false;
  let inFlightRead: Promise<void> | null = null;
  let inFlightLook: Promise<void> | null = null;

  const tickRead = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (readBusy) {
      pendingRead = true;
      return inFlightRead ?? Promise.resolve();
    }
    readBusy = true;
    pendingRead = false;
    const p = fires
      .read()
      .catch(error => failed(error, "read"))
      .finally(() => {
        if (inFlightRead === p) inFlightRead = null;
        readBusy = false;
        if (stopped) return;
        if (pendingRead && eventDriven) {
          pendingRead = false;
          void tickRead();
        } else if (eventDriven) {
          scheduleNextLook();
        }
      });
    inFlightRead = p;
    return p;
  };

  const tickLook = () => {
    if (stopped || lookBusy) return;
    lookBusy = true;
    const p = fires
      .look()
      .catch(error => failed(error, "look"))
      .finally(() => {
        if (inFlightLook === p) inFlightLook = null;
        lookBusy = false;
        if (!stopped && eventDriven) scheduleNextLook();
      });
    inFlightLook = p;
  };

  const scheduleNextLook = () => {
    if (stopped || !eventDriven) return;
    if (looking !== null) {
      clearTimeout(looking);
      looking = null;
    }
    if (read.size === 0) return;
    if (lastLookFailed) {
      // Back off to `LOOK_MS` (1s) after `store.busy` / look failure instead of spinning at 10ms.
      looking = setTimeout(() => {
        looking = null;
        tickLook();
      }, LOOK_MS);
      looking.unref();
      return;
    }
    const now = at.now();
    let earliest = Infinity;
    for (const [id, when] of read) {
      if (dueBy(when, now) > (seen.get(id) ?? -Infinity)) {
        earliest = 0;
        break;
      }
      const wait = nextAfter(when, now) - now;
      if (wait < earliest) earliest = wait;
    }
    if (!Number.isFinite(earliest)) return;
    looking = setTimeout(() => {
      looking = null;
      tickLook();
    }, Math.max(10, Math.min(earliest, 60_000)));
    looking.unref();
  };

  let unsubCommit: (() => void) | null = null;
  if (eventDriven) {
    const isRelevantCommit = (paths: readonly string[]): boolean => {
      const { triggers, types } = watchedRoots;
      if (triggers === null && types === null) return true;
      return paths.some(p => {
        const rootId = p.split("/")[0];
        return rootId === triggers || rootId === types;
      });
    };
    unsubCommit = kernel.onCommit(paths => {
      if (stopped || readNudge !== null || !isRelevantCommit(paths)) return;
      readNudge = setTimeout(() => {
        readNudge = null;
        tickRead();
      }, 20);
      readNudge.unref();
    });
    fires.ready = tickRead();
  } else {
    reading = setInterval(() => void tickRead(), at.readMs ?? READ_MS);
    lookingInterval = setInterval(tickLook, at.lookMs ?? LOOK_MS);
    reading.unref();
    lookingInterval.unref();
    fires.ready = tickRead();
  }
  return fires;
}

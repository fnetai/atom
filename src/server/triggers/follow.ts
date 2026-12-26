// TR17 to TR24: firing by a change. Each Atom follows the record of changes: at each look it
// reads the changes it has not read, and for a trigger by a change that one of them matches
// it claims them in the store and runs the trigger's flow with them. The record of changes
// is the queue: a trigger keeps one number, in its own record, up to which its changes were
// taken. Each change is given to at most one run, whichever Atom takes it, a hundred at a
// time and one firing of a trigger at a time; a run that did not return is not run again,
// and the next is told that it may have missed some.

import { authorOf } from "../agents/seen";
import { AtomError, CHANGES_KEPT, type Atom, type Change, type Id } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter, ReadTx, WriteTx } from "../../kernel/kernel";
import { SECRET_FOLDERS } from "../atoms";
import { BY_CHANGE_AT_ONCE, type Flows } from "../flows/pool";
import { ranBy, type Ran } from "../gateway/flow";
import type { Held } from "../registry/places";
import type { Runs, Unkept } from "../runs/open";
import { askConfigOf } from "../runs/roles";
import type { Log } from "../serve";
import { LOOK_MS } from "./fire";
import { firingsOf, isTrigger, TRIGGERS_AT_MOST, triggersOf } from "./places";
import { cameOf, RECENT_FIRINGS_AT_MOST, recordOf, takingDoc, takingOf, type Taking, type Took, type Why } from "./record";
import { matches, saidOf, type ByChange } from "./said";

/** TR19: as many changes as a firing takes at most. */
/**
 * TR22, AG12: a change as a run is given it: as the record says it; of a change an agent made,
 * `by` the agent's id (no user: a check of who wrote fails closed), `for` its owner, and `agent: true`.
 */
export function told(change: Change): Change & { agent?: true } {
  return change.for === undefined ? change : { ...change, agent: true };
}

export const TAKEN_AT_MOST = 100;
/** TR24: as many changes as an Atom follows at a look at most, and as it reads at a look for one trigger that is behind. */
export const FOLLOWED_AT_MOST = 10_000;
/** TR24: as many triggers that are behind as an Atom reads for at a look. */
export const BEHIND_AT_MOST = 16;
/** TR19: a firing begins no sooner than this after the one before it began, in milliseconds. */
export const APART_MS = 1000;
/** As many changes as are asked of the kernel at once (C7). */
const PAGE = 1000;

export interface Following {
  kernel: Kernel;
  flows: Flows;
  /** RN3, RN16: the runs that wait: a firing whose leg waits is kept as one, and what the following meets under `runs` is theirs to hear. */
  runs: Runs;
  log: Log;
  now(): number;
  /** TR10: how long a firing may take at most, in milliseconds: a `running` older than that is lost. */
  longest: number;
  /** For tests: another time than TR5's, and how many changes the record of changes keeps, where it is not a hundred thousand. */
  lookMs?: number;
  kept?: number;
}

export interface Follows {
  /** TR19: the changes not read yet are read, and what matches is claimed and fired; resolves when what this look fired has ended. */
  look(): Promise<void>;
  /** RN16: the changes not read yet are read, and nothing is fired: for the runs, which hear of each other by them. */
  read(): Promise<void>;
  /** Resolves once the initial startup prime finishes. */
  ready: Promise<void>;
  /** TR13: no claim is begun after this, and a run that ends after it writes no record. */
  stop(): Promise<void>;
}

/** A trigger by a change, as this Atom knows it: of one writing of it (its revision). */
interface Known {
  id: Id;
  name: string;
  revision: number;
  says: ByChange;
  /** TR18: the number it began at, once that is known: its own last change, or what its record says was taken for this writing. */
  begins: number | null;
  /** How far the changes were read for it: every change that matches after what was taken, up to here, is in `pending`. */
  through: number;
  /** The changes that match and were not taken, in their order: a hundred at most. */
  pending: Change[];
  /** Whether it is asked each change as the Atom follows; else it is behind, and read for apart (TR24). */
  inStep: boolean;
  /** Its record as this Atom read it last: what a claim expects of it (TR20). `null`: it has none. */
  record: { revision: number; taking: Taking | null } | null;
  /** TR21: the record of changes forgot changes that were not read for it. */
  forgot: boolean;
  /** How far the Atom had followed when it came to know this writing of the trigger: what it followed before was not asked of it. */
  since: number;
}

/** Changes that were claimed, and what is to run for them; or that nothing may. */
interface Claimed {
  one: Known;
  trigger: Atom;
  changes: Change[];
  firing: Took;
  ran: Ran | null;
  /** The record as the claim left it: what a later write of it expects (R12). */
  record: Atom;
  /** Prior firings preserved on this trigger's record for the same trigger revision. */
  history: Took[];
}

const isRefused = (error: unknown): boolean => error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.name_taken" || error.code === "atom.not_found");

export function openFollows(at: Following): Follows {
  const { kernel } = at;
  /** The triggers by a change this Atom knows, by their ids, and by the ids of their places. */
  let known = new Map<Id, Known>();
  let byPlace = new Map<Id, Id[]>();
  /** The number up to which the record of changes was followed; none before the first look, and after it fell behind. */
  let position: number | null = null;
  /** The number it began to follow after: what came before that was forgotten already. */
  let started = 0;
  /** W14: the ids of the secret folders, as they are at this look. */
  let secret: Id[] = [];
  let stopped = false;
  /** TR24: where among the triggers that wait the claims of the next look begin. */
  let turn = 0;
  /** TR13: the failure that lasts, said once until a look holds again; and the triggers that were said to be unreadable. */
  let failing: string | null = null;
  const unreadable = new Set<Id>();

  /** TR13: a failure of Atom's own in following is logged once for as long as it lasts. */
  function failed(error: unknown): void {
    // ST13: a closed store ends following quietly on shutdown.
    if (error instanceof AtomError && error.code === "store.closed") {
      stopped = true;
      return;
    }
    if (error instanceof AtomError && error.code === "store.too_new") {
      stopped = true;
      at.log.error("no trigger is fired by a change: the store is of a newer Atom");
      return;
    }
    // A read or a claim the store could not take in time is tried at the next look.
    if (error instanceof AtomError && error.code === "store.busy") return;
    const line = error instanceof AtomError ? error.message : String(error);
    if (failing === line) return;
    failing = line;
    at.log.error(`following the record of changes failed: ${JSON.stringify(line)}`, error);
  }

  /** TR20: the trigger's record as the store has it, and what it says for this writing of the trigger. */
  async function sync(tx: KernelReader, one: Known, firings: Atom): Promise<void> {
    const record = await recordOf(tx, firings.id, one.id);
    const taking = takingOf(record);
    one.record = record === null ? null : { revision: record.revision, taking };
    // Of another writing, or of none: this one begins at its own last change (TR18).
    if (taking === null || taking.of !== one.revision) return;
    if (one.begins === null) one.begins = taking.after;
    one.pending = one.pending.filter(change => change.number > taking.after);
    // TR21: by what the trigger's record says, each time it is read: what it says was read lies before what the record of changes
    // still had when this Atom began to follow, so changes after it were forgotten; else none after it were.
    one.forgot = taking.after < started;
    one.through = Math.max(one.through, taking.after, started);
    one.inStep = one.pending.length < TAKEN_AT_MOST && one.through >= (position ?? started);
  }

  /** TR11, TR19: the triggers by a change, as the store has them in this reading: the first 1,000 by the bytes of their names, those that are on. One that is written as it was is kept as it is known. */
  async function readTriggers(tx: KernelReader, root: Atom, firings: Atom): Promise<void> {
    const next = new Map<Id, Known>();
    for (const name of await tx.namesOfChildren(root.id, TRIGGERS_AT_MOST)) {
      const atom = await tx.child(root.id, name);
      if (atom === null || !(await isTrigger(tx, atom.type))) continue;
      const says = saidOf(atom.doc);
      if (says === null) {
        // TR11: one that says `on` and cannot be read fires nothing, and Atom says so once: it may have fired by its time before.
        if ("on" in atom.doc && !unreadable.has(atom.id)) {
          unreadable.add(atom.id);
          at.log.error(`the trigger ${atom.id} says on, and what it says cannot be read (a time and a place both, or a place that is none): it fires nothing until it is written again`);
        }
        continue;
      }
      unreadable.delete(atom.id);
      if (says.on === undefined || says.off) continue;
      const was = known.get(atom.id);
      if (was !== undefined && was.revision === atom.revision) {
        next.set(atom.id, was);
        continue;
      }
      // TR18: another writing of it: what was read and owed for the one before counts for nothing.
      const one: Known = { id: atom.id, name: atom.name, revision: atom.revision, says, begins: null, through: 0, pending: [], inStep: false, record: null, forgot: false, since: position ?? started };
      await sync(tx, one, firings);
      next.set(atom.id, one);
    }
    known = next;
    byPlace = new Map();
    for (const one of known.values()) byPlace.set(one.says.on.under, [...(byPlace.get(one.says.on.under) ?? []), one.id]);
  }

  /** TR18: a trigger begins at its own last change: what was read for it before counts for nothing. */
  function begin(one: Known, at: number): void {
    one.begins = at;
    one.through = Math.max(one.through, at);
    one.pending = one.pending.filter(change => change.number > at);
    one.inStep = true;
  }

  /** One change that is followed: a trigger that it is of is read anew, and the triggers whose place it lies in are asked it. */
  async function met(tx: KernelReader, change: Change, root: Atom, firings: Atom, fresh: { triggers: boolean }): Promise<void> {
    if (change.parent_id === root.id || change.from?.parent_id === root.id) {
      // What the triggers say in this state of the store: read once for all that is met in this reading.
      if (!fresh.triggers) await readTriggers(tx, root, firings);
      fresh.triggers = true;
      const one = known.get(change.id);
      // TR18: its own last change is the one whose revision is the trigger's.
      if (one !== undefined && one.begins === null && change.kind !== "removed" && change.revision === one.revision) begin(one, change.number);
    }
    const asked = new Set<Id>();
    for (const id of change.from === undefined ? change.path : [...change.path, ...change.from.path]) for (const trigger of byPlace.get(id) ?? []) asked.add(trigger);
    for (const id of asked) {
      const one = known.get(id)!;
      if (!one.inStep || one.begins === null || change.number <= one.through) continue;
      if (!matches(one.says.on, change, secret)) continue;
      one.pending.push(change);
      // TR19: a hundred at most: what matches after them is read for when these were taken.
      if (one.pending.length >= TAKEN_AT_MOST) {
        one.through = change.number;
        one.inStep = false;
      }
    }
  }

  /** TR19: in one reading, the changes not read yet, 10,000 at most, and the triggers as they are in that state. */
  async function follow(tx: ReadTx, root: Atom, firings: Atom): Promise<void> {
    const nextSecret: Id[] = [];
    for (const urn of SECRET_FOLDERS) {
      const folder = await tx.byUrn(urn);
      if (folder !== null) nextSecret.push(folder.id);
    }
    secret = nextSecret;
    const fresh = { triggers: false };
    let page = await tx.changes(position ?? Number.MAX_SAFE_INTEGER, PAGE);
    if (position === null || page.missed) {
      // It starts, or it fell behind what the record of changes keeps: every trigger is read anew, and it follows from the oldest change kept.
      known = new Map();
      position = page.first - 1;
      started = position;
      await readTriggers(tx, root, firings);
      fresh.triggers = true;
      page = await tx.changes(position, PAGE);
    }
    for (let read = 0; ; ) {
      for (const change of page.changes) {
        await met(tx, change, root, firings, fresh);
        position = change.number;
      }
      read += page.changes.length;
      if (page.changes.length < PAGE || read >= FOLLOWED_AT_MOST) break;
      page = await tx.changes(position, PAGE);
    }
    for (const one of known.values()) if (one.inStep) one.through = Math.max(one.through, position);
    moreChanges = position !== page.last;
    // TR18: read to the newest, in one state with the triggers, without meeting a trigger's own last change.
    if (moreChanges) return;
    // What was followed before a trigger was known (it came among the first 1,000, or its type came to be a trigger's) was not
    // asked of it: its own last change may lie there. Looked for once, for all such triggers together.
    const late = [...known.values()].filter(one => one.begins === null && one.since > started);
    const own = late.length === 0 ? new Map<Id, number>() : await ownLastChanges(tx, late, page.first - 1);
    for (const one of known.values()) {
      if (one.begins !== null) continue;
      const at = own.get(one.id);
      if (at !== undefined) {
        begin(one, at);
        one.inStep = one.through >= position;
        continue;
      }
      // The record of changes forgot it: it begins with the oldest change kept, and is told so.
      one.begins = page.first - 1;
      one.through = Math.max(one.through, page.first - 1);
      one.forgot = true;
      one.inStep = one.through >= position;
    }
  }

  /**
   * TR18, TR24: the numbers of the own last changes of these triggers (the change of each whose revision is the trigger's), among
   * the changes after `after` that were followed before each was known. One reading of what the record of changes keeps, however many they are.
   */
  async function ownLastChanges(tx: ReadTx, late: Known[], after: number): Promise<Map<Id, number>> {
    const found = new Map<Id, number>();
    const wanted = new Map(late.map(one => [one.id, one] as const));
    const upTo = Math.max(...late.map(one => one.since));
    for (let from = after; from < upTo; ) {
      const page = await tx.changes(from, PAGE);
      for (const change of page.changes) {
        if (change.number > upTo) return found;
        const one = wanted.get(change.id);
        if (one !== undefined && change.number <= one.since && change.kind !== "removed" && change.revision === one.revision) found.set(one.id, change.number);
      }
      if (page.changes.length < PAGE) break;
      from = page.changes.at(-1)!.number;
    }
    return found;
  }

  /** TR24: for the triggers that are behind what was followed, those furthest behind first, the changes from where each was read to. */
  async function catchUp(): Promise<void> {
    const upTo = position!;
    const behind = [...known.values()].filter(one => one.begins !== null && !one.inStep && one.pending.length < TAKEN_AT_MOST && one.through < upTo);
    behind.sort((a, b) => a.through - b.through);
    for (const one of behind.slice(0, BEHIND_AT_MOST)) {
      if (stopped) return;
      await kernel.reading(async tx => {
        for (let read = 0; read < FOLLOWED_AT_MOST && one.through < upTo && one.pending.length < TAKEN_AT_MOST; ) {
          const page = await tx.changes(one.through, PAGE);
          if (page.missed) {
            // TR21: forgotten before it was read for this trigger: it goes on with what is kept.
            one.forgot = true;
            one.through = page.first - 1;
            continue;
          }
          for (const change of page.changes) {
            if (change.number > upTo || one.pending.length >= TAKEN_AT_MOST) break;
            if (matches(one.says.on, change, secret)) one.pending.push(change);
            one.through = change.number;
          }
          read += page.changes.length;
          if (page.changes.length < PAGE) break;
        }
      });
      one.inStep = one.pending.length < TAKEN_AT_MOST && one.through >= upTo;
    }
  }

  /** The number a trigger's record says was read for this writing of it; else where it began. */
  const written = (one: Known): number => (one.record?.taking?.of === one.revision ? one.record.taking.after : (one.begins ?? 0));

  /**
   * TR20: what was read for a quiet trigger without a match is written to its record before
   * the record of changes forgets it: the `after`, and nothing else of a record that was of
   * this writing already; no firing, where it was of an earlier one or there was none.
   */
  async function keepQuiet(firings: Atom): Promise<void> {
    for (const one of known.values()) {
      if (stopped) return;
      if (one.begins === null || one.pending.length > 0 || one.through - written(one) <= (at.kept ?? CHANGES_KEPT) / 2) continue;
      // TR21: a trigger that is owed `missed` for what was forgotten keeps the record it has: that is what says so, to this Atom again and to any other.
      if (one.forgot) continue;
      // TR19: a firing that is on its way, or began within the second, is the record's to say still, whichever writing it was of:
      // it writes what it came to itself, expecting its record as its claim left it.
      const last = one.record?.taking?.firing ?? null;
      const now = at.now();
      if (last !== null && ((last.came === "running" && now - last.began <= at.longest) || now - last.began < APART_MS)) continue;
      const before = one.record?.taking?.of === one.revision ? one.record.taking.firing : null;
      const beforeHistory = one.record?.taking?.of === one.revision ? (one.record.taking.history ?? []) : [];
      const doc = takingDoc(one.id, { of: one.revision, after: one.through, firing: before, history: beforeHistory });
      try {
        const kept = await kernel.transaction(async tx => {
          const record = await recordOf(tx, firings.id, one.id);
          if ((record?.revision ?? null) !== (one.record?.revision ?? null)) throw new AtomError("atom.changed", one.id);
          return record === null ? await tx.create({ parent_id: firings.id, doc }) : await tx.update(record.id, { doc, expecting: record.revision });
        });
        one.record = { revision: kept.revision, taking: takingOf(kept) };
      } catch (error) {
        if (!isRefused(error)) throw error;
        // Another Atom wrote it: what it says now is what holds.
        await kernel.reading(tx => sync(tx, one, firings));
      }
    }
  }

  /** TR16: the place, asked of the user who wrote the trigger last: there, within reach of the requests about atoms, and one that user may get. */
  async function placed(tx: KernelReader, trigger: Atom, under: Id): Promise<boolean> {
    const place = await tx.get(under);
    // AG12: a trigger an agent wrote last gives no authority.
    const writer = authorOf(trigger);
    if (place === null || writer === null) return false;
    if (secret.some(folder => place.path.includes(folder))) return false;
    return await tx.can(writer, "atom.get", place.id);
  }

  /**
   * TR19 to TR21, in the transaction of a look: the trigger and its record as the store has
   * them now. The claim holds where the trigger is as it was matched with and its record as
   * it was read before the changes were; where no firing of it is on its way, and the one
   * before began a second ago or longer. Then what may run is asked (TR7, TR16), and the
   * changes are taken by writing the record as a change that expects the one before (R12).
   */
  async function claim(tx: WriteTx, one: Known, root: Atom, firings: Atom, now: number, entries: Map<Id, Held>, places: Map<string, number>): Promise<Claimed | "written" | null> {
    const trigger = await tx.get(one.id);
    // Written meanwhile, or gone: its change is met as the Atom follows, and it is read anew then.
    if (trigger === null || trigger.parent_id !== root.id || trigger.revision !== one.revision) return null;
    const record = await recordOf(tx, firings.id, one.id);
    if ((record?.revision ?? null) !== (one.record?.revision ?? null)) return "written";
    const taking = one.record?.taking ?? null;
    // TR19: one firing on its way, and the next no sooner than a second after it began, by this clock against the time the claim wrote: whichever writing of the trigger that firing was of.
    const before = taking?.firing ?? null;
    if (before !== null) {
      if (before.came === "running" && now - before.began <= at.longest) return null;
      if (now - before.began < APART_MS) return null;
    }
    // TR18, TR21: what is owed is owed to this writing of it.
    const last = taking !== null && taking.of === one.revision ? taking.firing : null;
    const changes = one.pending.slice(0, TAKEN_AT_MOST);
    // TR21: told until a run returned; and where changes were forgotten before they were read for it.
    // RN4: a firing whose leg waits returned, for what is owed: its run is kept, and goes on by itself.
    const missed = one.forgot || (last !== null && last.came !== "returned" && last.came !== "waiting");
    const ran = await ranBy(tx, trigger, one.says, entries);
    const nothing: Why | null = "nothing" in ran ? ran.nothing : (await placed(tx, trigger, one.says.on.under)) ? null : "place";
    if (!("nothing" in ran) && nothing === null) {
      // TR24: a file has eight places for firings by a change: a trigger that would be the ninth of this look waits for the next, and loses nothing.
      const file = `${ran.digest} ${ran.file}`;
      const taken = places.get(file) ?? 0;
      if (taken >= BY_CHANGE_AT_ONCE) return null;
      places.set(file, taken + 1);
    }
    const taken = { from: changes[0]!.number, to: changes.at(-1)!.number, count: changes.length };
    const firing: Took = nothing === null ? { taken, missed, began: now, took: null, came: "running" } : { taken, missed, began: now, took: 0, came: "nothing", why: nothing };
    const prevHistory = taking !== null && taking.of === one.revision ? (taking.history ?? []) : [];
    const nextHistory = last !== null ? [last, ...prevHistory].slice(0, RECENT_FIRINGS_AT_MOST - 1) : prevHistory;
    const doc = takingDoc(one.id, { of: one.revision, after: taken.to, firing, history: nextHistory });
    let kept: Atom;
    try {
      // Alone among the claims of this look: refused, it is undone alone.
      kept = await tx.transaction(async inner =>
        record === null ? await inner.create({ parent_id: firings.id, doc }) : await inner.update(record.id, { doc, expecting: record.revision }),
      );
    } catch (error) {
      if (isRefused(error)) return "written";
      throw error;
    }
    // What this Atom knows of the trigger is brought up to this once the look's transaction has held (`held`): undone, it took nothing.
    return { one, trigger, changes, firing, ran: nothing === null ? (ran as Ran) : null, record: kept, history: nextHistory };
  }

  /** A claim that held: what this Atom knows of the trigger goes on from it. */
  function held(claimed: Claimed): void {
    const { one } = claimed;
    one.record = { revision: claimed.record.revision, taking: takingOf(claimed.record) };
    one.pending = one.pending.slice(claimed.changes.length);
    one.forgot = false;
  }

  /** TR9, TR23: what the run came to is written where the record is still as the claim left it; else it is another firing's, or gone. RN4: of a leg that waits, `within` the transaction that makes its run. */
  async function ended(claimed: Claimed, firing: Took, within?: (write: (tx: WriteTx) => Promise<void>) => Promise<void>): Promise<void> {
    if (stopped) return;
    const { one } = claimed;
    let kept: Atom | null = null;
    const write = async (tx: KernelWriter): Promise<void> => {
      kept = await tx.update(claimed.record.id, { doc: takingDoc(one.id, { of: one.revision, after: firing.taken.to, firing, history: claimed.history }), expecting: claimed.record.revision });
    };
    try {
      if (within === undefined) await write(kernel);
      else await within(write);
      const written = kept as Atom | null;
      // Not written: the run could not be kept (RN5), and what the firing came to is said after.
      if (written === null) return;
      // What this Atom knows of the record goes on from it: also for the trigger as it was written since (TR19).
      const now = known.get(one.id);
      if (now !== undefined && now.record?.revision === claimed.record.revision) now.record = { revision: written.revision, taking: takingOf(written) };
    } catch (error) {
      if (!isRefused(error)) failed(error);
    }
  }

  /** TR7, TR22: the run of the changes that were claimed. */
  async function fire(claimed: Claimed): Promise<void> {
    const { one, trigger, changes, firing: claimedAs, ran } = claimed;
    if (ran === null) return;
    let why: Why = "trigger";
    /** TR7, TR16: asked again before a process is started and once the file loaded: of the trigger and of the place too. */
    const checkStill = async (tx: KernelReader): Promise<boolean> => {
      why = "trigger";
      const now = await tx.get(trigger.id);
      if (now === null || now.revision !== trigger.revision) return false;
      const again = await ranBy(tx, now, one.says);
      if ("nothing" in again) {
        why = again.nothing;
        return false;
      }
      why = "place";
      if (!(await placed(tx, now, one.says.on.under))) return false;
      why = "version";
      return (["digest", "file", "flow", "version", "entry"] as const).every(key => again[key] === ran[key]);
    };
    const still = (tx?: KernelReader): Promise<boolean> => (tx !== undefined ? checkStill(tx) : kernel.reading(checkStill));
    let firing: Took;
    try {
      // RN1, AS3: a firing is the first leg of a run.
      const first = at.runs.first();
      const ask = await kernel.reading(tx => askConfigOf(tx, ran.entry, ran.version));
      const given = { id: trigger.id, name: trigger.name, changes: changes.map(told), missed: claimedAs.missed };
      const outcome = await at.flows.run(
        {
          digest: ran.digest,
          file: ran.file,
          scope: one.says.scope,
          entry: ran.entry,
          version: ran.version,
          allowedBy: ran.allowedBy,
          first: { kind: "trigger", id: trigger.id },
          still,
        },
        { flow: ran.flow, params: one.says.params, trigger: given, run: first.run, ends: first.ends, ask },
      );
      firing = { ...claimedAs, took: at.now() - claimedAs.began, ...cameOf(outcome), ...(outcome.kind === "gone" ? { why } : {}) };
      if (outcome.kind === "wait") {
        // RN3, RN4: the run and the trigger's record are written in one transaction, by nobody: a firing that returned, for what is owed (TR21). Where the run cannot be kept, the firing has failed (RN5).
        let unkept: Unkept | null = null;
        await ended(claimed, { ...firing, came: "waiting", run: first.run.id }, async write => {
          unkept = await at.runs.keep({ first, source: trigger.id, how: "trigger", ran, scope: one.says.scope, params: one.says.params, trigger: given, by: null, still, also: write }, outcome);
        });
        if (unkept === null) return;
      }
    } catch (error) {
      // F14, TR13: a process that cannot be started at all is a failure of Atom's own: logged, and the firing it struck failed.
      failed(error);
      firing = { ...claimedAs, took: at.now() - claimedAs.began, came: "failed" };
    }
    await ended(claimed, firing);
  }

  const follows: Follows = {
    async look() {
      if (stopped) return;
      let claims: Claimed[] = [];
      try {
        const roots = await kernel.reading(async tx => {
          const root = await triggersOf(tx);
          const firings = await firingsOf(tx);
          // TR13: a store without them fires nothing, and nothing is said of it.
          if (root === null || firings === null) return null;
          await follow(tx, root, firings);
          return { root, firings };
        });
        if (roots === null) return;
        const { root, firings } = roots;
        await catchUp();
        await keepQuiet(firings);
        const waiting = [...known.values()].filter(one => one.begins !== null && one.pending.length > 0);
        if (waiting.length > 0) {
          // TR24: claimed in turn, each look beginning after where the one before it left off: where more triggers wait than their file has places for, each has its runs.
          turn %= waiting.length;
          const ready = [...waiting.slice(turn), ...waiting.slice(0, turn)];
          const now = at.now();
          const written: Known[] = [];
          // One transaction for all that is claimed at this look: committed before anything is run.
          const made = await kernel.transaction(async tx => {
            const entries = new Map<Id, Held>();
            const places = new Map<string, number>();
            const made: Claimed[] = [];
            for (const one of ready) {
              const claimed = await claim(tx, one, root, firings, now, entries, places);
              if (claimed === "written") written.push(one);
              else if (claimed !== null) made.push(claimed);
            }
            return made;
          });
          made.forEach(held);
          claims = made;
          turn += Math.max(1, made.length);
          // TR20: another Atom wrote a trigger's record: what it says now is what this Atom goes on from.
          if (written.length > 0) {
            await kernel.reading(async tx => {
              for (const one of written) await sync(tx, one, firings);
            });
          }
        }
        failing = null;
        lastLookFailed = false;
      } catch (error) {
        lastLookFailed = true;
        failed(error);
      }
      // TR8: started one after another, none waiting for another's run.
      await Promise.all(claims.map(claimed => fire(claimed)));
    },
    async read() {
      if (stopped) return;
      try {
        await kernel.reading(async tx => {
          const root = await triggersOf(tx);
          const firings = await firingsOf(tx);
          if (root === null || firings === null) return;
          await follow(tx, root, firings);
        });
      } catch (error) {
        failed(error);
      }
    },
    ready: Promise.resolve(),
    async stop() {
      stopped = true;
      unsubCommit?.();
      if (looking !== null) {
        clearTimeout(looking);
        looking = null;
      }
      if (lookingInterval !== null) {
        clearInterval(lookingInterval);
        lookingInterval = null;
      }
      await Promise.allSettled([inFlightRead, inFlightLook].filter((p): p is Promise<void> => p !== null));
    },
  };

  // DI14: event-driven when no explicit test interval is supplied — hold ZERO timers while idle,
  // wake on `kernel.onCommit`, and continue scheduling while triggers have pending/behind work,
  // unread changes beyond FOLLOWED_AT_MOST, or a retryable look error (`store.busy`).
  const eventDriven = at.lookMs === undefined;
  let looking: ReturnType<typeof setTimeout> | null = null;
  let lookingInterval: ReturnType<typeof setInterval> | null = null;
  let unsubCommit: (() => void) | null = null;
  let moreChanges = false;
  let lastLookFailed = false;
  let busy = false;
  let pendingTick = false;
  let inFlightRead: Promise<void> | null = null;
  let inFlightLook: Promise<void> | null = null;

  const hasPendingWork = (): boolean => {
    if (moreChanges || lastLookFailed) return true;
    for (const one of known.values()) {
      if (one.pending.length > 0 || !one.inStep) return true;
    }
    return false;
  };

  const tick = () => {
    if (stopped) return;
    if (busy) {
      pendingTick = true;
      return;
    }
    busy = true;
    pendingTick = false;
    const p = follows
      .look()
      .catch(failed)
      .finally(() => {
        if (inFlightLook === p) inFlightLook = null;
        busy = false;
        if (!stopped && eventDriven) {
          if (pendingTick) {
            pendingTick = false;
            scheduleFollow(50);
          } else if (hasPendingWork()) {
            scheduleFollow(LOOK_MS);
          }
        }
      });
    inFlightLook = p;
  };

  const scheduleFollow = (delayMs: number) => {
    if (stopped || !eventDriven || looking !== null) return;
    looking = setTimeout(() => {
      looking = null;
      tick();
    }, delayMs);
    looking.unref();
  };

  if (eventDriven) {
    // Prime `known` once on start so we know whether any change triggers exist without holding a timer.
    const prime = follows
      .read()
      .catch(failed)
      .finally(() => {
        if (inFlightRead === prime) inFlightRead = null;
        if (!stopped && hasPendingWork()) scheduleFollow(LOOK_MS);
      });
    inFlightRead = prime;
    follows.ready = prime;
    unsubCommit = kernel.onCommit(() => {
      if (stopped) return;
      scheduleFollow(50);
    });
  } else {
    lookingInterval = setInterval(tick, at.lookMs);
    lookingInterval.unref();
  }
  return follows;
}

// RN16, AS4, AC1: what an Atom knows of the runs that are kept: of each its id, what began it, its
// file, what it is at, its times, lightweight terminal outcome metadata (`why`, `status`, `said`),
// and — for active waiting asks — lightweight routing metadata alone (`at`, `about`, `of`); never
// `say`, `form`, `answers`, `kept`, `params`, `request`, `trigger`, `message`, or `value`.

import type { Atom, Id } from "../../../contract/model";
import { isOver, isProblem, runIn, type Run } from "./said";

export interface KnownAsk {
  at: number;
  about?: Id;
  of: readonly string[];
}

export interface Known
  extends Pick<
    Run,
    | "id"
    | "source"
    | "how"
    | "by"
    | "entry"
    | "version"
    | "digest"
    | "file"
    | "flow"
    | "scope"
    | "began"
    | "ends"
    | "leg"
    | "state"
    | "until"
    | "on"
    | "again"
    | "tried"
    | "owed"
    | "over"
    | "why"
    | "status"
    | "said"
  > {
  /** The run's atom, the folder it lies in, its revision, and `updated_at` as epoch ms (R10, AC1). */
  atom: Id;
  folder: Id;
  revision: number;
  updated: number;
  /** AS4: lightweight routing metadata for an active waiting ask alone. */
  ask?: KnownAsk;
}

export type RunBucket = "all" | "active" | "problems";
export type RunScope = "all" | "trigger";

export interface Memory {
  /** A run as its atom says it now: known from here on as that. */
  put(atom: Atom): void;
  /** Forget a single run atom in O(1) (never scans `Memory`). */
  forgetRun(atom: Id): void;
  /** Forget every run whose `run.source` folder was removed. */
  forgetFolder(folder: Id): void;
  get(id: string): Known | undefined;
  at(atom: Id): Known | undefined;
  all(): Known[];
  /** AS5: active waiting asks ordered deterministically (`until` asc nulls last, `asked_at` asc, `id` asc by ASCII bytes); lazily rebuilt when asks change. */
  sortedAsks(): readonly Known[];
  /**
   * AC1: lazily-rebuilt sorted views ordered deterministically by `(updated desc, id asc by ASCII bytes)`,
   * partitioned into `all` vs `trigger`-only buckets and optional `source` filter so non-admins never scan
   * address-begun runs and filtered queries never starve behind finished runs.
   */
  sortedRuns(scope: RunScope, bucket: RunBucket, source?: Id): readonly Known[];
  clear(): void;
  /** RN14: the runs that were over at or before a time, the longest over first, and of two over at one time the one whose id is first by its bytes; of one address or trigger, or of all. */
  overBy(before: number, source: Id | null): Known[];
}

/** AC1, RN1: run IDs are strictly 22-char ASCII, so direct string comparison equals UTF-8 byte order without Buffer allocations. */
export const byBytes = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** AS5: total ordering on active asks (`until` asc nulls last → `asked_at` asc → `id` asc by bytes). */
export function compareAskOrder(a: { until?: number; askedAt: number; id: string }, b: { until?: number; askedAt: number; id: string }): number {
  const au = a.until ?? Number.POSITIVE_INFINITY;
  const bu = b.until ?? Number.POSITIVE_INFINITY;
  if (au !== bu) return au - bu;
  if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt;
  return byBytes(a.id, b.id);
}

/** AC1: total ordering on Activity runs (`updated` desc → `id` asc by ASCII bytes). */
export function compareRunOrder(a: { updated: number; id: string }, b: { updated: number; id: string }): number {
  if (a.updated !== b.updated) return b.updated - a.updated;
  return byBytes(a.id, b.id);
}

export function openMemory(): Memory {
  const known = new Map<string, Known>();
  const atoms = new Map<Id, string>();
  const asks = new Set<string>();
  const activeIds = new Set<string>();
  const problemIds = new Set<string>();
  const triggerIds = new Set<string>();
  const triggerActiveIds = new Set<string>();
  const triggerProblemIds = new Set<string>();
  const bySourceIds = new Map<Id, Set<string>>();

  let sortedAskCache: Known[] | null = null;
  let allCache: Known[] | null = null;
  let activeCache: Known[] | null = null;
  let problemCache: Known[] | null = null;
  let triggerAllCache: Known[] | null = null;
  let triggerActiveCache: Known[] | null = null;
  let triggerProblemCache: Known[] | null = null;
  const bySourceCache = new Map<Id, Known[]>();

  function removeFromBuckets(prev: Known): void {
    allCache = null;
    if (activeIds.delete(prev.id)) activeCache = null;
    if (problemIds.delete(prev.id)) problemCache = null;
    if (triggerIds.delete(prev.id)) triggerAllCache = null;
    if (triggerActiveIds.delete(prev.id)) triggerActiveCache = null;
    if (triggerProblemIds.delete(prev.id)) triggerProblemCache = null;
    const srcSet = bySourceIds.get(prev.source);
    if (srcSet !== undefined) {
      srcSet.delete(prev.id);
      if (srcSet.size === 0) bySourceIds.delete(prev.source);
      bySourceCache.delete(prev.source);
    }
  }

  function addToBuckets(entry: Known): void {
    allCache = null;
    const active = !isOver(entry.state);
    const problem = isProblem(entry.state);
    const isTrig = entry.how === "trigger";
    if (active) {
      activeIds.add(entry.id);
      activeCache = null;
    }
    if (problem) {
      problemIds.add(entry.id);
      problemCache = null;
    }
    if (isTrig) {
      triggerIds.add(entry.id);
      triggerAllCache = null;
      if (active) {
        triggerActiveIds.add(entry.id);
        triggerActiveCache = null;
      }
      if (problem) {
        triggerProblemIds.add(entry.id);
        triggerProblemCache = null;
      }
    }
    let srcSet = bySourceIds.get(entry.source);
    if (srcSet === undefined) {
      srcSet = new Set();
      bySourceIds.set(entry.source, srcSet);
    }
    srcSet.add(entry.id);
    bySourceCache.delete(entry.source);
  }

  function buildSorted(ids: Iterable<string>): Known[] {
    const list: Known[] = [];
    for (const id of ids) {
      const one = known.get(id);
      if (one !== undefined) list.push(one);
    }
    list.sort(compareRunOrder);
    return list;
  }

  return {
    put(atom) {
      const run = runIn(atom);
      const { id, source, how, by, entry, version, digest, file, flow, scope, began, ends, leg, state, until, on, again, tried, owed, over, why, status, said } = run;
      const parsedUpdated = Date.parse(atom.updated_at);
      const updated = Number.isNaN(parsedUpdated) ? began : parsedUpdated;
      const ask: KnownAsk | undefined =
        state === "waiting" && run.ask !== undefined && run.asked_at !== undefined
          ? { at: run.asked_at, ...(run.ask.about === undefined ? {} : { about: run.ask.about }), of: [...run.ask.of] }
          : undefined;
      const prev = known.get(id);
      const hadAsk = asks.has(id);
      if (prev !== undefined) removeFromBuckets(prev);
      const entry_: Known = {
        id,
        source,
        how,
        by,
        entry,
        version,
        digest,
        file,
        flow,
        scope,
        began,
        ends,
        leg,
        state,
        until,
        on,
        again,
        tried,
        owed,
        over,
        why,
        status,
        said,
        atom: atom.id,
        folder: atom.parent_id!,
        revision: atom.revision,
        updated,
        ...(ask === undefined ? {} : { ask }),
      };
      known.set(id, entry_);
      atoms.set(atom.id, id);
      addToBuckets(entry_);
      if (ask !== undefined) {
        asks.add(id);
        sortedAskCache = null;
      } else if (hadAsk) {
        asks.delete(id);
        sortedAskCache = null;
      }
    },
    forgetRun(atom) {
      const id = atoms.get(atom);
      if (id === undefined) return;
      const prev = known.get(id);
      known.delete(id);
      atoms.delete(atom);
      if (prev !== undefined) removeFromBuckets(prev);
      if (asks.delete(id)) sortedAskCache = null;
    },
    forgetFolder(folder) {
      for (const one of [...known.values()]) {
        if (one.folder !== folder) continue;
        known.delete(one.id);
        atoms.delete(one.atom);
        removeFromBuckets(one);
        if (asks.delete(one.id)) sortedAskCache = null;
      }
    },
    get: id => known.get(id),
    at: atom => (atoms.has(atom) ? known.get(atoms.get(atom)!) : undefined),
    all: () => [...known.values()],
    sortedAsks() {
      if (sortedAskCache !== null) return sortedAskCache;
      const list: Known[] = [];
      for (const id of asks) {
        const one = known.get(id);
        if (one?.ask !== undefined) list.push(one);
      }
      list.sort((a, b) => compareAskOrder({ until: a.until, askedAt: a.ask!.at, id: a.id }, { until: b.until, askedAt: b.ask!.at, id: b.id }));
      sortedAskCache = list;
      return list;
    },
    sortedRuns(scope, bucket, source) {
      if (source !== undefined) {
        let cached = bySourceCache.get(source);
        if (cached === undefined) {
          const ids = bySourceIds.get(source);
          if (ids === undefined || ids.size === 0) return [];
          cached = buildSorted(ids);
          bySourceCache.set(source, cached);
        }
        return cached;
      }
      if (scope === "trigger") {
        if (bucket === "active") return (triggerActiveCache ??= buildSorted(triggerActiveIds));
        if (bucket === "problems") return (triggerProblemCache ??= buildSorted(triggerProblemIds));
        return (triggerAllCache ??= buildSorted(triggerIds));
      }
      if (bucket === "active") return (activeCache ??= buildSorted(activeIds));
      if (bucket === "problems") return (problemCache ??= buildSorted(problemIds));
      return (allCache ??= buildSorted(known.keys()));
    },
    clear() {
      known.clear();
      atoms.clear();
      asks.clear();
      activeIds.clear();
      problemIds.clear();
      triggerIds.clear();
      triggerActiveIds.clear();
      triggerProblemIds.clear();
      bySourceIds.clear();
      sortedAskCache = null;
      allCache = null;
      activeCache = null;
      problemCache = null;
      triggerAllCache = null;
      triggerActiveCache = null;
      triggerProblemCache = null;
      bySourceCache.clear();
    },
    overBy: (before, source) =>
      [...known.values()]
        .filter(one => isOver(one.state) && one.over !== undefined && one.over <= before && (source === null || one.source === source))
        .sort((a, b) => a.over! - b.over! || byBytes(a.id, b.id)),
  };
}

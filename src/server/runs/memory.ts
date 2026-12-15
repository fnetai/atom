// RN16, AS4: what an Atom knows of the runs that are kept: of each its id, what began it, its
// file, what it is at, its times, and — for active waiting asks — lightweight routing metadata
// alone (`at`, `about`, `of`); never `say`, `form`, `answers`, `kept`, or `params`.

import type { Atom, Id } from "../../../contract/model";
import { isOver, runIn, type Run } from "./said";

export interface KnownAsk {
  at: number;
  about?: Id;
  of: readonly string[];
}

export interface Known extends Pick<Run, "id" | "source" | "by" | "entry" | "version" | "digest" | "file" | "flow" | "scope" | "ends" | "leg" | "state" | "until" | "on" | "again" | "tried" | "owed" | "over"> {
  /** The run's atom, the folder it lies in, and its revision as this Atom read or wrote it last. */
  atom: Id;
  folder: Id;
  revision: number;
  /** AS4: lightweight routing metadata for an active waiting ask alone. */
  ask?: KnownAsk;
}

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
  /** AS5: active waiting asks ordered deterministically (`until` asc nulls last, `asked_at` asc, `id` asc by bytes); lazily rebuilt when asks change. */
  sortedAsks(): readonly Known[];
  clear(): void;
  /** RN14: the runs that were over at or before a time, the longest over first, and of two over at one time the one whose id is first by its bytes; of one address or trigger, or of all. */
  overBy(before: number, source: Id | null): Known[];
}

export const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** AS5: total ordering on active asks (`until` asc nulls last → `asked_at` asc → `id` asc by bytes). */
export function compareAskOrder(a: { until?: number; askedAt: number; id: string }, b: { until?: number; askedAt: number; id: string }): number {
  const au = a.until ?? Number.POSITIVE_INFINITY;
  const bu = b.until ?? Number.POSITIVE_INFINITY;
  if (au !== bu) return au - bu;
  if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt;
  return byBytes(a.id, b.id);
}

export function openMemory(): Memory {
  const known = new Map<string, Known>();
  const atoms = new Map<Id, string>();
  const asks = new Set<string>();
  let sortedCache: Known[] | null = null;

  return {
    put(atom) {
      const run = runIn(atom);
      const { id, source, by, entry, version, digest, file, flow, scope, ends, leg, state, until, on, again, tried, owed, over } = run;
      const ask: KnownAsk | undefined =
        state === "waiting" && run.ask !== undefined && run.asked_at !== undefined
          ? { at: run.asked_at, ...(run.ask.about === undefined ? {} : { about: run.ask.about }), of: [...run.ask.of] }
          : undefined;
      const prev = known.get(id);
      const hadAsk = asks.has(id);
      const entry_: Known = {
        id,
        source,
        by,
        entry,
        version,
        digest,
        file,
        flow,
        scope,
        ends,
        leg,
        state,
        until,
        on,
        again,
        tried,
        owed,
        over,
        atom: atom.id,
        folder: atom.parent_id!,
        revision: atom.revision,
        ...(ask === undefined ? {} : { ask }),
      };
      known.set(id, entry_);
      atoms.set(atom.id, id);
      if (ask !== undefined) {
        asks.add(id);
        sortedCache = null;
      } else if (hadAsk) {
        asks.delete(id);
        sortedCache = null;
      }
    },
    forgetRun(atom) {
      const id = atoms.get(atom);
      if (id === undefined) return;
      known.delete(id);
      atoms.delete(atom);
      if (asks.delete(id)) sortedCache = null;
    },
    forgetFolder(folder) {
      for (const one of [...known.values()]) {
        if (one.folder !== folder) continue;
        known.delete(one.id);
        atoms.delete(one.atom);
        if (asks.delete(one.id)) sortedCache = null;
      }
    },
    get: id => known.get(id),
    at: atom => (atoms.has(atom) ? known.get(atoms.get(atom)!) : undefined),
    all: () => [...known.values()],
    sortedAsks() {
      if (sortedCache !== null) return sortedCache;
      const list: Known[] = [];
      for (const id of asks) {
        const one = known.get(id);
        if (one?.ask !== undefined) list.push(one);
      }
      list.sort((a, b) => compareAskOrder({ until: a.until, askedAt: a.ask!.at, id: a.id }, { until: b.until, askedAt: b.ask!.at, id: b.id }));
      sortedCache = list;
      return list;
    },
    clear() {
      known.clear();
      atoms.clear();
      asks.clear();
      sortedCache = null;
    },
    overBy: (before, source) =>
      [...known.values()]
        .filter(one => isOver(one.state) && one.over !== undefined && one.over <= before && (source === null || one.source === source))
        .sort((a, b) => a.over! - b.over! || byBytes(a.id, b.id)),
  };
}

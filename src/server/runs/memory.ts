// RN16: what an Atom knows of the runs that are kept: of each its id, what began it, its
// file, what it is at and its times; not what it holds.

import type { Atom, Id } from "../../../contract/model";
import { isOver, runIn, type Run } from "./said";

export interface Known extends Pick<Run, "id" | "source" | "by" | "entry" | "version" | "digest" | "file" | "flow" | "scope" | "ends" | "leg" | "state" | "until" | "on" | "again" | "tried" | "owed" | "over"> {
  /** The run's atom, the folder it lies in, and its revision as this Atom read or wrote it last. */
  atom: Id;
  folder: Id;
  revision: number;
}

export interface Memory {
  /** A run as its atom says it now: known from here on as that. */
  put(atom: Atom): void;
  /** A run's atom, or a folder of runs, that is gone. */
  forget(atom: Id): void;
  get(id: string): Known | undefined;
  at(atom: Id): Known | undefined;
  all(): Known[];
  clear(): void;
  /** RN14: the runs that were over at or before a time, the longest over first, and of two over at one time the one whose id is first by its bytes; of one address or trigger, or of all. */
  overBy(before: number, source: Id | null): Known[];
}

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function openMemory(): Memory {
  const known = new Map<string, Known>();
  const atoms = new Map<Id, string>();
  return {
    put(atom) {
      const run = runIn(atom);
      const { id, source, by, entry, version, digest, file, flow, scope, ends, leg, state, until, on, again, tried, owed, over } = run;
      known.set(id, { id, source, by, entry, version, digest, file, flow, scope, ends, leg, state, until, on, again, tried, owed, over, atom: atom.id, folder: atom.parent_id!, revision: atom.revision });
      atoms.set(atom.id, id);
    },
    forget(atom) {
      const id = atoms.get(atom);
      if (id !== undefined) {
        known.delete(id);
        atoms.delete(atom);
        return;
      }
      for (const one of [...known.values()]) {
        if (one.folder !== atom) continue;
        known.delete(one.id);
        atoms.delete(one.atom);
      }
    },
    get: id => known.get(id),
    at: atom => (atoms.has(atom) ? known.get(atoms.get(atom)!) : undefined),
    all: () => [...known.values()],
    clear() {
      known.clear();
      atoms.clear();
    },
    overBy: (before, source) =>
      [...known.values()]
        .filter(one => isOver(one.state) && one.over !== undefined && one.over <= before && (source === null || one.source === source))
        .sort((a, b) => a.over! - b.over! || byBytes(a.id, b.id)),
  };
}

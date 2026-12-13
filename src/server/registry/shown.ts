// G12: what is answered of a scope, an entry and a version.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable } from "../atoms";
import { marked } from "./places";
import { runsOf, type Runs } from "./runs";

/** G4: what Atom sets in a version's doc. */
export const SET_BY_ATOM = ["name", "type", "files"] as const;
/** G4: what a `doc` may not hold: what Atom sets, what it answers of a version beside its doc (G12), and the mark of a system atom. */
export const RESERVED = [...SET_BY_ATOM, "yanked", "withdrawn", "runs", "system"] as const;

/** Of a scope that the one who asks may not get, its name and nothing else. */
export function shownScope(kernel: Kernel, asker: Asker, scope: Atom): JsonObject {
  return readable(kernel, asker, scope) !== null ? { id: scope.id, name: scope.name } : { name: scope.name };
}

export function shownEntry(entry: Atom): JsonObject {
  return { id: entry.id, name: entry.name, kind: entry.type };
}

/** A version's `doc` as it was published: without what Atom set. */
export function publishedDoc(version: Atom): JsonObject {
  // Made of its entries, not set key by key: a key named `__proto__` is a key as any other.
  return Object.fromEntries(Object.entries(version.doc).filter(([key]) => !(SET_BY_ATOM as readonly string[]).includes(key)));
}

export function shownVersion(version: Atom, marks: { yanked: boolean; withdrawn: boolean; runs?: Runs | null }): JsonObject {
  return {
    id: version.id,
    version: version.name,
    doc: publishedDoc(version),
    files: (version.doc.files ?? {}) as JsonObject,
    yanked: marks.yanked,
    withdrawn: marks.withdrawn,
    // F2: what an administrator let run of it, as the mark says it, to who may edit the entry; whether that still counts is asked where it is run (F4).
    ...(marks.runs === undefined ? {} : { runs: marks.runs === null ? false : { file: marks.runs.file, flows: [...marks.runs.flows] } }),
    published_at: version.created_at,
    published_by: version.created_by,
  };
}

/** F2: what a version runs is told to who may edit its entry: who published it, and the administrators; not to every reader of a public package. */
export function toldRuns(kernel: Kernel, asker: Asker, entry: Atom): boolean {
  return may(kernel, asker, "atom.edit", entry.id);
}

/** G4, G6, G14, G15: a version with its scope and its entry, and its marks as they are now. */
export function shownWhole(kernel: Kernel, asker: Asker, scope: Atom, entry: Atom, version: Atom, told = toldRuns(kernel, asker, entry)): JsonObject {
  const marks = { yanked: marked(kernel, entry.id, "yanked", version.name), withdrawn: marked(kernel, entry.id, "withdrawn", version.name), ...(told ? { runs: runsOf(kernel, entry.id, version.name)?.runs ?? null } : {}) };
  return { scope: shownScope(kernel, asker, scope), entry: shownEntry(entry), version: shownVersion(version, marks) };
}

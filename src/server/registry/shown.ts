// G12: what is answered of a scope, an entry and a version.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";
import { marked } from "./places";

/** G4: what Atom sets in a version's doc. */
export const SET_BY_ATOM = ["name", "type", "files"] as const;
/** G4: what a `doc` may not hold: what Atom sets, what it answers of a version beside its doc (G12), and the mark of a system atom. */
export const RESERVED = [...SET_BY_ATOM, "yanked", "withdrawn", "system"] as const;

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

export function shownVersion(version: Atom, marks: { yanked: boolean; withdrawn: boolean }): JsonObject {
  return {
    id: version.id,
    version: version.name,
    doc: publishedDoc(version),
    files: (version.doc.files ?? {}) as JsonObject,
    yanked: marks.yanked,
    withdrawn: marks.withdrawn,
    published_at: version.created_at,
    published_by: version.created_by,
  };
}

/** G4, G6, G14, G15: a version with its scope and its entry, and its marks as they are now. */
export function shownWhole(kernel: Kernel, asker: Asker, scope: Atom, entry: Atom, version: Atom): JsonObject {
  const marks = { yanked: marked(kernel, entry.id, "yanked", version.name), withdrawn: marked(kernel, entry.id, "withdrawn", version.name) };
  return { scope: shownScope(kernel, asker, scope), entry: shownEntry(entry), version: shownVersion(version, marks) };
}

// G12: what is answered of a scope, an entry and a version.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";

/** G4: what Atom sets in a version's doc, and a `doc` may not hold. */
export const SET_BY_ATOM = ["name", "type", "files", "yanked", "withdrawn"] as const;
/** G4: nor may it mark the version as a system atom. */
export const RESERVED = [...SET_BY_ATOM, "system"] as const;

/** Of a scope or an entry that the one who asks may not get, its name and nothing else. */
function seen(kernel: Kernel, asker: Asker, atom: Atom): boolean {
  return readable(kernel, asker, atom) !== null;
}

export function shownScope(kernel: Kernel, asker: Asker, scope: Atom): JsonObject {
  return seen(kernel, asker, scope) ? { id: scope.id, name: scope.name } : { name: scope.name };
}

export function shownEntry(kernel: Kernel, asker: Asker, entry: Atom): JsonObject {
  return seen(kernel, asker, entry) ? { id: entry.id, name: entry.name, kind: entry.type } : { name: entry.name };
}

/** A version's `doc` as it was published: without what Atom set. */
export function publishedDoc(version: Atom): JsonObject {
  const doc: JsonObject = {};
  for (const [key, value] of Object.entries(version.doc)) if (!(SET_BY_ATOM as readonly string[]).includes(key)) doc[key] = value;
  return doc;
}

export function shownVersion(version: Atom): JsonObject {
  return {
    id: version.id,
    version: version.name,
    doc: publishedDoc(version),
    files: (version.doc.files ?? {}) as JsonObject,
    yanked: version.doc.yanked === true,
    withdrawn: version.doc.withdrawn === true,
    published_at: version.created_at,
    published_by: version.created_by,
  };
}

/** G4, G6, G14, G15: a version with its scope and its entry. */
export function shownWhole(kernel: Kernel, asker: Asker, scope: Atom, entry: Atom, version: Atom): JsonObject {
  return { scope: shownScope(kernel, asker, scope), entry: shownEntry(kernel, asker, entry), version: shownVersion(version) };
}

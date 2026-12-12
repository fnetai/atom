// G11 to G14: reading asks `atom.get`. An entry answers its versions, the highest first; a
// version is read by its number, or as the highest that satisfies a range.

import { AtomError, PAGE_BYTES, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";
import { answer, type Handler } from "../serve";
import { namedBy, type Registry } from "./asked";
import { placeOf, versionsOf } from "./places";
import { readRange, satisfies } from "./ranges";
import { shownEntry, shownScope, shownVersion, shownWhole } from "./shown";
import { order, readVersion } from "./versions";

/** G13: a page of versions has 20 unless said, and at most 100. */
export const VERSIONS_PAGE = 20;
export const VERSIONS_PAGE_LIMIT = 100;
/** G13: how many versions one answer looks at before it answers with what it has, as a list of atoms does (P11). */
export const VERSIONS_LOOK = 1000;

function notFound(): AtomError {
  return new AtomError("atom.not_found");
}

/** G13: `?limit=` and `?after=`. */
function pageOf(req: Request): { limit: number; after: ReturnType<typeof readVersion> } {
  const query = new URL(req.url).searchParams;
  const limit = query.get("limit");
  const after = query.get("after");
  if (limit !== null && (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > VERSIONS_PAGE_LIMIT)) throw new AtomError("input.invalid", `limit: 1 to ${VERSIONS_PAGE_LIMIT}`);
  const below = after === null ? null : readVersion(after);
  if (after !== null && below === null) throw new AtomError("input.invalid", "after: a version");
  return { limit: limit === null ? VERSIONS_PAGE : Number(limit), after: below };
}

/** H19: what a version adds to a page: the bytes of its doc. */
function weight(version: Atom): number {
  return Buffer.byteLength(JSON.stringify(version.doc));
}

/** G13: the versions of an entry that the one who asks may get, the highest first, a page at a time. */
function listed(kernel: Kernel, asker: Asker, scope: Atom, entry: Atom, page: ReturnType<typeof pageOf>): Response {
  const versions: JsonObject[] = [];
  let next: string | null = null;
  let bytes = 0;
  let looked = 0;
  let last: string | null = null;
  for (const { name, version } of versionsOf(kernel, entry.id)) {
    if (page.after !== null && order(version, page.after) >= 0) continue;
    // P11: who may see little of a long list gets a short page, and where to go on.
    if (looked === VERSIONS_LOOK) {
      next = last;
      break;
    }
    looked++;
    const atom = readable(kernel, asker, kernel.child(entry.id, name));
    if (atom !== null) {
      // The page is full, and this one shows there is more below it.
      if (versions.length === page.limit || (versions.length > 0 && bytes + weight(atom) > PAGE_BYTES)) {
        next = last;
        break;
      }
      bytes += weight(atom);
      versions.push(shownVersion(atom));
    }
    last = name;
  }
  return answer({ scope: shownScope(kernel, asker, scope), entry: shownEntry(kernel, asker, entry), versions, next });
}

/** `GET /api/v1/registry/@scope/name`: `{ scope, entry, versions, next }`. */
export function seeEntry(at: Registry): Handler {
  return (req, params) => {
    const asker = at.askerOf(req);
    const { scope, name } = namedBy(params);
    const page = pageOf(req);
    return at.kernel.reading(() => {
      const place = placeOf(at.kernel, scope, name);
      const entry = readable(at.kernel, asker, place.entry);
      if (entry === null) throw notFound();
      return listed(at.kernel, asker, place.scope!, entry, page);
    });
  };
}

/** G14: the version a number names, taken back or withdrawn or not; or the highest a range gives that is neither. */
function found(kernel: Kernel, asker: Asker, entry: Atom, what: string): Atom {
  if (readVersion(what) !== null) {
    const exact = readable(kernel, asker, kernel.child(entry.id, what));
    if (exact === null) throw notFound();
    return exact;
  }
  const range = readRange(what)!;
  for (const { name, version } of versionsOf(kernel, entry.id)) {
    if (!satisfies(version, range)) continue;
    // G11: a version that may not be got is not there: a range does not give it.
    const atom = readable(kernel, asker, kernel.child(entry.id, name));
    if (atom !== null && atom.doc.yanked !== true && atom.doc.withdrawn !== true) return atom;
  }
  throw notFound();
}

/** `GET /api/v1/registry/@scope/name/<version or range>`: `{ scope, entry, version }`. */
export function seeVersion(at: Registry): Handler {
  return (req, params) => {
    const asker = at.askerOf(req);
    const { scope, name } = namedBy(params);
    const what = params.what!;
    if (readVersion(what) === null && readRange(what) === null) throw new AtomError("input.invalid", "a version or a range");
    return at.kernel.reading(() => {
      const place = placeOf(at.kernel, scope, name);
      // W3: a name that is not there costs the asking one that is there costs.
      if (place.entry === null) {
        readable(at.kernel, asker, null);
        throw notFound();
      }
      return answer(shownWhole(at.kernel, asker, place.scope!, place.entry, found(at.kernel, asker, place.entry, what)));
    });
  };
}

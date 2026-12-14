// SC8 to SC11 (the-shell-screens.md): `POST /api/v1/search` with `{ q, limit? }` finds atoms by
// their names, best first, among what the one who asks may see as Files shows it. A person's
// request: a session with its guard, or a token of theirs that names `atom.get` and no atoms;
// never the guest, never an app's token (SH18), which is told nothing above its place.

import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, Place } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { SECRET_FOLDERS, type AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { directoryOf } from "../directory";
import { answer, type Handler } from "../serve";

/** What a search answers of an atom: what it is, and the names of the atoms on its way. */
interface Seen {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
}

/** SC8: the body, `{ q, limit? }`; anything else is `input.invalid`. */
function saidBy(body: JsonObject): { q: string; limit: number | undefined } {
  const keys = Object.keys(body);
  if (!keys.every(key => key === "q" || key === "limit") || typeof body.q !== "string" || (body.limit !== undefined && typeof body.limit !== "number")) {
    throw new AtomError("input.invalid", "{ q, limit? }: the text looked for, and how many at most");
  }
  return { q: body.q, limit: body.limit as number | undefined };
}

/** SC8: who may search: a person, in a session or by a token of theirs that names atom.get and no atoms. */
function searching(asker: Asker): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
  if (asker.how === "token" && (asker.scope === undefined || asker.scope.atoms !== null || !asker.scope.permissions.includes("atom.get"))) {
    throw new AtomError("permission.denied", "atom.get");
  }
}

/**
 * The names of the atoms on each found atom's way, each atom read once. SC8: the way of an atom
 * in the asker's own directory starts at that directory: nothing above what was asked is named.
 */
function namesOf(kernel: Kernel, atoms: Atom[], own: Id | undefined): Seen[] {
  const known = new Map<Id, string>(atoms.map(atom => [atom.id, atom.name]));
  return atoms.map(atom => {
    const at = own === undefined ? -1 : atom.path.indexOf(own);
    const path = at === -1 ? atom.path : atom.path.slice(at);
    const names = path.map(id => {
      let name = known.get(id);
      if (name === undefined) {
        name = kernel.get(id)?.name ?? "";
        known.set(id, name);
      }
      return name;
    });
    return { id: atom.id, name: atom.name, type: atom.type, path, names };
  });
}

/** `POST /api/v1/search`. */
export function search(kernel: Kernel, askerOf: AskerOf, guard: Guard): Handler {
  return async req => {
    const asker = askerOf(req);
    searching(asker);
    // W11: a session's search comes from Atom's own pages, with the guard.
    guard(req, asker);
    const said = saidBy(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large"));
    const found = kernel.reading(() => {
      // SC10: nothing at or below a secret folder, whatever the index holds; A33: of a token, what it
      // may get, on the atom and every atom on its way, as Files would show it (a system atom where
      // it names system.get). Asked inside the search, before anything is counted.
      const secret = new Set(SECRET_FOLDERS.map(urn => kernel.byUrn(urn)?.id).filter((id): id is Id => id !== undefined));
      const scope = asker.scope;
      const also = (place: Place): boolean => !secret.has(place.id) && (scope === undefined || scope.permissions.includes(place.system ? "system.get" : "atom.get"));
      // SC10, UX9: the asker's own directory, found here from who asks, never from the request.
      const own = directoryOf(kernel, asker.user)?.id;
      const { atoms, more } = kernel.findAs(asker.user, "atom.get", said.q, said.limit, also, own);
      return { atoms: namesOf(kernel, atoms, own), more };
    });
    return answer(found);
  };
}

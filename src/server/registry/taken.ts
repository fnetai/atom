// G15: a version is taken back, or withdrawn; never removed, and never changed: each is a
// mark beside it, an atom of its own under the entry, named `yanked:<version>` or
// `withdrawn:<version>`. Who made the mark, and when, is who took the version back. Taken
// back, a version is still read by its number and given by no range; withdrawn, by the
// administrators alone, it keeps its number from being published again.

import { forgetApp } from "../apps/consent";
import { clearVersionSecrets } from "../vault/bindings";
import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, type Asker } from "../asker";
import { bodyOf, changing, mayDo, need, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler, type Params } from "../serve";
import { isAdministrator } from "../store/users";
import { changedBy, namedBy, onlyKeys, signedIn, versionBy, type Registry } from "./asked";
import { gone, release } from "./files/waiting";
import { MARK, markName, placeOf, type Mark } from "./places";
import { shownWhole } from "./shown";

/** W3: the version a request names, whose entry the one who asks may get, with its scope and its entry. */
export function named(kernel: Kernel, asker: Asker, params: Params): { scope: Atom; entry: Atom; version: Atom } {
  const { scope, name } = namedBy(params);
  const place = placeOf(kernel, scope, name, versionBy(params));
  const entry = need(kernel, asker, place.entry);
  if (place.version === null) throw new AtomError("atom.not_found");
  return { scope: place.scope!, entry, version: place.version };
}

/** The mark made, or taken off, when it is not as wanted already; whether anything changed. */
function mark(kernel: Kernel, asker: Asker, entry: Atom, version: Atom, which: Mark, wanted: boolean): boolean {
  const there = kernel.child(entry.id, markName(which, version.name));
  if (wanted && there === null) kernel.create({ parent_id: entry.id, doc: { name: markName(which, version.name), type: MARK } }, asker.user);
  // SH16: a version taken back or withdrawn is no app: every user's choices of it and consents to it go.
  const app = wanted ? kernel.child(entry.id, markName("app", version.name)) : null;
  if (app !== null) forgetApp(kernel, app.id);
  if (!wanted && there !== null) kernel.remove(there.id);
  return wanted === (there === null);
}

/** `PUT …/<version>/yanked` with `{ yanked: true | false }`, asking `atom.edit` on the version. */
export function yank(at: Registry): Handler {
  return async (req, params) => {
    const asker = changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["yanked"]);
    if (typeof body.yanked !== "boolean") throw new AtomError("input.invalid", "yanked: true or false");
    return changing(at.kernel, asker, () => {
      const { scope, entry, version } = named(at.kernel, asker, params);
      signedIn(asker, "atom.edit");
      mayDo(at.kernel, asker, "atom.edit", version);
      mark(at.kernel, asker, entry, version, "yanked", body.yanked as boolean);
      return answer(shownWhole(at.kernel, asker, scope, entry, version));
    });
  };
}

/**
 * `PUT …/<version>/withdrawn` with `{ withdrawn: true }`: asked of a member of the
 * administrators and of nobody else, whatever is granted; with a token, one of such a
 * member that names `atom.delete` and reaches the entry (A33). It is not undone.
 */
export function withdraw(at: Registry): Handler {
  return async (req, params) => {
    const asker = changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["withdrawn"]);
    if (body.withdrawn !== true) throw new AtomError("input.invalid", "withdrawn: true");
    const answered = changing(at.kernel, asker, () => {
      const { scope, entry, version } = named(at.kernel, asker, params);
      const may = asker.how !== "guest" && isAdministrator(at.kernel, asker.user) && (asker.scope === undefined || within(at.kernel, asker.scope, "atom.delete", version));
      if (!may) throw new AtomError("permission.denied", "atom.delete");
      // G15, G21, VT5: its archives are its no more, and its secret bindings go in the same transaction.
      if (mark(at.kernel, asker, entry, version, "withdrawn", true)) {
        for (const held of Object.values((version.doc.files ?? {}) as Record<string, { digest: string }>)) release(at.kernel, held.digest);
      }
      clearVersionSecrets(at.kernel, entry.id, version.name);
      return answer(shownWhole(at.kernel, asker, scope, entry, version));
    });
    // G21: the bytes of an archive nothing names any more go, once the transaction has held.
    gone(at.kernel, at.archives.files);
    return answered;
  };
}

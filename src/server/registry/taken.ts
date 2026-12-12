// G15: a version is taken back, or withdrawn; never removed. Taken back, it is still read by
// its number and given by no range; withdrawn, by the administrators alone, it keeps its
// number from being published again.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, type Asker } from "../asker";
import { bodyOf, changing, mayDo, need, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler, type Params } from "../serve";
import { isAdministrator } from "../store/users";
import { changedBy, namedBy, onlyKeys, versionBy, type Registry } from "./asked";
import { placeOf } from "./places";
import { shownWhole } from "./shown";

/** W3: the version a request names, which the one who asks may get, with its scope and its entry. */
function named(kernel: Kernel, asker: Asker, params: Params): { scope: Atom; entry: Atom; version: Atom } {
  const { scope, name } = namedBy(params);
  const place = placeOf(kernel, scope, name, versionBy(params));
  return { scope: place.scope!, entry: place.entry!, version: need(kernel, asker, place.version) };
}

/** The version with one of its marks set, when it was not; who did it is who changed the atom. */
function marked(kernel: Kernel, asker: Asker, version: Atom, mark: "yanked" | "withdrawn", value: boolean): Atom {
  if ((version.doc[mark] === true) === value) return version;
  return kernel.update(version.id, { doc: { ...version.doc, [mark]: value } }, asker.user);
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
    return changing(at.kernel, () => {
      const { scope, entry, version } = named(at.kernel, asker, params);
      mayDo(at.kernel, asker, "atom.edit", version);
      return answer(shownWhole(at.kernel, asker, scope, entry, marked(at.kernel, asker, version, "yanked", body.yanked as boolean)));
    });
  };
}

/**
 * `PUT …/<version>/withdrawn` with `{ withdrawn: true }`: asked of a member of the
 * administrators and of nobody else, whatever is granted; with a token, one of such a
 * member that names `atom.delete` and reaches the version (A33). It is not undone.
 */
export function withdraw(at: Registry): Handler {
  return async (req, params) => {
    const asker = changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["withdrawn"]);
    if (body.withdrawn !== true) throw new AtomError("input.invalid", "withdrawn: true");
    return changing(at.kernel, () => {
      const { scope, entry, version } = named(at.kernel, asker, params);
      const may = asker.how !== "guest" && isAdministrator(at.kernel, asker.user) && (asker.scope === undefined || within(at.kernel, asker.scope, "atom.delete", version));
      if (!may) throw new AtomError("permission.denied", "atom.delete");
      return answer(shownWhole(at.kernel, asker, scope, entry, marked(at.kernel, asker, version, "withdrawn", true)));
    });
  };
}

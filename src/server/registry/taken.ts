// G15: a version is taken back, or withdrawn; never removed, and never changed: each is a
// mark beside it, an atom of its own under the entry, named `yanked:<version>` or
// `withdrawn:<version>`. Who made the mark, and when, is who took the version back. Taken
// back, a version is still read by its number and given by no range; withdrawn, by the
// administrators alone, it keeps its number from being published again.

import { forgetApp } from "../apps/consent";
import { clearVersionSecrets } from "../vault/bindings";
import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, within, type Asker } from "../asker";
import { bodyOf, changing, mayDo, need, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler, type Params } from "../serve";
import { isAdministrator } from "../store/users";
import { changedBy, namedBy, onlyKeys, signedIn, versionBy, type Registry } from "./asked";
import { gone, release } from "./files/waiting";
import { refuseBuiltinScope } from "./kept";
import { isBuiltinScope } from "./names";
import { MARK, markName, placeOf, type Mark } from "./places";
import { shownWhole } from "./shown";

/** W3: the version a request names, whose entry the one who asks may get, with its scope and its entry. */
export async function named(kernel: KernelReader, asker: Asker, params: Params): Promise<{ scope: Atom; entry: Atom; version: Atom }> {
  const { scope, name } = namedBy(params);
  const place = await placeOf(kernel, scope, name, versionBy(params));
  const entry = await need(kernel, asker, place.entry);
  if (place.version === null) throw new AtomError("atom.not_found");
  return { scope: place.scope!, entry, version: place.version };
}

/** The mark made, or taken off, when it is not as wanted already; whether anything changed. */
async function mark(kernel: KernelWriter, asker: Asker, entry: Atom, version: Atom, which: Mark, wanted: boolean): Promise<boolean> {
  const there = await kernel.child(entry.id, markName(which, version.name));
  if (wanted && there === null) await kernel.create({ parent_id: entry.id, doc: { name: markName(which, version.name), type: MARK } }, askedBy(asker));
  // SH16: a version taken back or withdrawn is no app: every user's choices of it and consents to it go.
  const app = wanted ? await kernel.child(entry.id, markName("app", version.name)) : null;
  if (app !== null) await forgetApp(kernel, app.id);
  if (!wanted && there !== null) await kernel.remove(there.id);
  return wanted === (there === null);
}

/** `PUT …/<version>/yanked` with `{ yanked: true | false }`, asking `atom.edit` on the version. */
export function yank(at: Registry): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    const { scope } = namedBy(params);
    versionBy(params);
    if (isBuiltinScope(scope)) {
      signedIn(asker, "atom.edit");
      refuseBuiltinScope(scope);
    }
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["yanked"]);
    if (typeof body.yanked !== "boolean") throw new AtomError("input.invalid", "yanked: true or false");
    let logLine: string | null = null;
    const res = await changing(at.kernel, asker, async tx => {
      const { scope, entry, version } = await named(tx, asker, params);
      signedIn(asker, "atom.edit");
      await mayDo(tx, asker, "atom.edit", version);
      const changed = await mark(tx, asker, entry, version, "yanked", body.yanked as boolean);
      if (changed) logLine = `registry: ${body.yanked ? "yanked" : "unyanked"} ${entry.id}@${version.name}`;
      return answer(await shownWhole(tx, asker, scope, entry, version));
    });
    if (res.status < 400 && logLine !== null) at.log?.info(logLine);
    return res;
  };
}

/**
 * `PUT …/<version>/withdrawn` with `{ withdrawn: true }`: asked of a member of the
 * administrators and of nobody else, whatever is granted; with a token, one of such a
 * member that names `atom.delete` and reaches the entry (A33). It is not undone.
 */
export function withdraw(at: Registry): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    const { scope } = namedBy(params);
    versionBy(params);
    if (isBuiltinScope(scope)) {
      signedIn(asker, "atom.delete");
      refuseBuiltinScope(scope);
    }
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["withdrawn"]);
    if (body.withdrawn !== true) throw new AtomError("input.invalid", "withdrawn: true");
    let logLine: string | null = null;
    const answered = await changing(at.kernel, asker, async tx => {
      const { scope, entry, version } = await named(tx, asker, params);
      const may =
        asker.how !== "guest" &&
        (await isAdministrator(tx, asker)) &&
        (asker.scope === undefined || (await within(tx, asker.scope, "atom.delete", version)));
      if (!may) throw new AtomError("permission.denied", "atom.delete");
      // G15, G21, VT5: its archives are its no more, and its secret bindings go in the same transaction.
      if (await mark(tx, asker, entry, version, "withdrawn", true)) {
        logLine = `registry: withdrawn ${entry.id}@${version.name}`;
        for (const held of Object.values((version.doc.files ?? {}) as Record<string, { digest: string }>)) await release(tx, at.archives.files, held.digest);
      }
      await clearVersionSecrets(tx, entry.id, version.name);
      return answer(await shownWhole(tx, asker, scope, entry, version));
    });
    if (answered.status < 400 && logLine !== null) at.log?.info(logLine);
    // G21, CL8: the bytes of an archive nothing names any more go (or respect 20-min grace on shared storage), once the transaction has held.
    await gone(at.kernel, at.archives.files, at.archives.now(), at.archives.uploadMs);
    return answered;
  };
}

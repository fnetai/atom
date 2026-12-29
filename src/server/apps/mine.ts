// SH15: what a user chose and consented to, asked and changed by the user alone, in a session
// with its guard: `GET /api/v1/me/apps`, `PUT` and `DELETE /api/v1/me/apps/<id>`.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { readable } from "../atoms";
import { everyOne, TOKEN } from "../store/folders";
import { bodyOf, changing, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import { CHOICE, CONSENT, choose, records, takeBack } from "./consent";
import { manifestFor } from "./builtin";
import { appById, appByMarkOrEntry, appsOfEntry, entryAppMarks, isShippedBuiltin } from "./marks";
import { AppRefusal } from "./refusal";
import { clearUserAppPendingConsents, forgetUserAppTokens } from "./tokens";

export interface Mine {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
}

/** True when `user` holds any choice, consent, or token for `entryId` or `markIds`. */
async function userHoldsAppState(tx: KernelReader, user: Id, entryId: Id, markIds: readonly Id[]): Promise<boolean> {
  const choiceIds = new Set<Id>([entryId, ...markIds]);
  const markSet = new Set<Id>(markIds);
  const hasRecord = (await records(tx, user)).some(
    atom =>
      typeof atom.doc.app === "string" &&
      (atom.type === CHOICE ? choiceIds.has(atom.doc.app) : atom.type === CONSENT && markSet.has(atom.doc.app)),
  );
  if (hasRecord) return true;
  return (await everyOne(tx, "tokens", user, TOKEN)).some(tok => typeof tok.doc.app === "string" && markSet.has(tok.doc.app));
}

/** A34: a session, and for a change its guard (W11). No token, an app's least of all. */
async function session(at: Mine, req: Request, change: boolean): Promise<Asker> {
  const asker = await at.askerOf(req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  if (change) at.guard(req, asker);
  return asker;
}

/** `GET /api/v1/me/apps`: the user's choices and consents; a consent whose place is gone says `place: null`. */
export function myApps(at: Mine): Handler {
  return async req => {
    const asker = await session(at, req, false);
    return await at.kernel.reading(async tx => {
      const all = await records(tx, asker.user);
      const chosen = all.filter(atom => atom.type === CHOICE).map(atom => ({ type: atom.name, app: atom.doc.app }));
      const consents = [];
      for (const atom of all) {
        if (atom.type !== CONSENT) continue;
        consents.push({
          app: atom.doc.app,
          place: (await readable(tx, asker, await tx.get(String(atom.doc.place)))) === null ? null : atom.doc.place,
          grants: atom.doc.grants,
          at: atom.doc.at,
        });
      }
      return answer({ chosen, consents });
    });
  };
}

/**
 * `PUT /api/v1/me/apps/<id>` with `{ default_for: [types] }`: replaces the user's choices for the app
 * (keyed by app entry ID, not version mark; `<id>` may be an active mark ID or entry ID).
 * Passing `{ default_for: [] }` takes back every choice of the app without losing any consent (SH15).
 */
export function chooseApp(at: Mine): Handler {
  return async (req, params) => {
    const asker = await session(at, req, true);
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    if (Object.keys(body).some(key => key !== "default_for")) throw new AtomError("input.invalid", "{ default_for: [types] }");
    const manifest = manifestFor(at.kernel);
    return await changing(at.kernel, asker, async tx => {
      const app = await appByMarkOrEntry(tx, params.id!, manifest);
      if (app === null) throw new AtomError("atom.not_found");
      const canReadEntry = (await readable(tx, asker, app.entry)) !== null;
      if (!canReadEntry) {
        const clearing = Array.isArray(body.default_for) && body.default_for.length === 0;
        if (!clearing) throw new AtomError("atom.not_found");
        const found = await entryAppMarks(tx, app.entry.id);
        const allMarkIds = found !== null ? found.marks.map(m => m.id) : [app.mark.id];
        if (!(await userHoldsAppState(tx, asker.user, app.entry.id, allMarkIds))) {
          throw new AtomError("atom.not_found");
        }
      }
      const versions = await appsOfEntry(tx, app.entry.id, manifest);
      const allowedOpens = new Set<string>(versions.flatMap(v => v.let.opens));
      const types = body.default_for;
      if (!Array.isArray(types) || !types.every(type => typeof type === "string" && allowedOpens.has(type)) || new Set(types).size !== types.length) {
        throw new AppRefusal("default_for");
      }
      await choose(tx, asker.user, app.entry.id, types as string[], versions.map(v => v.mark.id));
      return answer({ app: app.entry.id, default_for: types });
    });
  };
}

/** `DELETE /api/v1/me/apps/<id>`: takes back choices and consents across every `app:` mark of the entry; for outside apps, ends tokens and frame keys too, and for built-in apps drops `pending_consent` (SH15). */
export function forgetMine(at: Mine): Handler {
  return async (req, params) => {
    const asker = await session(at, req, true);
    const manifest = manifestFor(at.kernel);
    return await changing(at.kernel, asker, async tx => {
      const byMark = await appById(tx, params.id!, manifest);
      if (byMark !== null) {
        const canReadEntry = (await readable(tx, asker, byMark.entry)) !== null;
        if (!canReadEntry && !(await userHoldsAppState(tx, asker.user, byMark.entry.id, [byMark.mark.id]))) {
          throw new AtomError("atom.not_found");
        }
        await takeBack(tx, asker.user, byMark.entry.id, [byMark.mark.id]);
        if (await isShippedBuiltin(tx, byMark, manifest)) {
          await clearUserAppPendingConsents(tx, asker.user, [byMark.mark.id]);
        } else {
          await forgetUserAppTokens(tx, asker.user, [byMark.mark.id]);
        }
        return answer({ app: params.id! });
      }
      const found = await entryAppMarks(tx, params.id!);
      if (found === null || found.marks.length === 0) throw new AtomError("atom.not_found");
      const allMarkIds = found.marks.map(m => m.id);
      const canReadEntry = (await readable(tx, asker, found.entry)) !== null;
      if (!canReadEntry && !(await userHoldsAppState(tx, asker.user, found.entry.id, allMarkIds))) {
        throw new AtomError("atom.not_found");
      }
      const active = await appsOfEntry(tx, found.entry.id, manifest);
      const builtinIds = new Set<Id>();
      for (const app of active) {
        if (await isShippedBuiltin(tx, app, manifest)) builtinIds.add(app.mark.id);
      }
      await takeBack(tx, asker.user, found.entry.id, allMarkIds);
      const outsideMarkIds = allMarkIds.filter(id => !builtinIds.has(id));
      const builtinMarkIds = allMarkIds.filter(id => builtinIds.has(id));
      await forgetUserAppTokens(tx, asker.user, outsideMarkIds);
      await clearUserAppPendingConsents(tx, asker.user, builtinMarkIds);
      return answer({ app: params.id! });
    });
  };
}

// SH15: what a user chose and consented to, asked and changed by the user alone, in a session
// with its guard: `GET /api/v1/me/apps`, `PUT` and `DELETE /api/v1/me/apps/<id>`.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, changing, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import { CHOICE, CONSENT, choose, records, takeBack } from "./consent";
import { manifestFor } from "./builtin";
import { appById, appByMarkOrEntry, appsOfEntry, isShippedBuiltin } from "./marks";
import { AppRefusal } from "./refusal";
import { forgetUserAppTokens } from "./tokens";

export interface Mine {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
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
          place: (await tx.get(String(atom.doc.place))) === null ? null : atom.doc.place,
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

/** `DELETE /api/v1/me/apps/<id>`: the user's choices of the app and consents to it, taken back; for outside apps, ends openings too (SH15). */
export function forgetMine(at: Mine): Handler {
  return async (req, params) => {
    const asker = await session(at, req, true);
    const manifest = manifestFor(at.kernel);
    return await changing(at.kernel, asker, async tx => {
      const byMark = await appById(tx, params.id!, manifest);
      if (byMark !== null) {
        await takeBack(tx, asker.user, byMark.entry.id, [byMark.mark.id]);
        if (!(await isShippedBuiltin(tx, byMark, manifest))) {
          await forgetUserAppTokens(tx, asker.user, [byMark.mark.id]);
        }
        return answer({ app: params.id! });
      }
      const versions = await appsOfEntry(tx, params.id!, manifest);
      if (versions.length === 0) throw new AtomError("atom.not_found");
      await takeBack(tx, asker.user, versions[0]!.entry.id, versions.map(v => v.mark.id));
      const outsideMarkIds: Id[] = [];
      for (const app of versions) {
        if (!(await isShippedBuiltin(tx, app, manifest))) outsideMarkIds.push(app.mark.id);
      }
      await forgetUserAppTokens(tx, asker.user, outsideMarkIds);
      return answer({ app: params.id! });
    });
  };
}

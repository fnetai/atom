// SH15: what a user chose and consented to, asked and changed by the user alone, in a session
// with its guard: `GET /api/v1/me/apps`, `PUT` and `DELETE /api/v1/me/apps/<id>`.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, changing, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import { CHOICE, CONSENT, choose, records, takeBack } from "./consent";
import { appById } from "./marks";
import { AppRefusal } from "./refusal";

export interface Mine {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
}

/** A34: a session, and for a change its guard (W11). No token, an app's least of all. */
function session(at: Mine, req: Request, change: boolean): Asker {
  const asker = at.askerOf(req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  if (change) at.guard(req, asker);
  return asker;
}

/** `GET /api/v1/me/apps`: the user's choices and consents; a consent whose place is gone says `place: null`. */
export function myApps(at: Mine): Handler {
  return req => {
    const asker = session(at, req, false);
    return at.kernel.reading(() => {
      const all = records(at.kernel, asker.user);
      const chosen = all.filter(atom => atom.type === CHOICE).map(atom => ({ type: atom.name, app: atom.doc.app }));
      const consents = all
        .filter(atom => atom.type === CONSENT)
        .map(atom => ({ app: atom.doc.app, place: at.kernel.get(String(atom.doc.place)) === null ? null : atom.doc.place, grants: atom.doc.grants, at: atom.doc.at }));
      return answer({ chosen, consents });
    });
  };
}

/** `PUT /api/v1/me/apps/<id>` with `{ default_for: [types] }`: the app is the user's choice for those types, each one it opens. */
export function chooseApp(at: Mine): Handler {
  return async (req, params) => {
    const asker = session(at, req, true);
    const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    if (Object.keys(body).some(key => key !== "default_for")) throw new AtomError("input.invalid", "{ default_for: [types] }");
    return changing(at.kernel, asker, () => {
      const app = appById(at.kernel, params.id!);
      if (app === null) throw new AtomError("atom.not_found");
      const types = body.default_for;
      if (!Array.isArray(types) || !types.every(type => typeof type === "string" && app.let.opens.includes(type)) || new Set(types).size !== types.length) throw new AppRefusal("default_for");
      choose(at.kernel, asker.user, app.mark.id, types as string[]);
      return answer({ app: app.mark.id, default_for: types });
    });
  };
}

/** `DELETE /api/v1/me/apps/<id>`: the user's choices of the app and consents to it, taken back. */
export function forgetMine(at: Mine): Handler {
  return (req, params) => {
    const asker = session(at, req, true);
    return changing(at.kernel, asker, () => {
      if (appById(at.kernel, params.id!) === null) throw new AtomError("atom.not_found");
      takeBack(at.kernel, asker.user, params.id!);
      return answer({ app: params.id! });
    });
  };
}

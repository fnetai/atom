// SH10, SH13: opening an atom in an app: `POST /api/v1/apps/<id>/open` with `{ atom, consent? }`,
// in a session with its guard, answers `{ frame, token, ends }`. What the user may get, what the
// app opens and what the user consented to are asked; then a token and a frame are made.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { writingAs, type Asker } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import { consent, consented, needsConsent } from "./consent";
import { manifestFor, type BuiltinAppSpec } from "./builtin";
import { appById, type App } from "./marks";
import { appsFor } from "./list";
import { openFor } from "./tokens";

const READING = ["atom.get", "atom.list"];

export interface Opening {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
}

/** The body: an atom's id, and the place consented for, where one is. */
function saidBy(body: JsonObject): { atom: string; consent: string | null } {
  const keys = Object.keys(body);
  if (!keys.every(key => key === "atom" || key === "consent") || typeof body.atom !== "string" || (body.consent !== undefined && typeof body.consent !== "string")) {
    throw new AtomError("input.invalid", "{ atom, consent? }: the id of the atom, and of the place consented for");
  }
  return { atom: body.atom, consent: (body.consent as string | undefined) ?? null };
}

/** SH10: the app, and the atom the one who asks may get, of a type it opens or one it extends; else not there alike. */
async function found(kernel: KernelReader, asker: Asker, id: string, atomId: string, manifest: readonly BuiltinAppSpec[]): Promise<{ app: App; atom: Atom }> {
  const app = await appById(kernel, id, manifest);
  const atom = await readable(kernel, asker, await kernel.get(atomId));
  if (app === null || atom === null || (await appsFor(kernel, [app], atom)).length === 0) throw new AtomError("atom.not_found");
  return { app, atom };
}

/** `POST /api/v1/apps/<id>/open`. */
export function openApp(at: Opening): Handler {
  const { kernel } = at;
  return async (req, params) => {
    const asker = await at.askerOf(req);
    // SH10: in a session, with its guard: no token opens an app, an app's least of all.
    if (asker.how !== "session" || asker.session === undefined) throw new AtomError("session.unknown");
    at.guard(req, asker);
    const said = saidBy(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large"));
    const manifest = manifestFor(kernel);
    const opened = await writingAs(kernel, asker, async tx => {
      const { app, atom } = await found(tx, asker, params.id!, said.atom, manifest);
      let permissions = app.let.grants.filter(grant => READING.includes(grant));
      if (await needsConsent(tx, app, atom)) {
        if (!(await consented(tx, asker.user, app, atom))) {
          // SH13: consent is for the atom or its parent, which the one who asks may get.
          const place = said.consent;
          const may = place !== null && (place === atom.id || place === atom.parent_id) && (await readable(tx, asker, await tx.get(place))) !== null;
          if (!may) throw new AtomError("app.unconsented");
          await consent(tx, asker.user, app, place);
        }
        permissions = [...app.let.grants];
      }
      const made = await openFor(tx, asker.user, asker.session!, app.mark.id, atom.id, permissions, Date.now(), manifest);
      return { ...made, app: app.mark.id };
    });
    return answer({ frame: `/api/v1/apps/${opened.app}/frames/${opened.key}/`, token: opened.token, ends: new Date(opened.ends).toISOString() });
  };
}

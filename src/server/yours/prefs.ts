// FL2: per-user shell preferences (`GET` / `PUT /api/v1/me/prefs`), stored at fixed child name
// `prefs` of type `user.prefs` under the user's own `sign-in` folder (`W14`, `A35`), session-only.

import { AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { writingAs } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { onlyKeys } from "../registry/asked";
import { answer, type Handler } from "../serve";
import { guarded, type Gate } from "../signin/gate";
import { askerOf as realAskerOf } from "../signin/who";
import { folderOf } from "../store/folders";

export const PREFS = "user.prefs";
const PREFS_NAME = "prefs";

export interface UserPrefs {
  show_system_atoms: boolean;
}

/** Reads a user's persisted preferences from `sign-in/<user>/prefs`, defaulting cleanly when absent. */
export async function prefsOf(kernel: KernelReader, user: Id): Promise<UserPrefs> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return { show_system_atoms: false };
  const atom = await kernel.child(folder.id, PREFS_NAME);
  if (atom === null || atom.type !== PREFS) return { show_system_atoms: false };
  return { show_system_atoms: atom.doc.show_system_atoms === true };
}

/** Writes a user's persisted preferences to `sign-in/<user>/prefs`. */
export async function keepPrefs(kernel: KernelWriter, user: Id, prefs: UserPrefs): Promise<UserPrefs> {
  const folder = await folderOf(kernel, "sign-in", user, true);
  const existing = await kernel.child(folder.id, PREFS_NAME);
  const doc = { name: PREFS_NAME, type: PREFS, show_system_atoms: prefs.show_system_atoms };
  if (existing === null) {
    await kernel.create({ parent_id: folder.id, doc });
  } else if (existing.type === PREFS) {
    await kernel.update(existing.id, { doc });
  } else {
    throw new AtomError("store.failed", "unexpected atom at sign-in prefs");
  }
  return prefs;
}

async function prefsSession(gate: Gate, resolve: AskerOf, req: Request, change: boolean) {
  const asker = await resolve(req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  if (change) guarded(gate, req, asker);
  return asker;
}

/** FL2: `GET /api/v1/me/prefs` — session-only read of the signed-in user's preferences. */
export const getPrefs = (gate: Gate, resolve: AskerOf = req => realAskerOf(gate, req)): Handler => async req => {
  const asker = await prefsSession(gate, resolve, req, false);
  return gate.kernel.reading(async tx => answer(await prefsOf(tx, asker.user)));
};

/** FL2: `PUT /api/v1/me/prefs` — session-only guarded write of the signed-in user's preferences. */
export const putPrefs = (gate: Gate, resolve: AskerOf = req => realAskerOf(gate, req)): Handler => async req => {
  const asker = await prefsSession(gate, resolve, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  onlyKeys(body, ["show_system_atoms"]);
  if (typeof body.show_system_atoms !== "boolean") {
    throw new AtomError("input.invalid", "show_system_atoms must be a boolean");
  }
  const saved = await writingAs(gate.kernel, asker, tx => keepPrefs(tx, asker.user, { show_system_atoms: body.show_system_atoms as boolean }));
  return answer(saved);
};

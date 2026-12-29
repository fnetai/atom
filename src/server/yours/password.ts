// A new password (A27, A28): with proof, ending the other sessions, saying what stays.

import { AtomError, type Id } from "../../../contract/model";
import type { KernelWriter } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { folderOf, PASSKEY } from "../store/folders";
import { checkPassword, hashOf, keepPassword } from "../store/passwords";
import { waysOn } from "./kept";
import { proven } from "./proof";
import { endAll } from "./sessions";
import { withSession } from "./shared";
import { tokensOf } from "./tokens";

/**
 * A28: a new password ends the user's other sessions, `keep` (the digest of one) kept; tokens
 * stay, and the answer lists those made since the password before.
 */
export async function newPassword(kernel: KernelWriter, user: Id, hash: string, keep: string | null) {
  const before = await folderOf(kernel, "sign-in", user, false);
  const was = before === null ? null : await kernel.child(before.id, "password");
  const since = was === null ? -Infinity : Date.parse(String(was.doc.at));
  // A28, A18: and the passkeys added since, which a new password does not end either.
  const passkeys = (before === null ? [] : (await kernel.children(before.id, { limit: 1000 })).atoms)
    .filter(way => way.type === PASSKEY && !(Date.parse(String(way.doc.at)) < since))
    .map(way => ({ id: way.id, name: way.doc.label, at: way.doc.at }));
  await keepPassword(kernel, user, hash);
  const ended = await endAll(kernel, user, keep, "a new password");
  const tokens = (await tokensOf(kernel, user))
    .filter(token => !(Date.parse(String(token.made)) < since))
    .map(token => ({ id: token.id, name: token.name, made: token.made }));
  return { ended, tokens, passkeys };
}

/** A27, A28, A44: one's new password, with proof; refused with `sign_in.way_off` while passwords are off. */
export const setOwnPassword = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if (!(await kernel.reading(tx => waysOn(tx))).password) throw new AtomError("sign_in.way_off");
  const password = checkPassword(body.password);
  await proven(gate, req, asker.user, body);
  const hash = await hashOf(gate.key, password);
  return answer(
    await writingAs(kernel, asker, async tx => {
      if (!(await waysOn(tx)).password) throw new AtomError("sign_in.way_off");
      return newPassword(tx, asker.user, hash, asker.session ?? null);
    }),
  );
};


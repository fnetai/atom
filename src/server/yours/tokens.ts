// One's tokens for programs (A30 to A33): seen, made with proof, and ended.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { writingAs, type Asker } from "../asker";
import { readable } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { everyOne, TOKEN } from "../store/folders";

import { endToken, makeToken, TOKEN_DAYS_AT_MOST, tokenEndedAt, type TokenSpec } from "../store/tokens";
import { proven } from "./proof";
import { own, withSession } from "./shared";

/** A32: a token lasts this long unless it is made to end sooner or later. */
const TOKEN_DAYS = 90;

/** A32, A33, A35: a user's tokens that are on, as their names, what they may do, and when. */
export function tokensOf(kernel: Kernel, user: Id) {
  const off = kernel.get(user)?.doc.off === true;
  return everyOne(kernel, "tokens", user, TOKEN)
    .filter(token => !off && tokenEndedAt(token) === null)
    .map(shownToken);
}

function shownToken(token: Atom) {
  const { label, permissions, atoms, made, used, ends } = token.doc;
  return { id: token.id, name: label, permissions, atoms, made, used, ends };
}

/** A31 to A33: what a new token may do, as the body says it; the user has to be able to read every atom it names. */
function tokenSpec(kernel: Kernel, asker: Asker, body: JsonObject): TokenSpec {
  const { name, permissions, atoms, days } = body;
  if (typeof name !== "string" || name.trim() === "" || [...name].length > 100) throw new AtomError("input.invalid", "name: 1 to 100 characters");
  if (!Array.isArray(permissions) || permissions.length === 0 || permissions.length > 100) throw new AtomError("input.invalid", "permissions: a list of 1 to 100 names");
  const named = [...new Set(permissions)];
  for (const permission of named) {
    if (typeof permission !== "string") throw new AtomError("input.invalid", "permissions: a list of names");
    if (kernel.byUrn(`permission/${permission}`)?.type !== "atom.permission") throw new AtomError("permission.unknown", permission);
  }
  let bound: Id[] | null = null;
  if (atoms !== undefined && atoms !== null) {
    if (!Array.isArray(atoms) || atoms.length === 0 || atoms.length > 100) throw new AtomError("input.invalid", "atoms: a list of 1 to 100 ids");
    bound = [...new Set(atoms)].map(id => {
      if (typeof id !== "string") throw new AtomError("input.invalid", "atoms: a list of ids");
      // W3: an atom the user may not read is not there.
      if (readable(kernel, asker, kernel.get(id)) === null) throw new AtomError("atom.not_found");
      return id;
    });
  }
  if (days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= TOKEN_DAYS_AT_MOST)) {
    throw new AtomError("input.invalid", `days: a whole number from 1 to ${TOKEN_DAYS_AT_MOST}`);
  }
  return { label: name, permissions: named as string[], atoms: bound, days: (days as number | undefined) ?? TOKEN_DAYS };
}

/** Every token of a user that is on, ended; how many. */
export function endTokens(kernel: Kernel, user: Id, why: string): number {
  let ended = 0;
  for (const token of everyOne(kernel, "tokens", user, TOKEN)) if (endToken(kernel, token, why)) ended++;
  return ended;
}

/** A30: one's tokens that are on. */
export const listTokens = (gate: Gate): Handler => req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, false);
  return kernel.reading(() => answer({ tokens: tokensOf(kernel, asker.user) }));
};

/** A31 to A33, A27: a token, shown once, with proof of the one who asks. */
export const makeOwnToken = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  kernel.reading(() => tokenSpec(kernel, asker, body));
  await proven(gate, req, asker.user, body);
  const { token, atom } = writingAs(kernel, asker, () => makeToken(kernel, asker.user, tokenSpec(kernel, asker, body)));
  return answer({ token, ...shownToken(atom) }, 201);
};

/** A30, A32: one of one's tokens, by its id. */
export const endOneToken = (gate: Gate): Handler => (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const count = writingAs(kernel, asker, () => {
    const token = own(kernel, "tokens", TOKEN, asker.user, id!);
    if (token === null) throw new AtomError("atom.not_found");
    return endToken(kernel, token, "ended by its user") ? 1 : 0;
  });
  return answer({ ended: count });
};

/** A27, OW9: ends all of one's program tokens; takes no A27 proof, consistent with `DELETE /api/v1/me/tokens/:id`. */
export const endAllOwnTokens = (gate: Gate): Handler => req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const count = writingAs(kernel, asker, () => endTokens(kernel, asker.user, "ended by its user"));
  return answer({ ended: count });
};


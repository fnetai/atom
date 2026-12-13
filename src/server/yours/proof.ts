// The proof of the one who asks (A27): a password and a step in the request, or a ticket a passkey
// or a provider gave just before; and a code tried that is not a proof (A22), counted as A15 says.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { relyingPartyOf, usedPasskey } from "../passkeys";
import { digestOf } from "../secrets";
import { addressOf, answer, type Handler } from "../serve";
import { cookieOf, type Gate } from "../signin/gate";
import { nameKey } from "../signin/mark";
import { bytesOf, CHALLENGE_MINUTES, newChallenge, passkeysOn, takeChallenge } from "../signin/passkey";
import { newProof, takeProof } from "../signin/proof";
import { leave, providersOn } from "../signin/provider";
import { folderOf, iso } from "../store/folders";
import { passkeyIdsOf, passkeyOf, passkeyUsed } from "../store/passkeys";
import { passwordHolds, passwordOf } from "../store/passwords";
import { LINK, linkHolds, providerOf } from "../store/providers";
import { secondStepOf, takeStep } from "../store/second-step";
import { addressKey, triesOf } from "../throttle";
import { withSession } from "./shared";

/**
 * A27: the proof that the one who asks is who it says, in the same request: what signs it in,
 * its current password and, when it has a second step, a code of it (`code`); or a ticket a
 * passkey or a provider gave this session just before (`proof`). Without it, `sign_in.again`;
 * a wrong one counts under A15, by the user and by the address.
 */
export async function proven(gate: Gate, req: Request, user: Id, body: JsonObject): Promise<void> {
  const current = body.current;
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  // Counted with the tries of signing in as that user: guessing its password one way or the other is one count.
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  // A27: or a proof given just before by a passkey or a provider, for this user in this session; both steps at once (A21).
  if (body.proof !== undefined) {
    const cookie = cookieOf(req, gate.cookie);
    if (typeof body.proof !== "string" || !takeProof(gate, body.proof, user, cookie === null ? undefined : digestOf(cookie))) throw new AtomError("sign_in.again");
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
    return;
  }
  const hash = kernel.reading(() => passwordOf(kernel, user));
  const held = await gate.atOnce.run(() => passwordHolds(gate.key, hash, typeof current === "string" ? current : ""));
  if (!held) throw new AtomError("sign_in.again");
  // A27, A21: for a user with a second step, the proof is what signs it in: the step too.
  if (kernel.reading(() => secondStepOf(kernel, user)) !== null) {
    const code = typeof body.code === "string" ? body.code : "";
    if (kernel.transaction(() => takeStep(kernel, gate.key, user, code), user) === null) throw new AtomError("sign_in.again");
  }
  gate.names.clear(byUser);
  gate.addresses.succeeded(byAddress);
}

/**
 * A22, A15: a try of a code that is not a proof of A27, counted as one: by the user and by
 * the address. What it gives clears the user's count once the try held.
 */
export function countTry(gate: Gate, req: Request, user: Id): () => void {
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  return () => {
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
  };
}

/** A27, A18: a challenge for a passkey of one's own to prove who asks, bound to the user and the session that asked. */
export const passkeyProofOptions = (gate: Gate): Handler => req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  passkeysOn(gate, req);
  const challenge = newChallenge(gate, { purpose: "proof", until: 0, user: asker.user, session: asker.session });
  const own = kernel.reading(() => passkeyIdsOf(kernel, asker.user));
  return answer({ challenge, rpId: relyingPartyOf(gate.origin), userVerification: "required", timeout: CHALLENGE_MINUTES * 60_000, allowCredentials: own.map(id => ({ type: "public-key", id })) });
};

/**
 * A27, A19, A21: the device's answer to that challenge, by a passkey of the user that asked, in
 * the session that asked: a proof, both steps at once, as `{ proof, until }`; a wrong answer
 * counts under A15, by the user and the address.
 */
export const proveWithPasskey = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  passkeysOn(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const counted = countTry(gate, req, asker.user);
  const response = (body.response ?? {}) as Record<string, unknown>;
  const clientDataJSON = bytesOf(response.clientDataJSON);
  const entry = takeChallenge(gate, clientDataJSON);
  if (entry.purpose !== "proof" || entry.user !== asker.user || entry.session !== asker.session) throw new AtomError("sign_in.refused");
  const found = kernel.reading(() => passkeyOf(kernel, bytesOf(body.rawId ?? body.id)));
  if (found === null || found.user.id !== asker.user) throw new AtomError("sign_in.refused");
  const counter = await usedPasskey({ clientDataJSON, authenticatorData: bytesOf(response.authenticatorData), signature: bytesOf(response.signature) }, gate.origin, found.key);
  kernel.transaction(() => {
    const passkey = kernel.get(found.passkey.id);
    if (passkey === null || passkey.parent_id !== found.passkey.parent_id) throw new AtomError("sign_in.refused");
    passkeyUsed(kernel, passkey, counter);
  }, asker.user);
  counted();
  const given = newProof(gate, asker.user, asker.session!);
  return answer({ proof: given.proof, until: iso(given.until) });
};

/**
 * A27, A24: off to a provider the user is linked to, to sign in there anew: where to go is
 * answered, for the browser to go there; it comes back to Atom's origin with a proof in the
 * part of the address that stays in the browser (`#atom-proof=`).
 */
export const proveWithProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  providersOn(gate, req);
  const provider = kernel.reading(() => {
    const provider = providerOf(kernel, id!);
    const folder = folderOf(kernel, "sign-in", asker.user, false);
    const linked = provider !== null && folder !== null && kernel.children(folder.id, { limit: 1000 }).atoms.some(way => way.type === LINK && way.doc.provider === provider.id && linkHolds(kernel, way));
    if (!linked) throw new AtomError("atom.not_found");
    return provider!;
  });
  const { location, cookie } = await leave(gate, req, provider, { proof: { user: asker.user, session: asker.session! } });
  return answer({ location }, 200, { "Set-Cookie": cookie });
};

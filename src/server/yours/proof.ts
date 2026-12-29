// The proof of the one who asks (A27): a password and a step in the request, or a ticket a passkey
// or a provider gave just before; and a code tried that is not a proof (A22), counted as A15 says.

import { askedBy } from "../asker";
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
import { stillStands } from "../store/standing";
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
  const byAddress = `address ${addressKey(addressOf(req))}`;
  // Counted with the tries of signing in as that user: guessing its password one way or the other is one count.
  const { tries, byUser } = await kernel.reading(async tx => ({
    tries: triesOf((await tx.byUrn("settings/sign-in"))?.doc),
    byUser: await nameKey(gate, req, (await tx.get(user))?.name ?? user, user, tx),
  }));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  // A27: or a proof given just before by a passkey or a provider, for this user in this session; both steps at once (A21).
  if (body.proof !== undefined) {
    const cookie = cookieOf(req, gate.cookie);
    if (typeof body.proof !== "string" || !(await takeProof(gate, body.proof, user, cookie === null ? undefined : digestOf(cookie)))) throw new AtomError("sign_in.again");
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
    return;
  }
  const hash = await kernel.reading(tx => passwordOf(tx, user));
  const held = await gate.atOnce.run(() => passwordHolds(gate.key, hash, typeof current === "string" ? current : ""));
  if (!held) throw new AtomError("sign_in.again");
  // A27, A21: for a user with a second step, the proof is what signs it in: the step too.
  if ((await kernel.reading(tx => secondStepOf(tx, user))) !== null) {
    const code = typeof body.code === "string" ? body.code : "";
    if ((await kernel.transaction(tx => takeStep(tx, gate.key, user, code), user)) === null) throw new AtomError("sign_in.again");
  }
  gate.names.clear(byUser);
  gate.addresses.succeeded(byAddress);
}

/**
 * A22, A15: a try of a code that is not a proof of A27, counted as one: by the user and by
 * the address. What it gives clears the user's count once the try held.
 */
export async function countTry(gate: Gate, req: Request, user: Id): Promise<() => void> {
  const { kernel } = gate;
  const byAddress = `address ${addressKey(addressOf(req))}`;
  const { tries, byUser } = await kernel.reading(async tx => ({
    tries: triesOf((await tx.byUrn("settings/sign-in"))?.doc),
    byUser: await nameKey(gate, req, (await tx.get(user))?.name ?? user, user, tx),
  }));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  return () => {
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
  };
}

/** A27, A18: a challenge for a passkey of one's own to prove who asks, bound to the user and the session that asked. */
export const passkeyProofOptions = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  await passkeysOn(gate, req);
  const challenge = await newChallenge(gate, { purpose: "proof", until: 0, user: asker.user, session: asker.session });
  const own = await kernel.reading(tx => passkeyIdsOf(tx, asker.user));
  return answer({ challenge, rpId: relyingPartyOf(gate.origin), userVerification: "required", timeout: CHALLENGE_MINUTES * 60_000, allowCredentials: own.map(id => ({ type: "public-key", id })) });
};

/**
 * A27, A19, A21: the device's answer to that challenge, by a passkey of the user that asked, in
 * the session that asked: a proof, both steps at once, as `{ proof, until }`; a wrong answer
 * counts under A15, by the user and the address.
 */
export const proveWithPasskey = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  await passkeysOn(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const counted = await countTry(gate, req, asker.user);
  const response = (body.response ?? {}) as Record<string, unknown>;
  const clientDataJSON = bytesOf(response.clientDataJSON);
  const entry = await takeChallenge(gate, clientDataJSON);
  if (entry.purpose !== "proof" || entry.user !== asker.user || entry.session !== asker.session) throw new AtomError("sign_in.refused");
  const found = await kernel.reading(tx => passkeyOf(tx, bytesOf(body.rawId ?? body.id)));
  if (found === null || found.user.id !== asker.user) throw new AtomError("sign_in.refused");
  const counter = await usedPasskey({ clientDataJSON, authenticatorData: bytesOf(response.authenticatorData), signature: bytesOf(response.signature) }, gate.origin, found.key);
  await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    const passkey = await tx.get(found.passkey.id);
    if (passkey === null || passkey.parent_id !== found.passkey.parent_id) throw new AtomError("sign_in.refused");
    await passkeyUsed(tx, passkey, counter);
  }, askedBy(asker));
  counted();
  const given = await newProof(gate, asker.user, asker.session!);
  return answer({ proof: given.proof, until: iso(given.until) });
};

/**
 * A27, A24: off to a provider the user is linked to, to sign in there anew: where to go is
 * answered, for the browser to go there; it comes back to Atom's origin with a proof in the
 * part of the address that stays in the browser (`#atom-proof=`).
 */
export const proveWithProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  await providersOn(gate, req);
  const provider = await kernel.reading(async tx => {
    const provider = await providerOf(tx, id!);
    const folder = await folderOf(tx, "sign-in", asker.user, false);
    let linked = false;
    if (provider !== null && folder !== null) {
      for (const way of (await tx.children(folder.id, { limit: 1000 })).atoms) {
        if (way.type === LINK && way.doc.provider === provider.id && (await linkHolds(tx, way))) {
          linked = true;
          break;
        }
      }
    }
    if (!linked) throw new AtomError("atom.not_found");
    return provider!;
  });
  const { location, cookie } = await leave(gate, req, provider, { proof: { user: asker.user, session: asker.session! } });
  return answer({ location }, 200, { "Set-Cookie": cookie });
};

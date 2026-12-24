// Signing in with a password (A11 to A17), and the step it asks of a user with a second step (A21).

import { AtomError, type Id } from "../../../contract/model";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { digestOf, newToken } from "../secrets";
import { addressOf, failure, type Handler } from "../serve";
import { hashOf, keepPassword, madeOtherwise, passwordAtomOf, passwordHolds, passwordOf } from "../store/passwords";
import { secondStepOf } from "../store/second-step";
import { userNamed } from "../store/users";
import { addressKey, triesOf } from "../throttle";
import { fromAtom, type Gate, overPlainHttp, stepCookieOf } from "./gate";
import { nameKey } from "./mark";
import { signedIn } from "./session";
import { sessionLabelFromUserAgent } from "./session-label";

/** A21: a step is taken within five minutes; at most this many wait at once. */
const STEP_MINUTES = 5;
const WAITING_AT_MOST = 10_000;

/** A21: and at most this many of one user, so that one user does not push out another's. */
const WAITING_OF_ONE_AT_MOST = 10;

/**
 * A21: the answer to a password that held for a user with a second step: `sign_in.step_required`
 * with a handle, and a cookie that binds the handle to this browser for five minutes.
 */
async function stepRequired(gate: Gate, user: Id, hash: string, again: string | null, byName: string): Promise<Response> {
  const now = Date.now();
  const until = now + STEP_MINUTES * 60_000;
  const handle = newToken();
  const browser = newToken();
  const waiting = { user, browser: digestOf(browser), until, hash, again, byName };
  if (gate.ephemeral !== null) {
    await gate.ephemeral.put("step", digestOf(handle), waiting, until, WAITING_AT_MOST, now);
  } else {
    for (const [h, w] of gate.steps) if (now > w.until) gate.steps.delete(h);
    const theirs = [...gate.steps].filter(([, w]) => w.user === user);
    for (const [h] of theirs.slice(0, Math.max(0, theirs.length - (WAITING_OF_ONE_AT_MOST - 1)))) gate.steps.delete(h);
    while (gate.steps.size >= WAITING_AT_MOST) gate.steps.delete(gate.steps.keys().next().value!);
    gate.steps.set(digestOf(handle), waiting);
  }
  const cookie = new Bun.Cookie(stepCookieOf(gate), browser, { path: "/", httpOnly: true, secure: true, sameSite: "strict", maxAge: STEP_MINUTES * 60 }).serialize();
  return failure("sign_in.step_required", { "Set-Cookie": cookie }, { handle });
}

/** A11 to A17, A21: a name and a password; a session, or the step it asks. */
export const signInWithPassword = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  // W12: a request that makes a session is Atom's own, and does not read the session cookie.
  fromAtom(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const settings = await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc);
  // A44: a way that is off. A43: over plain http from elsewhere, a password would cross the network as it is.
  if ((settings?.ways as { password?: unknown } | undefined)?.password !== true || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const name = typeof body.name === "string" ? body.name : "";
  const password = typeof body.password === "string" ? body.password : "";
  // A15: counted by the name as typed, and by the address, when the try begins; A16: in a
  // browser that signed in as that user, the tries of the name are counted apart.
  const tries = triesOf(settings);
  const byAddress = `address ${addressKey(addressOf(req))}`;
  gate.addresses.begin(byAddress, tries);
  const byName = await kernel.reading(async tx => nameKey(gate, req, name, (await userNamed(tx, name))?.id ?? null, tx));
  gate.names.begin(byName, tries);
  return gate.atOnce.run(async () => {
    const found = await kernel.reading(async tx => {
      const user = await userNamed(tx, name);
      const hash = user === null || user.doc.off === true ? null : await passwordOf(tx, user.id);
      return { user, hash };
    });
    // A13: one answer for every way of failing, after the password function ran once.
    if (!(await passwordHolds(gate.key, found.hash, password)) || found.user === null) throw new AtomError("sign_in.refused");
    // A15: a password that holds is no failure of the address.
    gate.addresses.succeeded(byAddress);
    // A11: a hash made with other settings is made again.
    const again = madeOtherwise(found.hash!) ? await hashOf(gate.key, password) : null;
    // A21: a user with a second step gets no session for a password alone; the count of
    // the name is cleared by the step, so that a password that is known does not open
    // more tries of the step.
    if ((await kernel.reading(tx => secondStepOf(tx, found.user!.id))) !== null) return await stepRequired(gate, found.user.id, found.hash!, again, byName);
    gate.names.clear(byName);
    let wayAt: string | undefined;
    return signedIn(gate, found.user.id, "password", 200, async tx => {
      // A4: the user is read again where the session is made: one switched off or removed
      // while the password was checked gets none.
      const now = await tx.get(found.user!.id);
      if (now === null || now.doc.off === true) throw new AtomError("sign_in.refused");
      // A28: a password changed while this one was checked is not this one: no session, and nothing written back.
      const pwAtom = await passwordAtomOf(tx, found.user!.id);
      if (pwAtom === null || String(pwAtom.doc.hash) !== found.hash) throw new AtomError("sign_in.refused");
      wayAt = typeof pwAtom.doc.at === "string" ? pwAtom.doc.at : undefined;
      if (again !== null) wayAt = await keepPassword(tx, found.user!.id, again);
    }, undefined, undefined, undefined, () => ({ way_id: "password", way_at: wayAt }), sessionLabelFromUserAgent(req.headers.get("user-agent")));
  });
};


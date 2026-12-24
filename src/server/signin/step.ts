// The second step of signing in (A21, A22): the code of a sign-in waiting for it.

import { AtomError } from "../../../contract/model";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { digestOf, same } from "../secrets";
import { addressOf, cleared, type Handler } from "../serve";
import { keepPassword, passwordAtomOf } from "../store/passwords";
import { takeStep } from "../store/second-step";
import { addressKey, triesOf } from "../throttle";
import { cookieOf, fromAtom, type Gate, overPlainHttp, stepCookieOf, type Waiting } from "./gate";
import { signedIn } from "./session";
import { sessionLabelFromUserAgent } from "./session-label";

/** A21, A22: the handle and a code, in the browser that holds the step's cookie: a session. */
export const signInWithStep = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  fromAtom(gate, req);
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const settings = await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc);
  // A44: the step finishes a sign-in by password, which may have been turned off since.
  if ((settings?.ways as { password?: unknown } | undefined)?.password !== true) throw new AtomError("sign_in.way_off");
  const tries = triesOf(settings);
  const byAddress = `address ${addressKey(addressOf(req))}`;
  gate.addresses.begin(byAddress, tries);
  // A21: the handle, in the browser it was given to, within its five minutes.
  const handle = typeof body.handle === "string" ? digestOf(body.handle) : "";
  const waiting = gate.ephemeral !== null ? (await gate.ephemeral.get<Waiting>("step", handle))?.data : gate.steps.get(handle);
  const browser = cookieOf(req, stepCookieOf(gate));
  if (waiting === undefined || browser === null || !same(digestOf(browser), waiting.browser) || Date.now() > waiting.until) throw new AtomError("sign_in.refused");
  // A22, A15: a wrong code counts with the tries of signing in as that user, as the password was counted (A16).
  const byName = waiting.byName;
  gate.names.begin(byName, tries);
  const code = typeof body.code === "string" ? body.code : "";
  let how = "";
  let wayAt: string | undefined;
  const answered = await signedIn(gate, waiting.user, "", 200, async tx => {
    const now = await tx.get(waiting.user);
    if (now === null || now.doc.off === true) throw new AtomError("sign_in.refused");
    // A28: a password changed since it held is not this one.
    const pwAtom = await passwordAtomOf(tx, waiting.user);
    if (pwAtom === null || String(pwAtom.doc.hash) !== waiting.hash) throw new AtomError("sign_in.refused");
    const taken = await takeStep(tx, gate.key, waiting.user, code);
    if (taken === null) throw new AtomError("sign_in.refused");
    if (gate.ephemeral !== null) {
      // CL9: atomic single-use consumption across replicas once the step code held.
      const consumed = await gate.ephemeral.consume<Waiting>("step", handle);
      if (consumed === null) throw new AtomError("sign_in.refused");
    }
    how = `password+${taken}`;
    wayAt = typeof pwAtom.doc.at === "string" ? pwAtom.doc.at : undefined;
    if (waiting.again !== null) wayAt = await keepPassword(tx, waiting.user, waiting.again);
  }, () => {
    gate.steps.delete(handle);
    gate.names.clear(byName);
    gate.addresses.succeeded(byAddress);
  }, () => how, undefined, () => ({ way_id: "password", way_at: wayAt }), sessionLabelFromUserAgent(req.headers.get("user-agent")));
  answered.headers.append("Set-Cookie", cleared(stepCookieOf(gate)));
  return answered;
};


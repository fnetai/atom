// A session made, as signing in in any way makes one (A6, A9, A10), and ended by signing out (A7).

import { AtomError, type Id } from "../../../contract/model";
import { guardOf } from "../secrets";
import { answer, cleared, type Handler } from "../serve";
import { endSession, makeSession, sessionNumbers, type SessionWay } from "../store/sessions";
import { type Gate, guarded } from "./gate";
import { markCookie } from "./mark";
import { askerOf } from "./who";

/**
 * A6, A9, A10: a session for the user, made in the transaction that does what signing in
 * does, answered with the cookie that carries its token and the guard of its requests.
 */
export function signedIn(
  gate: Gate,
  user: Id | null,
  how: string,
  status: number,
  work: () => Id | void,
  held: () => void = () => {},
  howNow: () => string = () => how,
  more: (who: Id, sessionDigest: string) => object = () => ({}),
  wayNow?: () => SessionWay | undefined,
): Response {
  const { kernel } = gate;
  const made = kernel.transaction(() => {
    const who = work() ?? user!;
    const created = makeSession(kernel, who, howNow(), wayNow?.());
    const digest = String(created.session.urn).slice("session/".length);
    return { who, ...created, digest, name: kernel.get(who)!.name, more: more(who, digest) };
  });
  held();
  const { latestDays } = sessionNumbers(kernel);
  const https = gate.cookie.startsWith("__Host-");
  // A9, A10: HttpOnly, Secure, SameSite=Lax, Path=/, no domain; over TLS it lasts the session's latest end.
  const cookie = new Bun.Cookie(gate.cookie, made.token, { path: "/", httpOnly: true, secure: true, sameSite: "lax", ...(https ? { maxAge: latestDays * 86400 } : {}) }).serialize();
  const answered = answer({ user: { id: made.who, name: made.name }, guard: guardOf(gate.key, made.digest), ends: made.session.doc.ends, ...made.more }, status, { "Set-Cookie": cookie });
  // A16: and the browser is marked as one that signed in as this user.
  answered.headers.append("Set-Cookie", markCookie(gate, made.who));
  return answered;
}

/** A7: signing out ends the session one asks with, and clears its cookie. */
export const signOut = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = askerOf(gate, req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  guarded(gate, req, asker);
  kernel.transaction(() => {
    const session = kernel.byUrn(`session/${asker.session}`);
    if (session !== null) endSession(kernel, session, "signed out");
  }, asker.user);
  return answer({ signed_out: true }, 200, { "Set-Cookie": cleared(gate.cookie) });
};


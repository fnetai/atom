// A session made, as signing in in any way makes one (A6, A9, A10), and ended by signing out (A7).

import { askedBy } from "../asker";
import { AtomError, type Id } from "../../../contract/model";
import type { WriteTx } from "../../kernel/kernel";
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
export async function signedIn(
  gate: Gate,
  user: Id | null,
  how: string,
  status: number,
  work: (tx: WriteTx) => Id | void | Promise<Id | void>,
  held: () => void | Promise<void> = () => {},
  howNow: () => string = () => how,
  more: (who: Id, sessionDigest: string, tx: WriteTx) => object | Promise<object> = () => ({}),
  wayNow?: () => SessionWay | undefined,
  label?: string,
): Promise<Response> {
  const { kernel } = gate;
  const made = await kernel.transaction(async tx => {
    const who = (await work(tx)) ?? user!;
    const created = await makeSession(tx, who, howNow(), wayNow?.(), label);
    const digest = String(created.session.urn).slice("session/".length);
    return { who, ...created, digest, name: (await tx.get(who))!.name, more: await more(who, digest, tx) };
  });
  await held();
  const { latestDays } = await sessionNumbers(kernel);
  const https = gate.cookie.startsWith("__Host-");
  // A9, A10: HttpOnly, Secure, SameSite=Lax, Path=/, no domain; over TLS it lasts the session's latest end.
  const cookie = new Bun.Cookie(gate.cookie, made.token, { path: "/", httpOnly: true, secure: true, sameSite: "lax", ...(https ? { maxAge: latestDays * 86400 } : {}) }).serialize();
  const answered = answer({ user: { id: made.who, name: made.name }, guard: guardOf(gate.key, made.digest), ends: made.session.doc.ends, ...made.more }, status, { "Set-Cookie": cookie });
  // A16: and the browser is marked as one that signed in as this user.
  answered.headers.append("Set-Cookie", await markCookie(gate, made.who));
  return answered;
}

/** A7: signing out ends the session one asks with, and clears its cookie. */
export const signOut = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await askerOf(gate, req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  guarded(gate, req, asker);
  await kernel.transaction(async tx => {
    const session = await tx.byUrn(`session/${asker.session}`);
    if (session !== null) await endSession(tx, session, "signed out");
  }, askedBy(asker));
  return answer({ signed_out: true }, 200, { "Set-Cookie": cleared(gate.cookie) });
};


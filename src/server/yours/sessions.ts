// One's sessions (A29, A30): seen, and ended.

import { AtomError, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { everyOne, SESSION } from "../store/folders";
import { endedAt, endSession, sessionNumbers, used } from "../store/sessions";
import { clearedCookie, own, withSession } from "./shared";
import { endTokens } from "./tokens";

/** A30, A35: a user's sessions that are on, as when and how; the one that asks marked. */
export function sessionsOf(kernel: Kernel, user: Id, current: string | undefined) {
  const { idleDays } = sessionNumbers(kernel);
  const off = kernel.get(user)?.doc.off === true;
  return everyOne(kernel, "sessions", user, SESSION)
    .filter(session => !off && endedAt(session, idleDays) === null)
    .map(session => ({
      id: session.id,
      began: session.doc.began,
      used: session.doc.used,
      ends: session.doc.ends,
      how: session.doc.how,
      this: current !== undefined && session.urn === `session/${current}`,
    }));
}

/** Every session of a user that is on, but `keep` (the digest of one), ended; how many. */
export function endAll(kernel: Kernel, user: Id, keep: string | null, why: string): number {
  let ended = 0;
  for (const session of everyOne(kernel, "sessions", user, SESSION)) {
    if (keep !== null && session.urn === `session/${keep}`) continue;
    if (endSession(kernel, session, why)) ended++;
  }
  return ended;
}

/** A30, A35: one's sessions that are on, this one marked. */
export const listSessions = (gate: Gate): Handler => req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, false);
  return kernel.reading(() => answer({ sessions: sessionsOf(kernel, asker.user, asker.session) }));
};


/** A30: every session but this one; A29: with everywhere, this one too, and every token. */
export const endSessions = (gate: Gate): Handler => req => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  // A30: every session but this one; A29: with everywhere, this one too, and every token.
  const everywhere = new URL(req.url).searchParams.get("everywhere") === "yes";
  const ended = kernel.transaction(() => {
    const sessions = endAll(kernel, asker.user, everywhere ? null : asker.session!, everywhere ? "ended everywhere" : "ended by its user");
    return everywhere ? { ended: sessions, tokens: endTokens(kernel, asker.user, "ended everywhere") } : { ended: sessions };
  });
  return answer(ended, 200, everywhere ? { "Set-Cookie": clearedCookie(gate) } : {});
};


/** A30: one of one's sessions, by its id. */
export const endOneSession = (gate: Gate): Handler => (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const { count, self } = kernel.transaction(() => {
    const session = own(kernel, "sessions", SESSION, asker.user, id!);
    if (session === null) throw new AtomError("atom.not_found");
    const count = endSession(kernel, session, "ended by its user") ? 1 : 0;
    return { count, self: session.urn === `session/${asker.session}` };
  });
  return answer({ ended: count }, 200, self ? { "Set-Cookie": clearedCookie(gate) } : {});
};


// One's sessions (A29, A30): seen, and ended.

import { AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { everyOne, SESSION } from "../store/folders";
import { endedAt, endSession, sessionNumbers } from "../store/sessions";
import { clearedCookie, own, withSession } from "./shared";
import { endTokens } from "./tokens";

/** A30, A35: a user's sessions that are on, as when and how; the one that asks marked. */
export async function sessionsOf(kernel: KernelReader, user: Id, current: string | undefined) {
  const { idleDays } = await sessionNumbers(kernel);
  const off = (await kernel.get(user))?.doc.off === true;
  return (await everyOne(kernel, "sessions", user, SESSION))
    .filter(session => !off && endedAt(session, idleDays) === null)
    .map(session => ({
      id: session.id,
      began: session.doc.began,
      used: session.doc.used,
      ends: session.doc.ends,
      how: session.doc.how,
      label: typeof session.doc.label === "string" && session.doc.label.trim() !== "" ? session.doc.label : "A browser",
      this: current !== undefined && session.urn === `session/${current}`,
    }));
}

/** Every session of a user that is on, but `keep` (the digest of one), ended; how many. */
export async function endAll(kernel: KernelWriter, user: Id, keep: string | null, why: string): Promise<number> {
  let ended = 0;
  for (const session of await everyOne(kernel, "sessions", user, SESSION)) {
    if (keep !== null && session.urn === `session/${keep}`) continue;
    if (await endSession(kernel, session, why)) ended++;
  }
  return ended;
}

/** A30, A35: one's sessions that are on, this one marked. */
export const listSessions = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => answer({ sessions: await sessionsOf(tx, asker.user, asker.session) }));
};

/** A30: every session but this one; A29: with everywhere, this one too, and every token. */
export const endSessions = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const everywhere = new URL(req.url).searchParams.get("everywhere") === "yes";
  const ended = await writingAs(kernel, asker, async tx => {
    const sessions = await endAll(tx, asker.user, everywhere ? null : asker.session!, everywhere ? "ended everywhere" : "ended by its user");
    return everywhere ? { ended: sessions, tokens: await endTokens(tx, asker.user, "ended everywhere") } : { ended: sessions };
  });
  return answer(ended, 200, everywhere ? { "Set-Cookie": clearedCookie(gate) } : {});
};

/** A30: one of one's sessions, by its id. */
export const endOneSession = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const { count, self } = await writingAs(kernel, asker, async tx => {
    const session = await own(tx, "sessions", SESSION, asker.user, id!);
    if (session === null) throw new AtomError("atom.not_found");
    const count = (await endSession(tx, session, "ended by its user")) ? 1 : 0;
    return { count, self: session.urn === `session/${asker.session}` };
  });
  return answer({ ended: count }, 200, self ? { "Set-Cookie": clearedCookie(gate) } : {});
};


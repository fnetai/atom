// What is a user's own, and what the administrators see of it (who-is-asking.md): a user's
// sessions and ways, seen as A35 allows and ended (A29, A30); a new password, with proof of
// the one who asks (A27), ending the other sessions (A28).

import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { checkPassword, endSession, folderOf, hashOf, keepPassword, passwordHolds, passwordOf, PASSWORD, SESSION, sessionNumbers } from "./accounts";
import type { Asker } from "./asker";
import { readable } from "./atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "./changes";
import { digestOf } from "./secrets";
import { addressOf, answer, type Routes } from "./serve";
import { askerOf, guarded, type Gate } from "./signin";
import { addressKey, triesOf } from "./throttle";

const DAY = 24 * 60 * 60 * 1000;

export function yourRoutes(gate: Gate): Routes {
  const { kernel } = gate;
  /** A34: what changes how one signs in, or ends sessions, needs a session; W11: and is Atom's own. */
  const withSession = (req: Request, change: boolean): Asker => {
    const asker = askerOf(gate, req);
    if (asker.how !== "session") throw new AtomError("session.unknown");
    if (change) guarded(gate, req, asker);
    return asker;
  };

  return {
    "/api/v1/me/sessions": {
      GET: req => {
        const asker = withSession(req, false);
        return kernel.reading(() => answer({ sessions: sessionsOf(kernel, asker.user, asker.session) }));
      },
      DELETE: req => {
        const asker = withSession(req, true);
        // A30: every session but this one; A29: with everywhere, this one too (and the tokens, when there are any).
        const everywhere = new URL(req.url).searchParams.get("everywhere") === "yes";
        const ended = kernel.transaction(() => endAll(kernel, asker.user, everywhere ? null : asker.session!, everywhere ? "ended everywhere" : "ended by its user"));
        return answer({ ended }, 200, everywhere ? { "Set-Cookie": clearedCookie(gate) } : {});
      },
    },
    "/api/v1/me/sessions/:id": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const { count, self } = kernel.transaction(() => {
          const session = ownSession(kernel, asker.user, id!);
          if (session === null) throw new AtomError("atom.not_found");
          const on = typeof session.doc.ended !== "string";
          endSession(kernel, session, "ended by its user");
          return { count: on ? 1 : 0, self: session.urn === `session/${asker.session}` };
        });
        return answer({ ended: count }, 200, self ? { "Set-Cookie": clearedCookie(gate) } : {});
      },
    },
    "/api/v1/me/ways": {
      GET: req => {
        const asker = withSession(req, false);
        return kernel.reading(() => answer({ ways: waysOf(kernel, asker.user) }));
      },
    },
    "/api/v1/me/password": {
      PUT: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const password = checkPassword(body.password);
        await proven(gate, req, asker.user, body.current);
        const hash = await hashOf(gate.key, password);
        const ended = kernel.transaction(() => {
          keepPassword(kernel, asker.user, hash);
          // A28: a new password ends the user's other sessions; tokens stay.
          return endAll(kernel, asker.user, asker.session!, "a new password");
        });
        return answer({ ended, tokens: [] });
      },
    },
    "/api/v1/users/:id/sign-in": {
      GET: (req, { id }) => {
        const asker = askerOf(gate, req);
        return kernel.reading(() => {
          const user = userFor(kernel, asker, id!);
          may(kernel, asker, "system.get", "sign-in");
          may(kernel, asker, "system.get", "sessions");
          return answer({ ways: waysOf(kernel, user.id), sessions: sessionsOf(kernel, user.id, asker.session) });
        });
      },
    },
    "/api/v1/users/:id/sessions": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const ended = kernel.transaction(() => {
          const user = userFor(kernel, asker, id!);
          may(kernel, asker, "system.edit", "sessions");
          return endAll(kernel, user.id, user.id === asker.user ? (asker.session ?? null) : null, "ended by an administrator");
        });
        return answer({ ended });
      },
    },
    "/api/v1/users/:id/password": {
      PUT: async (req, { id }) => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        kernel.reading(() => {
          userFor(kernel, asker, id!);
          may(kernel, asker, "system.edit", "sign-in");
        });
        const password = checkPassword(body.password);
        // A27: proof of the one who asks, not of the user whose password it is.
        await proven(gate, req, asker.user, body.current);
        const hash = await hashOf(gate.key, password);
        const ended = kernel.transaction(() => {
          const user = userFor(kernel, asker, id!);
          may(kernel, asker, "system.edit", "sign-in");
          keepPassword(kernel, user.id, hash);
          // A28: and its other sessions end.
          return endAll(kernel, user.id, user.id === asker.user ? (asker.session ?? null) : null, "a new password");
        });
        return answer({ ended, tokens: [] });
      },
    },
  };
}

/**
 * A27: the proof that the one who asks is who it says, in the same request: its current
 * password (a passkey or the second step when they are built). Without it, `sign_in.again`;
 * a wrong one counts under A15, by the user and by the address.
 */
async function proven(gate: Gate, req: Request, user: Id, current: unknown): Promise<void> {
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  // Counted with the tries of signing in as that user: guessing its password one way or the other is one count.
  const byUser = `name ${digestOf(kernel.reading(() => kernel.get(user)?.name ?? user))}`;
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  const hash = kernel.reading(() => passwordOf(kernel, user));
  const held = await gate.atOnce.run(() => passwordHolds(gate.key, hash, typeof current === "string" ? current : ""));
  if (!held) throw new AtomError("sign_in.again");
  gate.names.clear(byUser);
  gate.addresses.succeeded(byAddress);
}

/** W3: the user named, as an atom the one who asks may read; else not there. */
function userFor(kernel: Kernel, asker: Asker, id: Id): Atom {
  const user = readable(kernel, asker, kernel.get(id));
  if (user === null || user.type !== "atom.user" || user.parent_id !== kernel.byUrn("users")?.id) throw new AtomError("atom.not_found");
  return user;
}

/** W4: the permission on the folder of signing in it is asked on, or permission.denied with it. */
function may(kernel: Kernel, asker: Asker, permission: string, urn: "sign-in" | "sessions"): void {
  const folder = kernel.byUrn(urn)!;
  if (!kernel.can(asker.user, permission, folder.id)) throw new AtomError("permission.denied", permission);
}

/** A30, A35: a user's sessions that are on, as when and how; the one that asks marked. */
function sessionsOf(kernel: Kernel, user: Id, current: string | undefined) {
  const now = Date.now();
  const { idleDays } = sessionNumbers(kernel);
  const off = kernel.get(user)?.doc.off === true;
  return listOf(kernel, user, SESSION)
    .filter(session => !off && typeof session.doc.ended !== "string" && now < Date.parse(String(session.doc.ends)) && now < Date.parse(String(session.doc.used)) + idleDays * DAY)
    .map(session => ({
      id: session.id,
      began: session.doc.began,
      used: session.doc.used,
      ends: session.doc.ends,
      how: session.doc.how,
      this: current !== undefined && session.urn === `session/${current}`,
    }));
}

/** A30, A35: a user's ways, as that they are there. */
function waysOf(kernel: Kernel, user: Id) {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return [];
  return kernel.children(folder.id, { limit: 1000 }).atoms.map(way => ({ id: way.id, kind: way.type === PASSWORD ? "password" : way.type, at: way.doc.at ?? null }));
}

function ownSession(kernel: Kernel, user: Id, id: Id): Atom | null {
  const folder = folderOf(kernel, "sessions", user, false);
  const session = kernel.get(id);
  return folder !== null && session !== null && session.parent_id === folder.id && session.type === SESSION ? session : null;
}

/** Every session of a user that is on, but `keep` (the digest of one), ended; how many. */
function endAll(kernel: Kernel, user: Id, keep: string | null, why: string): number {
  let ended = 0;
  for (const session of listOf(kernel, user, SESSION)) {
    if (typeof session.doc.ended === "string" || (keep !== null && session.urn === `session/${keep}`)) continue;
    endSession(kernel, session, why);
    ended++;
  }
  return ended;
}

function listOf(kernel: Kernel, user: Id, type: string): Atom[] {
  const folder = folderOf(kernel, "sessions", user, false);
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(folder.id, { limit: 1000, after });
    found.push(...page.atoms.filter(atom => atom.type === type));
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

function clearedCookie(gate: Gate): string {
  return new Bun.Cookie(gate.cookie, "", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 0 }).serialize();
}

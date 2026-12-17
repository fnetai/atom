// Who asks a request (A1, W10, W15): a token, a session, or the guest.

import { directoryOf } from "../directory";
import { AtomError } from "../../../contract/model";
import { type Asker, guest } from "../asker";
import { readable } from "../atoms";
import { guardOf } from "../secrets";
import { addressOf, answer, type Handler, isSocketRequest } from "../serve";
import { isLoopback } from "../settings";
import { endSession, sessionOf, used } from "../store/sessions";
import { endToken, tokenOf } from "../store/tokens";
import { administrators, nobodyCanSignIn } from "../store/users";
import { appTokenStands, forget } from "../apps/tokens";
import { hasPendingRecoveries } from "../yours/recoveries";
import { cookieOf, type Gate, overPlainHttp } from "./gate";

/**
 * A1, W10: who asks. A bearer token first, and then the cookie is not read; else the session
 * cookie; else the guest. A token or a session that ended or is unknown is answered so, never
 * as the guest. LV2: read-only GET requests with `X-Atom-Passive: 1` (and `/api/v1/watch`
 * upgrades via `passive = true`) never write `used` (A30), so open tabs do not defeat `idle_days` (A7).
 */
export function askerOf(gate: Gate, req: Request, passive = false): Asker {
  const quiet = passive || (req.method === "GET" && req.headers.get("x-atom-passive") === "1");
  const authorization = req.headers.get("authorization") ?? "";
  if (/^bearer\s/i.test(authorization)) return bearer(gate, authorization.replace(/^bearer\s+/i, "").trim(), quiet);
  const token = cookieOf(req, gate.cookie);
  if (token === null) return guest(gate.kernel);
  // A43: over plain http from elsewhere only tokens are taken; a session's cookie would cross the network as it is.
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const found = gate.kernel.reading(() => sessionOf(gate.kernel, token));
  if (found.state === "unknown") throw new AtomError("session.unknown");
  if (found.state === "ended") {
    const off = found.session;
    if (off !== undefined) gate.kernel.transaction(() => endSession(gate.kernel, off, "switched off"));
    throw new AtomError("session.ended");
  }
  if (!quiet) gate.kernel.transaction(() => used(gate.kernel, found.session));
  return { user: found.user.id, how: "session", session: found.digest };
}

/**
 * GW3, GW7: who asks on a host of the gateway: the user of a bearer token, else the guest.
 * The cookie is not read. A token that ended or is unknown is answered so (W10).
 */
export function askerOnHost(gate: Gate, req: Request): Asker {
  const authorization = req.headers.get("authorization") ?? "";
  if (/^bearer\s/i.test(authorization)) return bearer(gate, authorization.replace(/^bearer\s+/i, "").trim());
  return guest(gate.kernel);
}

/** A31 to A33: the user of a token, with what the token may do. */
function bearer(gate: Gate, text: string, quiet = false): Asker {
  const { kernel } = gate;
  const found = kernel.reading(() => tokenOf(kernel, text));
  if (found.state === "unknown") throw new AtomError("token.unknown");
  if (found.state === "ended") {
    const off = found.token;
    if (off !== undefined) kernel.transaction(() => endToken(kernel, off, "switched off"));
    throw new AtomError("token.ended");
  }
  // SH10, SH16: an app's token stands while its session is on and its app is an app.
  if (typeof found.token.doc.app === "string" && !kernel.reading(() => appTokenStands(kernel, found.token))) {
    // SH10: an app's token that ended is removed, with its frame; none is kept ended.
    const owner = found.user.id;
    kernel.transaction(() => forget(kernel, owner, found.token));
    throw new AtomError("token.ended");
  }
  if (!quiet) kernel.transaction(() => used(kernel, found.token));
  const { permissions, atoms } = found.token.doc;
  return {
    user: found.user.id,
    how: "token",
    scope: { token: found.token.id, permissions: Array.isArray(permissions) ? permissions.map(String) : [], atoms: Array.isArray(atoms) ? atoms.map(String) : null },
  };
}

/** W15: `GET /api/v1/me`, asked as `asking` says: Atom's own way, or the one the tests choose. */
export const whoAsks =
  (gate: Gate, asking: (req: Request) => Asker): Handler =>
  req => {
    // Who asks is found first, and may write when a session was last used (A30); then one reading.
    const asker = asking(req);
    const local = isSocketRequest(req) || isLoopback(addressOf(req));
    return gate.kernel.reading(() => me(gate, asker, local));
  };

/**
 * W15: who asks; with a session, how it began and when it ends at the latest, and its guard
 * (W11); with a token, its name, its end, its permissions, and the atoms it is bound to, by
 * name only where the user may read them now.
 */
export function me(gate: Gate, asker: Asker, local = false): Response {
  const { kernel } = gate;
  const user = kernel.get(asker.user);
  const base = { user: { id: asker.user, name: user?.name ?? null }, guest: asker.how === "guest" };
  // W15: one's own directory, to a session (and null to the guest); never to a token (SH18).
  // OW11: on loopback or the profile's socket, tell a guest whether avioos is set up yet.
  if (asker.how === "guest") {
    if (!local) return answer({ ...base, directory: null });
    let setup: "none" | "recover" | "ready" = "ready";
    if (nobodyCanSignIn(kernel)) {
      const rootId = kernel.byUrn("user/root")?.id;
      setup = administrators(kernel).some(id => id !== rootId) ? "recover" : "none";
    }
    return answer({ ...base, directory: null, setup, platform: process.platform, local: true });
  }
  const scope = asker.scope;
  if (scope !== undefined) {
    const token = kernel.get(scope.token)!;
    const reader: Asker = { user: asker.user, how: "session" };
    const atoms = scope.atoms?.map(id => {
      const atom = readable(kernel, reader, kernel.get(id));
      return atom === null ? { id } : { id, name: atom.name };
    }) ?? null;
    return answer({ ...base, token: { id: token.id, name: token.doc.label, ends: token.doc.ends, permissions: scope.permissions, atoms } });
  }
  if (asker.how !== "session") return answer(base);
  const session = gate.kernel.byUrn(`session/${asker.session}`);
  const pendingRecoveries = asker.session !== undefined && hasPendingRecoveries(kernel, asker.user, asker.session);
  return answer({
    ...base,
    directory: directoryOf(kernel, asker.user)?.id ?? null,
    session: { began: session?.doc.began, ends: session?.doc.ends, how: session?.doc.how },
    guard: guardOf(gate.key, asker.session!),
    ...(pendingRecoveries ? { recoveries: true } : {}),
  });
}

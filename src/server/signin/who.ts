// Who asks a request (A1, W10, W15): a token, a session, or the guest.

import { isActiveAdministrator } from "../activity/access";
import { directoryOf } from "../directory";
import { AtomError, type Id } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { type Asker, recordAsker, guest, type Scope } from "../asker";
import { type AskerOf, readable } from "../atoms";
import { guardOf } from "../secrets";
import { addressOf, answer, type Handler, isSocketRequest } from "../serve";
import { isLoopback } from "../settings";
import { endSession, sessionOf, used } from "../store/sessions";
import { type FoundToken, tokenOf } from "../store/tokens";
import { countAgentCall } from "../agents/rate";
import { agentScope } from "../agents/scope";
import { endFound } from "../agents/stop";
import { anAdministratorBesides, nobodyCanSignIn } from "../store/users";
import { appTokenStands, forget } from "../apps/tokens";
import { manifestFor } from "../apps/builtin";
import { hasPendingRecoveries } from "../yours/recoveries";
import { cookieOf, type Gate, overPlainHttp } from "./gate";

/**
 * A1, W10: who asks. A bearer token first, and then the cookie is not read; else the session
 * cookie; else the guest. A token or a session that ended or is unknown is answered so, never
 * as the guest. LV2: read-only GET requests with `X-Atom-Passive: 1` (and `/api/v1/watch`
 * upgrades via `passive = true`) never write `used` (A30), so open tabs do not defeat `idle_days` (A7).
 */
export async function askerOf(gate: Gate, req: Request, passive = false): Promise<Asker> {
  const quiet = passive || (req.method === "GET" && req.headers.get("x-atom-passive") === "1");
  const authorization = req.headers.get("authorization") ?? "";
  if (/^bearer\s/i.test(authorization)) return bearer(gate, authorization.replace(/^bearer\s+/i, "").trim(), quiet);
  const token = cookieOf(req, gate.cookie);
  if (token === null) return guest(gate.kernel);
  // A43: over plain http from elsewhere only tokens are taken; a session's cookie would cross the network as it is.
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const found = await gate.kernel.reading(tx => sessionOf(tx, token));
  if (found.state === "unknown") throw new AtomError("session.unknown");
  if (found.state === "ended") {
    const off = found.session;
    if (off !== undefined) await gate.kernel.transaction(tx => endSession(tx, off, "switched off"));
    throw new AtomError("session.ended");
  }
  if (!quiet) await gate.kernel.transaction(tx => used(tx, found.session));
  return recordAsker({ user: found.user.id, how: "session", session: found.digest });
}

/**
 * GW3, GW7: who asks on a host of the gateway: the user of a bearer token, else the guest.
 * The cookie is not read. A token that ended or is unknown is answered so (W10).
 */
export async function askerOnHost(gate: Gate, req: Request): Promise<Asker> {
  const authorization = req.headers.get("authorization") ?? "";
  if (/^bearer\s/i.test(authorization)) return bearer(gate, authorization.replace(/^bearer\s+/i, "").trim());
  return guest(gate.kernel);
}

/**
 * AG2, AG5, AG17: records a verified bearer token (personal or agent) as the asker, counts
 * every agent call in one shared place across every door (API, `/mcp`, gateway), and updates `used`.
 */
export async function recordTokenAsker(
  kernel: Kernel,
  found: FoundToken & { state: "on" },
  quiet: boolean,
): Promise<Asker & { how: "token"; scope: Scope }> {
  const agent = found.agent;
  let asker: Asker & { how: "token"; scope: Scope };
  if (agent !== undefined) {
    const scope = await kernel.reading(tx => agentScope(tx, found.token, agent));
    asker = recordAsker(
      { user: found.user.id, how: "token" as const, scope, agent: { id: agent.id, owner: found.user.id, revision: agent.revision } },
      found.token,
    );
    await countAgentCall(kernel, asker);
  } else {
    const { permissions, atoms, exact, app, place, mode } = found.token.doc;
    const scope: Scope = {
      token: found.token.id,
      permissions: Array.isArray(permissions) ? permissions.map(String) : [],
      atoms: Array.isArray(atoms) ? atoms.map(String) : null,
      ...(exact === true ? { exact: true } : {}),
      ...(typeof app === "string" && typeof place === "string"
        ? {
            app: Object.freeze({
              id: app as Id,
              place: place as Id,
              ...(mode === "read" || mode === "edit" ? { mode } : {}),
            }),
          }
        : {}),
    };
    asker = recordAsker({ user: found.user.id, how: "token" as const, scope }, found.token);
  }
  if (!quiet) await kernel.transaction(tx => used(tx, found.token));
  return asker;
}

/** A31 to A33: the user of a token, with what the token may do. */
async function bearer(gate: Gate, text: string, quiet = false): Promise<Asker> {
  const { kernel } = gate;
  const now = (gate.now ?? Date.now)();
  const found = await kernel.reading(tx => tokenOf(tx, text, now));
  if (found.state === "unknown") throw new AtomError("token.unknown");
  if (found.state === "ended") {
    await endFound(kernel, found);
    throw new AtomError("token.ended", found.agentStopped ? "agent.stopped" : undefined);
  }
  // SH10, SH16: an app's token stands while its session is on and its app is an app.
  if (typeof found.token.doc.app === "string" && !(await kernel.reading(tx => appTokenStands(tx, found.token, manifestFor(kernel), now)))) {
    // SH10: an app's token that ended is removed, with its frame; none is kept ended.
    const owner = found.user.id;
    await kernel.transaction(tx => forget(tx, owner, found.token));
    throw new AtomError("token.ended");
  }
  return recordTokenAsker(kernel, found, quiet);
}

/** W15: `GET /api/v1/me`, asked as `asking` says: Atom's own way, or the one the tests choose. */
export const whoAsks =
  (gate: Gate, asking: AskerOf, build?: string | (() => string)): Handler =>
  async req => {
    // Who asks is found first, and may write when a session was last used (A30); then one reading.
    const asker = await asking(req);
    const local = isSocketRequest(req) || isLoopback(addressOf(req));
    const currentBuild = typeof build === "function" ? build() : build;
    return gate.kernel.reading(tx => me(gate, asker, local, tx, currentBuild));
  };

/**
 * W15: who asks; with a session, how it began and when it ends at the latest, and its guard
 * (W11); with a token, its name, its end, its permissions, and the atoms it is bound to, by
 * name only where the user may read them now.
 */
export async function me(gate: Gate, asker: Asker, local = false, kernel: KernelReader = gate.kernel, build?: string): Promise<Response> {
  const user = await kernel.get(asker.user);
  const base = { user: { id: asker.user, name: user?.name ?? null }, guest: asker.how === "guest" };
  // W15: one's own directory, to a session (and null to the guest); never to a token (SH18).
  // OW11: on loopback or the profile's socket, tell a guest whether avioos is set up yet.
  if (asker.how === "guest") {
    if (!local) return answer({ ...base, directory: null });
    let setup: "none" | "recover" | "ready" = "ready";
    if (await nobodyCanSignIn(kernel)) {
      const rootId = (await kernel.byUrn("user/root"))?.id;
      setup = (await anAdministratorBesides(kernel, rootId)) ? "recover" : "none";
    }
    return answer({ ...base, directory: null, setup, platform: process.platform, local: true });
  }
  const scope = asker.scope;
  if (scope !== undefined) {
    const token = (await kernel.get(scope.token))!;
    const reader: Asker = { user: asker.user, how: "session" };
    let atoms: Array<{ id: Id; name?: string }> | null = null;
    if (scope.atoms !== null) {
      atoms = [];
      for (const id of scope.atoms) {
        const atom = await readable(kernel, reader, await kernel.get(id));
        atoms.push(atom === null ? { id } : { id, name: atom.name });
      }
    }
    return answer({
      ...base,
      token: {
        id: token.id,
        name: token.doc.label,
        ends: token.doc.ends,
        permissions: scope.permissions,
        atoms,
        ...(scope.exact === true ? { exact: true } : {}),
      },
    });
  }
  if (asker.how !== "session") return answer(base);
  const session = await kernel.byUrn(`session/${asker.session}`);
  const [directory, admin, pendingRecoveries] = await Promise.all([
    directoryOf(kernel, asker.user),
    isActiveAdministrator(kernel, asker),
    asker.session !== undefined ? hasPendingRecoveries(kernel, asker, asker.session) : Promise.resolve(false),
  ]);
  return answer({
    ...base,
    admin,
    directory: directory?.id ?? null,
    session: { began: session?.doc.began, ends: session?.doc.ends, how: session?.doc.how },
    guard: guardOf(gate.key, asker.session!),
    ...(build !== undefined ? { build } : {}),
    ...(pendingRecoveries ? { recoveries: true } : {}),
  });
}

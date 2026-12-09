// Signing in (who-is-asking.md): who asks a request (A1, W10), the setup code (A38, A39),
// a password (A11 to A15), a session and its cookie (A6 to A10), signing out, and the guard
// of a browser's request against forgery (W11, W12).

import { chmodSync, closeSync, openSync, rmSync, writeSync } from "node:fs";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import {
  administrators,
  checkPassword,
  endSession,
  folderOf,
  hashOf,
  keepPassword,
  madeOtherwise,
  makeSession,
  nobodyCanSignIn,
  nothingToCheck,
  passwordHolds,
  passwordOf,
  sessionNumbers,
  sessionOf,
  tokenOf,
  endToken,
  used,
  userNamed,
} from "./accounts";
import { guest, type Asker } from "./asker";
import { readable } from "./atoms";
import { bodyOf, OTHER_BODY_LIMIT, welcome } from "./changes";
import { digestOf, guardOf, newCode, same } from "./secrets";
import { addressOf, answer, cleared, type Log, type Routes } from "./serve";
import { isLoopback } from "./settings";
import { addressKey, AtOnce, Counted, triesOf } from "./throttle";

/** A38: the setup code is good for an hour. */
const SETUP_HOURS = 1;

export interface Gate {
  kernel: Kernel;
  /** A43: Atom answers plain http from other machines: there, only tokens are taken. */
  plainHttp: boolean;
  key: Buffer;
  /** A42: Atom's own origin. */
  origin: string;
  /** A10: the name of the session cookie. */
  cookie: string;
  /** A15: tries by name as typed, and by address. */
  names: Counted;
  addresses: Counted;
  /** A14. */
  atOnce: AtOnce;
  /** A38: the setup code while there is one. */
  setup: { code: string; until: number; file: string | null } | null;
}

/** A10: `__Host-atom-session` over TLS; on this machine over http, one name for each port. */
export function cookieNameOf(origin: string): string {
  const url = new URL(origin);
  return url.protocol === "https:" ? "__Host-atom-session" : `atom-session-${url.port || "80"}`;
}

export function gateOf(kernel: Kernel, key: Buffer, origin: string, plainHttp = false): Gate {
  void nothingToCheck();
  return { kernel, plainHttp, key, origin, cookie: cookieNameOf(origin), names: new Counted(), addresses: new Counted(), atOnce: new AtOnce(), setup: null };
}

/**
 * A1, W10: who asks. A bearer token first, and then the cookie is not read; else the session
 * cookie; else the guest. A token or a session that ended or is unknown is answered so, never
 * as the guest.
 */
export function askerOf(gate: Gate, req: Request): Asker {
  const authorization = req.headers.get("authorization") ?? "";
  if (/^bearer\s/i.test(authorization)) return bearer(gate, authorization.replace(/^bearer\s+/i, "").trim());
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
  gate.kernel.transaction(() => used(gate.kernel, found.session));
  return { user: found.user.id, how: "session", session: found.digest };
}

/** A31 to A33: the user of a token, with what the token may do. */
function bearer(gate: Gate, text: string): Asker {
  const { kernel } = gate;
  const found = kernel.reading(() => tokenOf(kernel, text));
  if (found.state === "unknown") throw new AtomError("token.unknown");
  if (found.state === "ended") {
    const off = found.token;
    if (off !== undefined) kernel.transaction(() => endToken(kernel, off, "switched off"));
    throw new AtomError("token.ended");
  }
  kernel.transaction(() => used(kernel, found.token));
  const { permissions, atoms } = found.token.doc;
  return {
    user: found.user.id,
    how: "token",
    scope: { token: found.token.id, permissions: Array.isArray(permissions) ? permissions.map(String) : [], atoms: Array.isArray(atoms) ? atoms.map(String) : null },
  };
}

/**
 * W11, W12: a request from a browser is Atom's own. One that says where it comes from
 * (`Origin`, or `Sec-Fetch-Site`) has to say Atom's origin; one that says neither is not a
 * browser's, as a browser says it of every request that changes something across sites.
 */
export function fromAtom(gate: Gate, req: Request): void {
  const origin = req.headers.get("origin");
  if (origin !== null) {
    if (origin !== gate.origin) throw new AtomError("request.forged");
    return;
  }
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") throw new AtomError("request.forged");
}

/** W11: a change asked with a session carries the guard Atom gave that session, and is Atom's own. */
export function guarded(gate: Gate, req: Request, asker: Asker): void {
  if (asker.how !== "session") return;
  fromAtom(gate, req);
  const carried = req.headers.get("x-atom-guard");
  if (carried === null || !same(carried, guardOf(gate.key, asker.session!))) throw new AtomError("request.forged");
}

export function signInRoutes(gate: Gate, asking: (req: Request) => Asker = req => askerOf(gate, req)): Routes {
  const { kernel } = gate;
  return {
    "/api/v1/sign-in/password": {
      POST: async req => {
        // W12: a request that makes a session is Atom's own, and does not read the cookie.
        fromAtom(gate, req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
        // A44: a way that is off. A43: over plain http from elsewhere, a password would cross the network as it is.
        if ((settings?.ways as { password?: unknown } | undefined)?.password !== true || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
        const name = typeof body.name === "string" ? body.name : "";
        const password = typeof body.password === "string" ? body.password : "";
        // A15: counted by the name as typed, and by the address, when the try begins.
        const tries = triesOf(settings);
        const byAddress = `address ${addressKey(addressOf(req))}`;
        gate.addresses.begin(byAddress, tries);
        // A name of any length is counted by its digest, so that a count is small.
        gate.names.begin(`name ${digestOf(name)}`, tries);
        return gate.atOnce.run(async () => {
          const found = kernel.reading(() => {
            const user = userNamed(kernel, name);
            const hash = user === null || user.doc.off === true ? null : passwordOf(kernel, user.id);
            return { user, hash };
          });
          // A13: one answer for every way of failing, after the password function ran once.
          if (!(await passwordHolds(gate.key, found.hash, password)) || found.user === null) throw new AtomError("sign_in.refused");
          // A15: a success clears the count of the name, and is no failure of the address.
          gate.names.clear(`name ${digestOf(name)}`);
          gate.addresses.succeeded(byAddress);
          // A11: a hash made with other settings is made again.
          const again = madeOtherwise(found.hash!) ? await hashOf(gate.key, password) : null;
          return signedIn(gate, found.user.id, "password", 200, () => {
            // A4: the user is read again where the session is made: one switched off or removed
            // while the password was checked gets none.
            const now = kernel.get(found.user!.id);
            if (now === null || now.doc.off === true) throw new AtomError("sign_in.refused");
            // A28: a password changed while this one was checked is not this one: no session, and nothing written back.
            if (passwordOf(kernel, found.user!.id) !== found.hash) throw new AtomError("sign_in.refused");
            if (again !== null) keepPassword(kernel, found.user!.id, again);
          });
        });
      },
    },
    "/api/v1/setup": {
      POST: async req => {
        fromAtom(gate, req);
        if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
        // A39: only on this machine: a loopback address, and a loopback name in Host.
        if (!isLoopback(addressOf(req)) || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.get("host") ?? "")) {
          throw new AtomError("setup.refused");
        }
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
        gate.addresses.begin(`setup ${addressKey(addressOf(req))}`, triesOf(settings));
        const setup = gate.setup;
        if (setup === null || Date.now() > setup.until) throw new AtomError("setup.refused");
        if (typeof body.code !== "string" || !same(body.code, setup.code)) throw new AtomError("sign_in.refused");
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (name === "") throw new AtomError("input.invalid", "name");
        const password = checkPassword(body.password);
        const hash = await hashOf(gate.key, password);
        return signedIn(gate, null, "setup", 201, () => {
          // One transaction: a second one, or one after an administrator has a way, is refused.
          if (gate.setup !== setup || !nobodyCanSignIn(kernel)) throw new AtomError("setup.refused");
          const user = setupUser(kernel, name);
          keepPassword(kernel, user, hash);
          return user;
        }, () => {
          // Once the transaction holds: the code is taken, and its file goes.
          gate.setup = null;
          if (setup.file !== null) rmSync(setup.file, { force: true });
        });
      },
    },
    "/api/v1/sign-out": {
      POST: async req => {
        const asker = askerOf(gate, req);
        if (asker.how !== "session") throw new AtomError("session.unknown");
        guarded(gate, req, asker);
        kernel.transaction(() => {
          const session = kernel.byUrn(`session/${asker.session}`);
          if (session !== null) endSession(kernel, session, "signed out");
        });
        return answer({ signed_out: true }, 200, { "Set-Cookie": cleared(gate.cookie) });
      },
    },
    "/api/v1/me": {
      GET: req => {
        const asker = asking(req);
        return kernel.reading(() => me(gate, asker));
      },
    },
  };
}

/**
 * W15: who asks; with a session, how it began and when it ends at the latest, and its guard
 * (W11); with a token, its name, its end, its permissions, and the atoms it is bound to, by
 * name only where the user may read them now.
 */
export function me(gate: Gate, asker: Asker): Response {
  const { kernel } = gate;
  const user = kernel.get(asker.user);
  const base = { user: { id: asker.user, name: user?.name ?? null }, guest: asker.how === "guest" };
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
  return answer({ ...base, session: { began: session?.doc.began, ends: session?.doc.ends, how: session?.doc.how }, guard: guardOf(gate.key, asker.session!) });
}

/**
 * A6, A9, A10: a session for the user, made in the transaction that does what signing in
 * does, answered with the cookie that carries its token and the guard of its requests.
 */
function signedIn(gate: Gate, user: Id | null, how: string, status: number, work: () => Id | void, held: () => void = () => {}): Response {
  const { kernel } = gate;
  const made = kernel.transaction(() => {
    const who = work() ?? user!;
    return { who, ...makeSession(kernel, who, how), name: kernel.get(who)!.name };
  });
  held();
  const { latestDays } = sessionNumbers(kernel);
  const https = gate.cookie.startsWith("__Host-");
  // A9, A10: HttpOnly, Secure, SameSite=Lax, Path=/, no domain; over TLS it lasts the session's latest end.
  const cookie = new Bun.Cookie(gate.cookie, made.token, { path: "/", httpOnly: true, secure: true, sameSite: "lax", ...(https ? { maxAge: latestDays * 86400 } : {}) }).serialize();
  const digest = String(made.session.urn).slice("session/".length);
  return answer(
    { user: { id: made.who, name: made.name }, guard: guardOf(gate.key, digest), ends: made.session.doc.ends },
    status,
    { "Set-Cookie": cookie },
  );
}

/** A39: the administrator named so, or the first user, made in the administrators and in `authenticated`. */
function setupUser(kernel: Kernel, name: string): Id {
  const there = userNamed(kernel, name);
  if (there !== null) {
    if (!administrators(kernel).includes(there.id)) throw new AtomError("setup.refused");
    return there.id;
  }
  const users = kernel.byUrn("users")!;
  const user = kernel.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
  welcome(kernel, user, { user: user.id, how: "session" });
  kernel.create({ parent_id: kernel.byUrn("group/administrators/members")!.id, doc: { name: user.id, type: "atom.group.member" } });
  return user.id;
}

/**
 * A38: while no administrator has a way to sign in, a setup code: written to `<store>.setup`
 * for its owner alone, said in the log when Atom's output is a terminal; for a store in
 * memory, only said. A new start gives a new one.
 */
export function setupCodeFor(gate: Gate, store: string, log: Log, terminal = Boolean(process.stdout.isTTY)): void {
  if (!gate.kernel.reading(() => nobodyCanSignIn(gate.kernel))) return;
  const code = newCode();
  const file = store === ":memory:" ? null : `${store}.setup`;
  if (file !== null) {
    rmSync(file, { force: true });
    const handle = openSync(file, "wx", 0o600);
    try {
      writeSync(handle, `${code}\n`);
    } finally {
      closeSync(handle);
    }
    chmodSync(file, 0o600);
  }
  gate.setup = { code, until: Date.now() + SETUP_HOURS * 3600_000, file };
  if (file !== null) log.info(`no administrator can sign in: the setup code is in ${file}, good for an hour`);
  if (file === null || terminal) log.info(`the setup code: ${code}`);
}

/**
 * A43: a request from elsewhere than this machine, when Atom's origin is plain http: said
 * with plain_http, or through a front server that speaks http to its clients.
 */
function overPlainHttp(gate: Gate, req: Request): boolean {
  return !gate.origin.startsWith("https:") && !isLoopback(addressOf(req));
}

function cookieOf(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  return header === null ? null : new Bun.CookieMap(header).get(name);
}

export type { Atom };
export { folderOf };

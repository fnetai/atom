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
  everyOne,
  passkeyOf,
  passkeyUsed,
  removeSecondStep,
  SESSION,
  secondStepOf,
  sessionOf,
  takeStep,
  TOKEN,
  tokenEndedAt,
  tokenOf,
  endToken,
  used,
  userNamed,
} from "./accounts";
import { guest, type Asker } from "./asker";
import { readable } from "./atoms";
import { passkeysOffered, relyingPartyOf, usedPasskey } from "./passkeys";
import { bodyOf, OTHER_BODY_LIMIT, welcome } from "./changes";
import { digestOf, guardOf, keyed, newCode, newToken, same } from "./secrets";
import { addressOf, answer, cleared, failure, type Log, type Routes } from "./serve";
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
  /** A38: the setup code while there is one; A55: for one administrator, when it lets that one back in. */
  setup: { code: string; until: number; file: string | null; for?: Id } | null;
  /** A21: sign-ins waiting for their second step, by the digest of their handle. */
  steps: Map<string, Waiting>;
  /** A18: the challenges of passkeys given and not yet answered, by their digest. */
  challenges: Map<string, Challenge>;
}

/** A21: a password that held, for a user with a second step, waiting for the step in the browser that gave it. */
interface Waiting {
  user: Id;
  /** The digest of the value of the step cookie of that browser. */
  browser: string;
  until: number;
  /** A28: the hash the password held against; another by the time of the step is not this one. */
  hash: string;
  /** A11: the hash made again, when it was made with other settings. */
  again: string | null;
  /** A15, A16: what the tries of the name were counted by when the password held. */
  byName: string;
}

/**
 * A18: a challenge for a passkey, good once and for five minutes: to sign in, bound to the
 * browser that asked for it (by the digest of its cookie); to add one, to the user and the
 * session that asked for it.
 */
export interface Challenge {
  purpose: "sign-in" | "add";
  until: number;
  browser?: string;
  address?: string;
  user?: Id;
  session?: string;
}

const CHALLENGE_MINUTES = 5;
/** At most this many wait at once, and this many of one address, so that a flood pushes out no one's but its own. */
const CHALLENGES_AT_MOST = 10_000;
const CHALLENGES_OF_ONE_AT_MOST = 10;

/** A16: a browser's mark lasts a year from the last sign-in that gave it. */
const MARK_DAYS = 365;

/** A21: a step is taken within five minutes; at most this many wait at once. */
const STEP_MINUTES = 5;
const WAITING_AT_MOST = 10_000;
/** A21: and at most this many of one user, so that one user does not push out another's. */
const WAITING_OF_ONE_AT_MOST = 10;

/** A10: `__Host-atom-session` over TLS; on this machine over http, one name for each port. */
export function cookieNameOf(origin: string): string {
  const url = new URL(origin);
  return url.protocol === "https:" ? "__Host-atom-session" : `atom-session-${url.port || "80"}`;
}

export function gateOf(kernel: Kernel, key: Buffer, origin: string, plainHttp = false): Gate {
  void nothingToCheck();
  return { kernel, plainHttp, key, origin, cookie: cookieNameOf(origin), names: new Counted(), addresses: new Counted(), atOnce: new AtOnce(), setup: null, steps: new Map(), challenges: new Map() };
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
        // W12: a request that makes a session is Atom's own, and does not read the session cookie.
        fromAtom(gate, req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
        // A44: a way that is off. A43: over plain http from elsewhere, a password would cross the network as it is.
        if ((settings?.ways as { password?: unknown } | undefined)?.password !== true || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
        const name = typeof body.name === "string" ? body.name : "";
        const password = typeof body.password === "string" ? body.password : "";
        // A15: counted by the name as typed, and by the address, when the try begins; A16: in a
        // browser that signed in as that user, the tries of the name are counted apart.
        const tries = triesOf(settings);
        const byAddress = `address ${addressKey(addressOf(req))}`;
        gate.addresses.begin(byAddress, tries);
        const byName = kernel.reading(() => nameKey(gate, req, name, userNamed(kernel, name)?.id ?? null));
        gate.names.begin(byName, tries);
        return gate.atOnce.run(async () => {
          const found = kernel.reading(() => {
            const user = userNamed(kernel, name);
            const hash = user === null || user.doc.off === true ? null : passwordOf(kernel, user.id);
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
          if (kernel.reading(() => secondStepOf(kernel, found.user!.id)) !== null) return stepRequired(gate, found.user.id, found.hash!, again, byName);
          gate.names.clear(byName);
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
          if (gate.setup !== setup) throw new AtomError("setup.refused");
          if (setup.for !== undefined) {
            // A55: the code lets one administrator back in: a new password, its second step
            // gone with its recovery codes, its sessions ended.
            const user = userNamed(kernel, name);
            if (user === null || user.id !== setup.for || !administrators(kernel).includes(user.id)) throw new AtomError("setup.refused");
            keepPassword(kernel, user.id, hash);
            removeSecondStep(kernel, user.id);
            // As a new password does (A28): its sessions end, its tokens stay.
            for (const session of everyOne(kernel, "sessions", user.id, SESSION)) endSession(kernel, session, "let back in");
            return user.id;
          }
          if (!nobodyCanSignIn(kernel)) throw new AtomError("setup.refused");
          const user = setupUser(kernel, name);
          keepPassword(kernel, user, hash);
          return user;
        }, () => {
          // Once the transaction holds: the code is taken, and its file goes.
          gate.setup = null;
          if (setup.file !== null) rmSync(setup.file, { force: true });
        }, undefined, who => (setup.for === undefined ? {} : { stays: staysOf(kernel, who) }));
      },
    },
    // A18 to A20: a passkey signs in without a name and without a password.
    "/api/v1/sign-in/passkey/challenge": {
      POST: req => {
        fromAtom(gate, req);
        passkeysOn(gate, req);
        const browser = newToken();
        const challenge = newChallenge(gate, { purpose: "sign-in", until: 0, browser: digestOf(browser), address: addressKey(addressOf(req)) });
        const cookie = new Bun.Cookie(passkeyCookieOf(gate), browser, { path: "/", httpOnly: true, secure: true, sameSite: "strict", maxAge: CHALLENGE_MINUTES * 60 }).serialize();
        // A18: only passkeys the device finds by itself: none is named, so nothing says who has one.
        return answer({ challenge, rpId: relyingPartyOf(gate.origin), userVerification: "required", timeout: CHALLENGE_MINUTES * 60_000, allowCredentials: [] }, 200, { "Set-Cookie": cookie });
      },
    },
    "/api/v1/sign-in/passkey": {
      POST: async req => {
        fromAtom(gate, req);
        passkeysOn(gate, req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        // A15: counted by the address; A16: never by a name, which a passkey does not give.
        const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
        const byAddress = `address ${addressKey(addressOf(req))}`;
        gate.addresses.begin(byAddress, triesOf(settings));
        const response = (body.response ?? {}) as Record<string, unknown>;
        const clientDataJSON = bytesOf(response.clientDataJSON);
        const entry = takeChallenge(gate, clientDataJSON);
        const browser = cookieOf(req, passkeyCookieOf(gate));
        if (entry.browser === undefined || browser === null || !same(digestOf(browser), entry.browser)) throw new AtomError("sign_in.refused");
        const found = kernel.reading(() => passkeyOf(kernel, bytesOf(body.rawId ?? body.id)));
        if (found === null) throw new AtomError("sign_in.refused");
        // A18: a passkey the device finds by itself says whose it is; it has to be the user Atom keeps it for.
        if (Buffer.from(bytesOf(response.userHandle ?? "")).toString() !== found.user.id) throw new AtomError("sign_in.refused");
        const counter = await usedPasskey({ clientDataJSON, authenticatorData: bytesOf(response.authenticatorData), signature: bytesOf(response.signature) }, gate.origin, found.key);
        const answered = signedIn(gate, found.user.id, "passkey", 200, () => {
          // A4: the user, and the passkey, read again where the session is made.
          const now = kernel.get(found.user.id);
          const passkey = kernel.get(found.passkey.id);
          if (now === null || now.doc.off === true || passkey === null || passkey.parent_id !== found.passkey.parent_id) throw new AtomError("sign_in.refused");
          passkeyUsed(kernel, passkey, counter);
        }, () => gate.addresses.succeeded(byAddress));
        answered.headers.append("Set-Cookie", cleared(passkeyCookieOf(gate)));
        return answered;
      },
    },
    "/api/v1/sign-in/step": {
      POST: async req => {
        fromAtom(gate, req);
        if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
        // A44: the step finishes a sign-in by password, which may have been turned off since.
        if ((settings?.ways as { password?: unknown } | undefined)?.password !== true) throw new AtomError("sign_in.way_off");
        const tries = triesOf(settings);
        const byAddress = `address ${addressKey(addressOf(req))}`;
        gate.addresses.begin(byAddress, tries);
        // A21: the handle, in the browser it was given to, within its five minutes.
        const handle = typeof body.handle === "string" ? digestOf(body.handle) : "";
        const waiting = gate.steps.get(handle);
        const browser = cookieOf(req, stepCookieOf(gate));
        if (waiting === undefined || browser === null || !same(digestOf(browser), waiting.browser) || Date.now() > waiting.until) throw new AtomError("sign_in.refused");
        // A22, A15: a wrong code counts with the tries of signing in as that user, as the password was counted (A16).
        const byName = waiting.byName;
        gate.names.begin(byName, tries);
        const code = typeof body.code === "string" ? body.code : "";
        let how = "";
        const answered = signedIn(gate, waiting.user, "", 200, () => {
          const now = kernel.get(waiting.user);
          if (now === null || now.doc.off === true) throw new AtomError("sign_in.refused");
          // A28: a password changed since it held is not this one.
          if (passwordOf(kernel, waiting.user) !== waiting.hash) throw new AtomError("sign_in.refused");
          const taken = takeStep(kernel, gate.key, waiting.user, code);
          if (taken === null) throw new AtomError("sign_in.refused");
          how = `password+${taken}`;
          if (waiting.again !== null) keepPassword(kernel, waiting.user, waiting.again);
        }, () => {
          gate.steps.delete(handle);
          gate.names.clear(byName);
          gate.addresses.succeeded(byAddress);
        }, () => how);
        answered.headers.append("Set-Cookie", cleared(stepCookieOf(gate)));
        return answered;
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
function signedIn(gate: Gate, user: Id | null, how: string, status: number, work: () => Id | void, held: () => void = () => {}, howNow: () => string = () => how, more: (who: Id) => object = () => ({})): Response {
  const { kernel } = gate;
  const made = kernel.transaction(() => {
    const who = work() ?? user!;
    return { who, ...makeSession(kernel, who, howNow()), name: kernel.get(who)!.name, more: more(who) };
  });
  held();
  const { latestDays } = sessionNumbers(kernel);
  const https = gate.cookie.startsWith("__Host-");
  // A9, A10: HttpOnly, Secure, SameSite=Lax, Path=/, no domain; over TLS it lasts the session's latest end.
  const cookie = new Bun.Cookie(gate.cookie, made.token, { path: "/", httpOnly: true, secure: true, sameSite: "lax", ...(https ? { maxAge: latestDays * 86400 } : {}) }).serialize();
  const digest = String(made.session.urn).slice("session/".length);
  const answered = answer({ user: { id: made.who, name: made.name }, guard: guardOf(gate.key, digest), ends: made.session.doc.ends, ...made.more }, status, { "Set-Cookie": cookie });
  // A16: and the browser is marked as one that signed in as this user.
  answered.headers.append("Set-Cookie", markCookie(gate, made.who));
  return answered;
}

/**
 * A16: the mark of a browser that signed in as a user: the user, when it was given, a value
 * from the system's generator, and their HMAC (markMac), so that only Atom makes one. It is
 * not a way to sign in: it only counts the tries of that user's name apart.
 */
function markCookie(gate: Gate, user: Id): string {
  const issued = String(Date.now());
  const nonce = newToken();
  const value = `${user}.${issued}.${nonce}.${markMac(gate, user, issued, nonce)}`;
  return new Bun.Cookie(markCookieOf(gate), value, { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: MARK_DAYS * 86400 }).serialize();
}

/**
 * A16: the HMAC of a mark binds it to its user, to when it was given, and to how the user signs
 * in now: its password and its second step. A new password, or a second step added or removed,
 * makes every mark given before it count as none.
 */
function markMac(gate: Gate, user: Id, issued: string, nonce: string): string {
  const { kernel } = gate;
  const now = kernel.reading(() => `${passwordOf(kernel, user) ?? ""}\n${secondStepOf(kernel, user)?.doc.at ?? ""}`);
  return keyed(gate.key, "mark", `${user}\n${issued}\n${nonce}\n${digestOf(now)}`);
}

export function markCookieOf(gate: Pick<Gate, "cookie">): string {
  return gate.cookie.replace("session", "known");
}

/**
 * A15, A16: what the tries of a name are counted by: the name, as typed, by its digest so that
 * a count is small; and, in a browser with a good mark of the user of that name, the marked
 * count of that user, one for all its marks, so that who tries the name elsewhere does not
 * hold those browsers out.
 */
export function nameKey(gate: Gate, req: Request, name: string, user: Id | null): string {
  const byName = `name ${digestOf(name)}`;
  const mark = user === null ? null : cookieOf(req, markCookieOf(gate));
  // The HMAC binds the mark to its user: a mark of another user does not hold for this one.
  const [, issued, nonce, mac] = mark?.split(".") ?? [];
  if (issued === undefined || nonce === undefined || mac === undefined || !/^\d+$/.test(issued)) return byName;
  if (!(Date.now() - Number(issued) < MARK_DAYS * 86_400_000) || !same(mac, markMac(gate, user!, issued, nonce))) return byName;
  // Every mark of a user counts as one: two counts of the name, not one for each mark.
  return `${byName} known`;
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
 * A55: what letting an administrator back in leaves as it was, for it to look at: its tokens
 * on, and its passkeys, either of which whoever took its account may have made.
 */
function staysOf(kernel: Kernel, user: Id): { tokens: { id: Id; name: unknown; made: unknown }[]; passkeys: { id: Id; name: unknown; at: unknown }[] } {
  const tokens = everyOne(kernel, "tokens", user, TOKEN)
    .filter(token => tokenEndedAt(token) === null)
    .map(token => ({ id: token.id, name: token.doc.label, made: token.doc.made }));
  const folder = folderOf(kernel, "sign-in", user, false);
  const passkeys = (folder === null ? [] : kernel.children(folder.id, { limit: 1000 }).atoms)
    .filter(way => way.type === "atom.user.passkey")
    .map(way => ({ id: way.id, name: way.doc.label, at: way.doc.at }));
  return { tokens, passkeys };
}

/**
 * A55: what `ATOM_RECOVER` says of the administrator it names, past its name: the first 16 hex
 * digits of a digest of how it signs in now, so that the value is good for that state alone,
 * and one left behind after it was taken gives nothing.
 */
export function recoveryStamp(kernel: Kernel, user: Id): string {
  const now = `${user}\n${passwordOf(kernel, user) ?? ""}\n${secondStepOf(kernel, user)?.doc.at ?? ""}`;
  return digestOf(`atom recover\n${now}`).slice(0, 16);
}

/**
 * A38: while no administrator has a way to sign in, a setup code: written to `<store>.setup`
 * for its owner alone, said in the log when Atom's output is a terminal; for a store in
 * memory, only said. A new start gives a new one.
 */
export function setupCodeFor(gate: Gate, store: string, log: Log, terminal = Boolean(process.stdout.isTTY), recover: string | null = null): void {
  // A55: an administrator who lost its second step is let back in from this machine, said for one
  // start, as `<name>:<stamp>`; said by its name alone, Atom says the stamp and does not start.
  let recovering: Atom | null = null;
  if (recover !== null) {
    // A name that has a colon in it is a name alone when it is a user's name as it is.
    const whole = gate.kernel.reading(() => userNamed(gate.kernel, recover)) !== null;
    const colon = whole ? -1 : recover.lastIndexOf(":");
    const name = colon < 0 ? recover : recover.slice(0, colon);
    const said = colon < 0 ? null : recover.slice(colon + 1);
    const user = gate.kernel.reading(() => userNamed(gate.kernel, name));
    const administrator = user !== null && gate.kernel.reading(() => administrators(gate.kernel)).includes(user.id);
    const stamp = administrator ? gate.kernel.reading(() => recoveryStamp(gate.kernel, user!.id)) : null;
    if (said === null) {
      if (stamp === null) throw new AtomError("settings.invalid", "ATOM_RECOVER names no administrator");
      throw new AtomError("settings.invalid", `ATOM_RECOVER is said with how ${name} signs in now: start once with ATOM_RECOVER=${name}:${stamp}`);
    }
    // One left behind, or said for a state that is no longer, gives nothing, and stops nothing.
    if (stamp === null || !same(said, stamp)) log.info("ATOM_RECOVER is said for what the store no longer has: nothing is given");
    else recovering = user;
  }
  const file = store === ":memory:" ? null : `${store}.setup`;
  if (recovering === null && !gate.kernel.reading(() => nobodyCanSignIn(gate.kernel))) {
    // A code of a start before, not taken, is no code now: its file goes.
    if (file !== null) rmSync(file, { force: true });
    return;
  }
  const code = newCode();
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
  gate.setup = { code, until: Date.now() + SETUP_HOURS * 3600_000, file, ...(recovering === null ? {} : { for: recovering.id }) };
  const why = recovering === null ? "no administrator can sign in" : `${recovering.name} is let back in from this machine`;
  if (file !== null) log.info(`${why}: the setup code is in ${file}, good for an hour`);
  if (file === null || terminal) log.info(`the setup code: ${code}`);
}

/**
 * A43: a request from elsewhere than this machine, when Atom's origin is plain http: said
 * with plain_http, or through a front server that speaks http to its clients.
 */
/**
 * A21: the answer to a password that held for a user with a second step: `sign_in.step_required`
 * with a handle, and a cookie that binds the handle to this browser for five minutes.
 */
function stepRequired(gate: Gate, user: Id, hash: string, again: string | null, byName: string): Response {
  const now = Date.now();
  for (const [handle, waiting] of gate.steps) if (now > waiting.until) gate.steps.delete(handle);
  const theirs = [...gate.steps].filter(([, waiting]) => waiting.user === user);
  for (const [handle] of theirs.slice(0, Math.max(0, theirs.length - (WAITING_OF_ONE_AT_MOST - 1)))) gate.steps.delete(handle);
  while (gate.steps.size >= WAITING_AT_MOST) gate.steps.delete(gate.steps.keys().next().value!);
  const handle = newToken();
  const browser = newToken();
  gate.steps.set(digestOf(handle), { user, browser: digestOf(browser), until: now + STEP_MINUTES * 60_000, hash, again, byName });
  const cookie = new Bun.Cookie(stepCookieOf(gate), browser, { path: "/", httpOnly: true, secure: true, sameSite: "strict", maxAge: STEP_MINUTES * 60 }).serialize();
  return failure("sign_in.step_required", { "Set-Cookie": cookie }, { handle });
}

/** A44, A20, A43: passkeys are on, offered where the origin is a name, and not over plain http from elsewhere. */
export function passkeysOn(gate: Gate, req: Request): void {
  const ways = gate.kernel.reading(() => gate.kernel.byUrn("settings/sign-in")?.doc.ways) as { passkey?: unknown } | undefined;
  if (ways?.passkey !== true || !passkeysOffered(gate.origin) || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
}

/** A18: a challenge of 32 bytes from the system's generator, kept by its digest until it is answered or five minutes pass. */
export function newChallenge(gate: Gate, entry: Challenge): string {
  const now = Date.now();
  for (const [digest, waiting] of gate.challenges) if (now > waiting.until) gate.challenges.delete(digest);
  const same_ = [...gate.challenges].filter(([, waiting]) => (entry.address !== undefined && waiting.address === entry.address) || (entry.user !== undefined && waiting.user === entry.user));
  for (const [digest] of same_.slice(0, Math.max(0, same_.length - (CHALLENGES_OF_ONE_AT_MOST - 1)))) gate.challenges.delete(digest);
  while (gate.challenges.size >= CHALLENGES_AT_MOST) gate.challenges.delete(gate.challenges.keys().next().value!);
  const challenge = newToken();
  gate.challenges.set(digestOf(challenge), { ...entry, until: now + CHALLENGE_MINUTES * 60_000 });
  return challenge;
}

/**
 * A18: the challenge a browser's answer says it answers, taken once; one not given, or late, is
 * refused. What it was given for is asked by who takes it: a challenge to sign in is bound to a
 * browser, one to add a passkey to a user and a session, and neither binding holds for the other.
 */
export function takeChallenge(gate: Gate, clientDataJSON: Uint8Array): Challenge {
  let challenge: unknown;
  try {
    challenge = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientDataJSON)).challenge;
  } catch {
    throw new AtomError("sign_in.refused");
  }
  if (typeof challenge !== "string") throw new AtomError("sign_in.refused");
  const digest = digestOf(challenge);
  const entry = gate.challenges.get(digest);
  gate.challenges.delete(digest);
  if (entry === undefined || Date.now() > entry.until) throw new AtomError("sign_in.refused");
  return entry;
}

/** What a browser sends of a passkey, as base64url: at most 16 KiB of it. */
export function bytesOf(value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]*$/.test(value) || value.length > 22_000) throw new AtomError("input.invalid", "a passkey's answer, as base64url");
  return new Uint8Array(Buffer.from(value, "base64url"));
}

/** A18: the cookie that binds a challenge to its browser, named as the session's is (A10). */
function passkeyCookieOf(gate: Gate): string {
  return gate.cookie.replace("session", "passkey");
}

/** A21: the cookie that binds a handle to its browser, named as the session's is (A10). */
function stepCookieOf(gate: Gate): string {
  return gate.cookie.replace("session", "step");
}

function overPlainHttp(gate: Gate, req: Request): boolean {
  return !gate.origin.startsWith("https:") && !isLoopback(addressOf(req));
}

function cookieOf(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  return header === null ? null : new Bun.CookieMap(header).get(name);
}

export type { Atom };
export { folderOf };

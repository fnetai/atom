// The gate of signing in: what the server keeps in the process for it (the counts of tries,
// the setup code, the sign-ins waiting for a step, the challenges of passkeys), the names of its
// cookies, and the checks of where a request comes from (W11, W12, A43).

import { AtomError, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { guardOf, same } from "../secrets";
import { addressOf } from "../serve";
import { isLoopback } from "../settings";
import { nothingToCheck } from "../store/passwords";
import { AtOnce, Counted } from "../throttle";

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
  /** A23: the sign-ins gone to a provider and not yet back, by the digest of their state. */
  flows: Map<string, Flow>;
  /** A27: the proofs given by a passkey or a provider and not yet used, by the digest of their ticket. */
  proofs: Map<string, Proof>;
}

/** A27: a proof given by a passkey or a provider: good once, for five minutes, for the user and the session that gave it. */
export interface Proof {
  user: Id;
  session: string;
  until: number;
}

/**
 * A23: a sign-in gone to a provider: its PKCE verifier and nonce, bound to the browser that
 * left (by the digest of its cookie), for ten minutes; to link a provider (A24), also to the
 * user and the session that asked.
 */
export interface Flow {
  provider: Id;
  verifier: string;
  nonce: string;
  browser: string;
  until: number;
  address: string;
  link?: { user: Id; session: string };
  /** A27: to prove who asks again, for the user and the session that asked. */
  proof?: { user: Id; session: string };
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
  purpose: "sign-in" | "add" | "proof";
  until: number;
  browser?: string;
  address?: string;
  user?: Id;
  session?: string;
}

/** A10, DI2: `__Host-avioos-session` over TLS; on this machine over http, one name for each port. */
export function cookieNameOf(origin: string): string {
  const url = new URL(origin);
  return url.protocol === "https:" ? "__Host-avioos-session" : `avioos-session-${url.port || "80"}`;
}

export function gateOf(kernel: Kernel, key: Buffer, origin: string, plainHttp = false): Gate {
  void nothingToCheck();
  return { kernel, plainHttp, key, origin, cookie: cookieNameOf(origin), names: new Counted(), addresses: new Counted(), atOnce: new AtOnce(), setup: null, steps: new Map(), challenges: new Map(), flows: new Map(), proofs: new Map() };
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

/**
 * A43: a request from elsewhere than this machine, when Atom's origin is plain http: said
 * with plain_http, or through a front server that speaks http to its clients.
 */
export function overPlainHttp(gate: Gate, req: Request): boolean {
  return !gate.origin.startsWith("https:") && !isLoopback(addressOf(req));
}

export function cookieOf(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  return header === null ? null : new Bun.CookieMap(header).get(name);
}

/** A21: the cookie that binds a handle to its browser, named as the session's is (A10). */
export function stepCookieOf(gate: Gate): string {
  return gate.cookie.replace("session", "step");
}

/** A18: the cookie that binds a challenge to its browser, named as the session's is (A10). */
export function passkeyCookieOf(gate: Gate): string {
  return gate.cookie.replace("session", "passkey");
}

/** A23: the cookie that binds a sign-in gone to a provider to the browser that left, named as the session's is (A10). */
export function providerCookieOf(gate: Pick<Gate, "cookie">): string {
  return gate.cookie.replace("session", "provider");
}

export function markCookieOf(gate: Pick<Gate, "cookie">): string {
  return gate.cookie.replace("session", "known");
}

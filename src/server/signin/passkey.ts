// Signing in with a passkey (A18 to A20): a challenge, then the device's answer.

import { AtomError } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { passkeysOffered, relyingPartyOf, usedPasskey } from "../passkeys";
import { digestOf, newToken, same } from "../secrets";
import { addressOf, answer, cleared, type Handler } from "../serve";
import { passkeyOf, passkeyUsed } from "../store/passkeys";
import { addressKey, triesOf } from "../throttle";
import { type Challenge, cookieOf, fromAtom, type Gate, overPlainHttp, passkeyCookieOf } from "./gate";
import { signedIn } from "./session";
import { sessionLabelFromUserAgent } from "./session-label";

/** A18: a challenge is good for five minutes. */
export const CHALLENGE_MINUTES = 5;
/** At most this many wait at once, and this many of one address or user, so that a flood pushes out no one's but its own. */
const CHALLENGES_AT_MOST = 10_000;
const CHALLENGES_OF_ONE_AT_MOST = 10;

/** A44, A20, A43: passkeys are on, offered where the origin is a name, and not over plain http from elsewhere. */
export async function passkeysOn(gate: Gate, req: Request, kernel: KernelReader = gate.kernel): Promise<void> {
  const ways = (await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc.ways)) as { passkey?: unknown } | undefined;
  if (ways?.passkey !== true || !passkeysOffered(gate.origin) || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
}

/** A18: a challenge of 32 bytes from the system's generator, kept by its digest until it is answered or five minutes pass. */
export async function newChallenge(gate: Gate, entry: Challenge): Promise<string> {
  const now = Date.now();
  const until = now + CHALLENGE_MINUTES * 60_000;
  const challenge = newToken();
  const stored: Challenge = { ...entry, until };
  if (gate.ephemeral !== null) {
    await gate.ephemeral.put("passkey_challenge", digestOf(challenge), stored, until, CHALLENGES_AT_MOST, now);
    return challenge;
  }
  for (const [digest, waiting] of gate.challenges) if (now > waiting.until) gate.challenges.delete(digest);
  const same_ = [...gate.challenges].filter(([, waiting]) => (entry.address !== undefined && waiting.address === entry.address) || (entry.user !== undefined && waiting.user === entry.user));
  for (const [digest] of same_.slice(0, Math.max(0, same_.length - (CHALLENGES_OF_ONE_AT_MOST - 1)))) gate.challenges.delete(digest);
  while (gate.challenges.size >= CHALLENGES_AT_MOST) gate.challenges.delete(gate.challenges.keys().next().value!);
  gate.challenges.set(digestOf(challenge), stored);
  return challenge;
}

/**
 * A18: the challenge a browser's answer says it answers, taken once; one not given, or late, is
 * refused. What it was given for is asked by who takes it: a challenge to sign in is bound to a
 * browser, one to add a passkey to a user and a session, and neither binding holds for the other.
 */
export async function takeChallenge(gate: Gate, clientDataJSON: Uint8Array): Promise<Challenge> {
  let challenge: unknown;
  try {
    challenge = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientDataJSON)).challenge;
  } catch {
    throw new AtomError("sign_in.refused");
  }
  if (typeof challenge !== "string") throw new AtomError("sign_in.refused");
  const digest = digestOf(challenge);
  if (gate.ephemeral !== null) {
    const opened = await gate.ephemeral.consume<Challenge>("passkey_challenge", digest);
    if (opened === null) throw new AtomError("sign_in.refused");
    return opened.data;
  }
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

/** A18: a challenge that names no passkey, bound to this browser. */
export const challengeForPasskey = (gate: Gate): Handler => async req => {
  fromAtom(gate, req);
  await passkeysOn(gate, req);
  const browser = newToken();
  const challenge = await newChallenge(gate, { purpose: "sign-in", until: 0, browser: digestOf(browser), address: addressKey(addressOf(req)) });
  const cookie = new Bun.Cookie(passkeyCookieOf(gate), browser, { path: "/", httpOnly: true, secure: true, sameSite: "strict", maxAge: CHALLENGE_MINUTES * 60 }).serialize();
  // A18: only passkeys the device finds by itself: none is named, so nothing says who has one.
  return answer({ challenge, rpId: relyingPartyOf(gate.origin), userVerification: "required", timeout: CHALLENGE_MINUTES * 60_000, allowCredentials: [] }, 200, { "Set-Cookie": cookie });
};

/** A18, A19, A21: the device's answer to the challenge: a session, both steps at once. */
export const signInWithPasskey = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  fromAtom(gate, req);
  await passkeysOn(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  // A15: counted by the address; A16: never by a name, which a passkey does not give.
  const settings = await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc);
  const byAddress = `address ${addressKey(addressOf(req))}`;
  gate.addresses.begin(byAddress, triesOf(settings));
  const response = (body.response ?? {}) as Record<string, unknown>;
  const clientDataJSON = bytesOf(response.clientDataJSON);
  const entry = await takeChallenge(gate, clientDataJSON);
  const browser = cookieOf(req, passkeyCookieOf(gate));
  if (entry.purpose !== "sign-in" || entry.browser === undefined || browser === null || !same(digestOf(browser), entry.browser)) throw new AtomError("sign_in.refused");
  const found = await kernel.reading(tx => passkeyOf(tx, bytesOf(body.rawId ?? body.id)));
  if (found === null) throw new AtomError("sign_in.refused");
  // A18: a passkey the device finds by itself says whose it is; it has to be the user Atom keeps it for.
  const expectedHandle = typeof found.passkey.doc.handle === "string"
    ? found.passkey.doc.handle
    : Buffer.from(found.user.id).toString("base64url");
  if (Buffer.from(bytesOf(response.userHandle ?? "")).toString("base64url") !== expectedHandle) throw new AtomError("sign_in.refused");
  const counter = await usedPasskey({ clientDataJSON, authenticatorData: bytesOf(response.authenticatorData), signature: bytesOf(response.signature) }, gate.origin, found.key);
  let wayAt: string | undefined;
  const answered = await signedIn(gate, found.user.id, "passkey", 200, async tx => {
    // A4: the user, and the passkey, read again where the session is made.
    const now = await tx.get(found.user.id);
    const passkey = await tx.get(found.passkey.id);
    if (now === null || now.doc.off === true || passkey === null || passkey.parent_id !== found.passkey.parent_id) throw new AtomError("sign_in.refused");
    wayAt = typeof passkey.doc.at === "string" ? passkey.doc.at : undefined;
    await passkeyUsed(tx, passkey, counter);
  }, () => gate.addresses.succeeded(byAddress), undefined, undefined, () => ({ way_id: found.passkey.id, way_at: wayAt }), sessionLabelFromUserAgent(req.headers.get("user-agent")));
  answered.headers.append("Set-Cookie", cleared(passkeyCookieOf(gate)));
  return answered;
};


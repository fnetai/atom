// Passkeys (who-is-asking.md, A18 to A20): what a browser answers when a passkey is made or
// used, checked as WebAuthn (Level 2) says, with the origin and the relying party from the
// settings (A42), never from the request.

import { createHash } from "node:crypto";
import { AtomError } from "../../contract/model";
import { type Cbor, decode, decodeAll } from "./cbor";
import { same } from "./secrets";

/** The algorithms Atom takes, by their COSE numbers: ES256, EdDSA (Ed25519), RS256. */
export const ALGORITHMS = [-7, -8, -257] as const;
export type Algorithm = (typeof ALGORITHMS)[number];

/** What is kept of a passkey to check its signatures: its key as a JWK, and its algorithm. */
export interface PasskeyKey {
  jwk: Record<string, string>;
  alg: Algorithm;
}

/** A20: passkeys are offered only where Atom's origin is a name: `https://<name>`, or `http://localhost`. */
export function passkeysOffered(origin: string): boolean {
  const url = new URL(origin);
  if (/^\d+(\.\d+){3}$/.test(url.hostname) || url.hostname.startsWith("[")) return false;
  return url.protocol === "https:" || url.hostname === "localhost";
}

/** A42: the relying party is the name of Atom's origin. */
export function relyingPartyOf(origin: string): string {
  return new URL(origin).hostname;
}

/**
 * What the browser says it signed: the type and the origin it was asked from. The challenge in
 * it is the one Atom took (takeChallenge finds it by what this says), so it is not asked again.
 */
function clientData(json: Uint8Array, type: "webauthn.create" | "webauthn.get", origin: string): void {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  } catch {
    throw refused();
  }
  if (data.type !== type || typeof data.challenge !== "string") throw refused();
  // A19: the origin from the settings, never one the request says.
  if (data.origin !== origin || data.crossOrigin === true) throw refused();
}

interface AuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  counter: number;
  credential?: { id: Uint8Array; key: Map<Cbor, Cbor> };
}

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const ATTESTED = 0x40;

function authenticatorData(bytes: Uint8Array, rpId: string): AuthenticatorData {
  if (bytes.length < 37) throw refused();
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32]!;
  const counter = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0);
  if (!same(Buffer.from(rpIdHash).toString("hex"), createHash("sha256").update(rpId).digest("hex"))) throw refused();
  // A19: the user was there, and the device verified who it is.
  if ((flags & USER_PRESENT) === 0 || (flags & USER_VERIFIED) === 0) throw refused();
  const found: AuthenticatorData = { rpIdHash, flags, counter };
  if ((flags & ATTESTED) !== 0) {
    if (bytes.length < 37 + 18) throw refused();
    const length = (bytes[53]! << 8) | bytes[54]!;
    const id = bytes.subarray(55, 55 + length);
    if (id.length !== length || length === 0 || length > 1023) throw refused();
    const key = decode(bytes, 55 + length).value;
    if (!(key instanceof Map)) throw refused();
    found.credential = { id: new Uint8Array(id), key };
  }
  return found;
}

/** A passkey's public key, from COSE as the authenticator writes it, to what WebCrypto takes. */
function keyOf(cose: Map<Cbor, Cbor>): PasskeyKey {
  const alg = cose.get(3);
  const bytes = (label: number) => {
    const value = cose.get(label);
    if (!(value instanceof Uint8Array)) throw refused();
    return Buffer.from(value).toString("base64url");
  };
  if (alg === -7 && cose.get(1) === 2 && cose.get(-1) === 1) return { alg, jwk: { kty: "EC", crv: "P-256", x: bytes(-2), y: bytes(-3) } };
  if (alg === -8 && cose.get(1) === 1 && cose.get(-1) === 6) return { alg, jwk: { kty: "OKP", crv: "Ed25519", x: bytes(-2) } };
  if (alg === -257 && cose.get(1) === 3) {
    // RS256 with a modulus of 2048 bits or more and the exponent 65537: nothing weaker is kept.
    const n = cose.get(-1);
    let first = 0;
    while (n instanceof Uint8Array && first < n.length && n[first] === 0) first++;
    if (!(n instanceof Uint8Array) || (n.length - first) * 8 < 2048 || n.length - first > 1024 || bytes(-2) !== "AQAB") {
      throw new AtomError("input.invalid", "an RS256 passkey takes a modulus of 2048 to 8192 bits and the exponent 65537");
    }
    return { alg, jwk: { kty: "RSA", n: bytes(-1), e: bytes(-2) } };
  }
  throw new AtomError("input.invalid", "a passkey of an algorithm Atom does not take: ES256, EdDSA or RS256");
}

/**
 * A18, A19: what a browser answers when a passkey is made: for the challenge Atom gave, from
 * Atom's origin, for its relying party, with the user verified. Its attestation is not asked
 * for and not trusted: the key is the user's because the user, signed in, made it.
 */
export async function madePasskey(answer: { clientDataJSON: Uint8Array; attestationObject: Uint8Array }, origin: string): Promise<{ id: Uint8Array; key: PasskeyKey; counter: number }> {
  clientData(answer.clientDataJSON, "webauthn.create", origin);
  const attestation = decodeAll(answer.attestationObject);
  const authData = attestation instanceof Map ? attestation.get("authData") : null;
  if (!(authData instanceof Uint8Array)) throw refused();
  const found = authenticatorData(authData, relyingPartyOf(origin));
  if (found.credential === undefined) throw refused();
  const key = keyOf(found.credential.key);
  // The key has to be one WebCrypto takes, before it is kept.
  await importOf(key).catch(() => {
    throw new AtomError("input.invalid", "a passkey whose key cannot be read");
  });
  return { id: found.credential.id, key, counter: found.counter };
}

/**
 * A19: what a browser answers when a passkey is used: for the challenge, from Atom's origin,
 * for its relying party, with the user verified, signed by the key Atom kept. Its counter.
 */
export async function usedPasskey(answer: { clientDataJSON: Uint8Array; authenticatorData: Uint8Array; signature: Uint8Array }, origin: string, key: PasskeyKey): Promise<number> {
  clientData(answer.clientDataJSON, "webauthn.get", origin);
  const found = authenticatorData(answer.authenticatorData, relyingPartyOf(origin));
  const signed = Buffer.concat([answer.authenticatorData, createHash("sha256").update(answer.clientDataJSON).digest()]);
  const signature = Buffer.from(key.alg === -7 ? rawOf(answer.signature) : answer.signature);
  // A key that cannot be read, as of a store that was damaged, is a signature that does not hold.
  const held = await importOf(key)
    .then(imported => crypto.subtle.verify(verifying(key.alg), imported, signature, signed))
    .catch(() => false);
  if (!held) throw refused();
  return found.counter;
}

function importOf(key: PasskeyKey): Promise<CryptoKey> {
  const algorithm =
    key.alg === -7 ? { name: "ECDSA", namedCurve: "P-256" } : key.alg === -8 ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  return crypto.subtle.importKey("jwk", key.jwk, algorithm, false, ["verify"]);
}

function verifying(alg: Algorithm): Parameters<typeof crypto.subtle.verify>[0] {
  return alg === -7 ? { name: "ECDSA", hash: "SHA-256" } : alg === -8 ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5" };
}

/** An ES256 signature as WebAuthn sends it (DER) to what WebCrypto checks (r and s, 32 bytes each). */
export function rawOf(der: Uint8Array): Uint8Array {
  const fail = () => refused();
  let at = 0;
  if (der[at++] !== 0x30) throw fail();
  const total = der[at++]!;
  if (total + 2 !== der.length) throw fail();
  const part = () => {
    if (der[at++] !== 0x02) throw fail();
    const length = der[at++]!;
    let value = der.subarray(at, at + length);
    at += length;
    if (value.length !== length || length === 0 || length > 33) throw fail();
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw fail();
    const out = new Uint8Array(32);
    out.set(value, 32 - value.length);
    return out;
  };
  const r = part();
  const s = part();
  if (at !== der.length) throw fail();
  return Buffer.concat([r, s]);
}

function refused(): AtomError {
  return new AtomError("sign_in.refused");
}

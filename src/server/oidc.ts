// OpenID Connect as Atom speaks it to a provider (who-is-asking.md, A23, A26): the provider's
// discovery and keys, the authorization code with PKCE, and the provider's ID token, checked
// against the keys the provider publishes, for its one exact issuer, for this client, now.

import { createHash, randomBytes } from "node:crypto";
import { AtomError } from "../../contract/model";
import { same } from "./secrets";

/** What a provider says of itself at `/.well-known/openid-configuration`, as far as Atom uses it. */
export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** What Atom takes of a provider's ID token. */
export interface Claims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  [claim: string]: unknown;
}

/** A23: the algorithms of a token Atom takes; `none` and HMAC never. */
const ALGORITHMS = ["RS256", "ES256", "EdDSA"] as const;
type Algorithm = (typeof ALGORITHMS)[number];

/** A23: a token's times are taken within a minute of Atom's clock. */
const LEEWAY_SECONDS = 60;
/** What Atom reads of a provider's answer, and how long it waits for one. */
const ANSWER_AT_MOST = 1024 * 1024;
let WAIT_MS = 10_000;
/** A provider's keys are asked again after this long, or when a token names one Atom does not have. */
const KEYS_KEPT_MS = 5 * 60_000;

/**
 * A26: an issuer is one exact value: an `https` address with nothing after its path, never a
 * pattern that stands for many tenants; plain `http` only on this machine, for a provider
 * that runs beside Atom.
 */
export function issuerAllowed(issuer: string): boolean {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "" || /[{}]/.test(issuer)) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/** An address a provider gives for what it does: as safe as its issuer is. */
function endpointAllowed(address: unknown, issuer: string): address is string {
  if (typeof address !== "string" || !issuerAllowed(address.replace(/\?.*$/, ""))) return false;
  return new URL(address).protocol === new URL(issuer).protocol;
}

/** A provider's answer, read as it comes and given up past a megabyte, so that no more than that is ever held; one that stops coming is read as nothing. */
async function bounded(answer: Response): Promise<string> {
  const declared = Number(answer.headers.get("content-length") ?? "0");
  if (declared > ANSWER_AT_MOST) {
    await answer.body?.cancel().catch(() => {});
    throw new AtomError("provider.unreachable", "an answer too long");
  }
  const reader = answer.body?.getReader();
  if (reader === undefined) return "";
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > ANSWER_AT_MOST) {
        await reader.cancel().catch(() => {});
        throw new AtomError("provider.unreachable", "an answer too long");
      }
      parts.push(value);
    }
  } catch (error) {
    if (error instanceof AtomError) throw error;
    return "";
  }
  return Buffer.concat(parts).toString("utf8");
}

/** What a provider answers, as JSON; when `refuses` is said, an answer of 400 to 499 is the provider refusing what was sent (RFC 6749, 5.2), not a provider out of reach. */
async function fetched(address: string, init?: RequestInit, refuses = false): Promise<unknown> {
  let answer: Response;
  try {
    answer = await fetch(address, { ...init, redirect: "error", signal: AbortSignal.timeout(WAIT_MS) });
  } catch {
    throw new AtomError("provider.unreachable", address);
  }
  const text = await bounded(answer);
  if (refuses && answer.status >= 400 && answer.status < 500) throw new AtomError("sign_in.refused");
  if (!answer.ok) throw new AtomError("provider.unreachable", `${address}: ${answer.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new AtomError("provider.unreachable", `${address}: not JSON`);
  }
}

/** A provider that could not be asked is not asked again for this long: its failure is the answer. */
const FAILURE_KEPT_MS = 10_000;

const discovered = new Map<string, { discovery: Discovery | AtomError; until: number }>();
const asking = new Map<string, Promise<Discovery>>();

/**
 * A23, A26: what the provider says of itself, for the issuer it is, exactly; asked again after
 * five minutes, or ten seconds after it failed; asked once at a time, however many wait for it.
 */
export async function discover(issuer: string): Promise<Discovery> {
  const kept = discovered.get(issuer);
  if (kept !== undefined && Date.now() < kept.until) {
    if (kept.discovery instanceof AtomError) throw kept.discovery;
    return kept.discovery;
  }
  const pending = asking.get(issuer);
  if (pending !== undefined) return pending;
  const asked = askDiscovery(issuer).then(
    discovery => keep(issuer, discovery, KEYS_KEPT_MS),
    (error: unknown) => {
      if (error instanceof AtomError) keep(issuer, error, FAILURE_KEPT_MS);
      throw error;
    },
  );
  asking.set(issuer, asked);
  try {
    return await asked;
  } finally {
    asking.delete(issuer);
  }
}

function keep<T extends Discovery | AtomError>(issuer: string, discovery: T, ms: number): T {
  if (discovered.size >= 1000) discovered.clear();
  discovered.set(issuer, { discovery, until: Date.now() + ms });
  return discovery;
}

async function askDiscovery(issuer: string): Promise<Discovery> {
  const answer = await fetched(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (typeof answer !== "object" || answer === null) throw new AtomError("provider.unreachable", "its discovery is not an object");
  const found = answer as Partial<Discovery>;
  if (found.issuer !== issuer) throw new AtomError("provider.unreachable", "it says it is another issuer");
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (!endpointAllowed(found[key], issuer)) throw new AtomError("provider.unreachable", `its ${key} is not one Atom takes`);
  }
  return { issuer, authorization_endpoint: found.authorization_endpoint!, token_endpoint: found.token_endpoint!, jwks_uri: found.jwks_uri! };
}

/** A23: PKCE: a verifier from the system's generator, and its challenge (S256). */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** A23: the authorization code, with the verifier of its challenge, for the provider's ID token. */
export async function exchange(
  discovery: Discovery,
  ask: { code: string; redirectUri: string; clientId: string; clientSecret: string | null; verifier: string },
): Promise<string> {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: ask.code, redirect_uri: ask.redirectUri, client_id: ask.clientId, code_verifier: ask.verifier });
  if (ask.clientSecret !== null) form.set("client_secret", ask.clientSecret);
  const answer = ((await fetched(discovery.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form }, true)) ?? {}) as { id_token?: unknown };
  if (typeof answer.id_token !== "string") throw new AtomError("sign_in.refused");
  return answer.id_token;
}

const keys = new Map<string, { keys: Jwk[]; until: number }>();

interface Jwk {
  kty?: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  [field: string]: unknown;
}

async function keysOf(uri: string, again: boolean): Promise<Jwk[]> {
  const kept = keys.get(uri);
  if (kept !== undefined && !again && Date.now() < kept.until) return kept.keys;
  const found = ((await fetched(uri)) ?? {}) as { keys?: unknown };
  if (keys.size >= 1000) keys.clear();
  const list = Array.isArray(found.keys) ? (found.keys.filter(key => typeof key === "object" && key !== null) as Jwk[]) : [];
  keys.set(uri, { keys: list, until: Date.now() + KEYS_KEPT_MS });
  return list;
}

/** A key that fits the algorithm the token says: its type, its curve, and its own algorithm when it says one. */
function fits(key: Jwk, alg: Algorithm): boolean {
  if (key.use !== undefined && key.use !== "sig") return false;
  if (key.alg !== undefined && key.alg !== alg) return false;
  if (alg === "RS256") return key.kty === "RSA";
  if (alg === "ES256") return key.kty === "EC" && key.crv === "P-256";
  return alg === "EdDSA" && key.kty === "OKP" && key.crv === "Ed25519";
}

function importOf(key: Jwk, alg: Algorithm): Promise<CryptoKey> {
  const algorithm = alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } : alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
  // Only what a public key is: nothing of a private one is passed on, if a provider published it.
  const jwk: Record<string, string> = {};
  for (const field of ["kty", "crv", "n", "e", "x", "y"]) if (typeof key[field] === "string") jwk[field] = key[field] as string;
  return crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
}

function part(text: string | undefined): unknown {
  if (text === undefined || !/^[A-Za-z0-9_-]*$/.test(text)) throw new AtomError("sign_in.refused");
  try {
    const parsed: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch {
    // Refused below.
  }
  throw new AtomError("sign_in.refused");
}

/**
 * A23: the provider's ID token, signed by one of the keys the provider publishes, with that
 * key's algorithm (RS256, ES256 or EdDSA; never `none` nor HMAC), for its one exact issuer,
 * for this client, at this moment within a minute, for the nonce of this sign-in.
 */
export async function verifyIdToken(token: string, expect: { issuer: string; clientId: string; nonce: string; jwksUri: string }, now = Date.now()): Promise<Claims> {
  const pieces = token.split(".");
  if (pieces.length !== 3) throw new AtomError("sign_in.refused");
  const header = part(pieces[0]) as { alg?: unknown; kid?: unknown; crit?: unknown };
  const alg = header.alg as Algorithm;
  if (!(ALGORITHMS as readonly unknown[]).includes(alg) || header.crit !== undefined) throw new AtomError("sign_in.refused");
  const signature = new Uint8Array(Buffer.from(pieces[2]!, "base64url"));
  const signed = new TextEncoder().encode(`${pieces[0]}.${pieces[1]}`);
  const verifying = alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "Ed25519" };
  const holds = async (again: boolean) => {
    const candidates = (await keysOf(expect.jwksUri, again)).filter(key => fits(key, alg) && (header.kid === undefined || key.kid === header.kid));
    for (const key of candidates) {
      const imported = await importOf(key, alg).catch(() => null);
      if (imported !== null && (await crypto.subtle.verify(verifying, imported, signature, signed).catch(() => false))) return true;
    }
    return false;
  };
  // A key the provider has turned since Atom asked: its keys are asked again, once.
  if (!(await holds(false)) && !(await holds(true))) throw new AtomError("sign_in.refused");
  const claims = part(pieces[1]) as Claims & { iss?: unknown; aud?: unknown; azp?: unknown; exp?: unknown; iat?: unknown; nbf?: unknown; nonce?: unknown };
  const seconds = now / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== expect.issuer) throw new AtomError("sign_in.refused");
  if (!audiences.includes(expect.clientId) || (audiences.length > 1 && claims.azp !== expect.clientId)) throw new AtomError("sign_in.refused");
  if (typeof claims.exp !== "number" || !(claims.exp > seconds - LEEWAY_SECONDS)) throw new AtomError("sign_in.refused");
  if (typeof claims.iat !== "number" || claims.iat > seconds + LEEWAY_SECONDS) throw new AtomError("sign_in.refused");
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > seconds + LEEWAY_SECONDS)) throw new AtomError("sign_in.refused");
  if (typeof claims.nonce !== "string" || !same(claims.nonce, expect.nonce)) throw new AtomError("sign_in.refused");
  if (typeof claims.sub !== "string" || claims.sub === "" || claims.sub.length > 255) throw new AtomError("sign_in.refused");
  return claims;
}

/** For the tests: how long Atom waits for a provider. */
export function waitAtMost(ms: number): void {
  WAIT_MS = ms;
}

/** For the tests: what Atom keeps of providers, their discovery and their keys, is forgotten. */
export function forgetKeys(): void {
  discovered.clear();
  keys.clear();
}

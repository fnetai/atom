// What the server makes of the key of the installation and of the system's generator:
// tokens that are shown once and kept as digests (A6, A31), what a password is hashed from
// (A11), the token of a session against forged requests (W11). Nothing here is logged.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 bytes from the system's generator, as text a cookie or a header carries as it is. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** A31: what begins a token for programs, so that it is told from other text and found when it leaks. */
export const TOKEN_PREFIX = "atom_";

/**
 * A31: a token for programs: `atom_`, then 32 bytes from the system's generator and the first
 * four bytes of their SHA-256, as base64url (48 characters).
 */
export function newProgramToken(): string {
  const bytes = randomBytes(32);
  return TOKEN_PREFIX + Buffer.concat([bytes, checkOf(bytes)]).toString("base64url");
}

/** A31: whether text is a token for programs by its shape and its check, before anything is looked up. */
export function programTokenShape(text: string): boolean {
  if (!/^atom_[A-Za-z0-9_-]{48}$/.test(text)) return false;
  const raw = Buffer.from(text.slice(TOKEN_PREFIX.length), "base64url");
  return raw.length === 36 && same(raw.subarray(32).toString("hex"), checkOf(raw.subarray(0, 32)).toString("hex"));
}

function checkOf(bytes: Uint8Array): Buffer {
  return createHash("sha256").update(bytes).digest().subarray(0, 4);
}

/** 128 bits from the system's generator, as hex digits to type (A38). */
export function newCode(): string {
  return randomBytes(16).toString("hex");
}

/** A6, A31: what is kept of a token, and found by. */
export function digestOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * A11: a password is hashed from its HMAC with the key, so that whoever holds the store
 * without the key cannot guess passwords from it. Each purpose has its own label.
 */
export function keyed(key: Uint8Array, purpose: "password" | "request", text: string): string {
  return createHmac("sha256", key).update(`atom ${purpose}\n`).update(text).digest("base64url");
}

/** W11: the token a session carries against forged requests, made of the key and the session. */
export function guardOf(key: Uint8Array, sessionDigest: string): string {
  return keyed(key, "request", sessionDigest);
}

/** Text compared in a time that does not tell where they differ. */
export function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

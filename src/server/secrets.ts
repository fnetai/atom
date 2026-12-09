// What the server makes of the key of the installation and of the system's generator:
// tokens that are shown once and kept as digests (A6, A31), what a password is hashed from
// (A11), the token of a session against forged requests (W11). Nothing here is logged.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 bytes from the system's generator, as text a cookie or a header carries as it is. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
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

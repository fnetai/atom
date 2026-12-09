// The second step (who-is-asking.md, A21, A22): a code from an authenticator app (TOTP, RFC
// 6238: HMAC-SHA-1, thirty seconds, six digits) and recovery codes, each good once.

import { createHmac, randomBytes } from "node:crypto";
import { digestOf, same } from "./secrets";

const PERIOD = 30;
const DIGITS = 6;
/** A step on either side of now, for a clock that is a little off. */
const DRIFT = 1;
/** A22: ten recovery codes, of 80 bits each. */
export const RECOVERY_CODES = 10;
const RECOVERY_BYTES = 10;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A new secret for an authenticator app: 20 bytes from the system's generator, as RFC 4226 asks. */
export function newTotpSecret(): Buffer {
  return randomBytes(20);
}

/** The secret as an authenticator app is given it. */
export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** The code of a step (RFC 4226). */
export function codeAt(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const at = mac[mac.length - 1]! & 15;
  const number = (mac.readUInt32BE(at) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, "0");
}

/** The step a moment is in. */
export function stepOf(time: number): number {
  return Math.floor(time / 1000 / PERIOD);
}

/**
 * A22: the step whose code this is, near now and after the last one taken; else null. A code
 * once taken is not taken again, nor one of a step before it.
 */
export function totpStep(secret: Uint8Array, code: string, last: number, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const at = stepOf(now);
  let found: number | null = null;
  // Every step is looked at, so that how long it takes does not say which one held.
  for (let step = at - DRIFT; step <= at + DRIFT; step++) {
    if (same(codeAt(secret, step), code) && step > last && found === null) found = step;
  }
  return found;
}

/** A22: ten recovery codes, shown once, and the digests that are kept of them. */
export function newRecoveryCodes(): { codes: string[]; digests: string[] } {
  const codes = Array.from({ length: RECOVERY_CODES }, () => {
    const hex = randomBytes(RECOVERY_BYTES).toString("hex");
    return hex.match(/.{5}/g)!.join("-");
  });
  return { codes, digests: codes.map(recoveryDigest) };
}

/** What is kept of a recovery code, as typed with or without its dashes, in either case. */
export function recoveryDigest(code: string): string {
  return digestOf(`atom recovery\n${code.replace(/[\s-]/g, "").toLowerCase()}`);
}

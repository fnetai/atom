// LV4 (the-live-updates.md): opaque fixed-length cursors sealed with the installation's key
// (A36, A37, A45). Seals an 8-byte store change number and a per-cursor randomized catch-up
// limit (750 to 1,000), with the watcher's user id bound as associated data.

import { randomInt } from "node:crypto";
import type { Id } from "../../../contract/model";
import { seal, unseal } from "../secrets";

/** LV4: per-cursor catch-up range, eliminating an exact single-change boundary oracle. */
export const CATCHUP_MIN = 750;
export const CATCHUP_MAX = 1000;

/** 8-byte uint64 change number + 2-byte uint16 randomized catch-up cap = 10 bytes fixed. */
const PLAIN_BYTES = 10;

export interface UnsealedCursor {
  number: number;
  cap: number;
}

const boundFor = (user: Id): string => `atom:watch:v1\0${user}`;

/** Seals `number` for `user` into a fixed-length base64url string (51 chars). */
export function sealCursor(key: Uint8Array, user: Id, number: number, cap = randomInt(CATCHUP_MIN, CATCHUP_MAX + 1)): string {
  const plain = Buffer.allocUnsafe(PLAIN_BYTES);
  plain.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(number))), 0);
  plain.writeUInt16BE(Math.min(CATCHUP_MAX, Math.max(CATCHUP_MIN, cap)), 8);
  return seal(key, boundFor(user), plain);
}

/** Unseals a cursor for `user`, or returns null if malformed, tampered, wrong key, or wrong user. */
export function unsealCursor(key: Uint8Array, user: Id, text: string): UnsealedCursor | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 128) return null;
  const plain = unseal(key, boundFor(user), text);
  if (plain === null || plain.length !== PLAIN_BYTES) return null;
  const raw = plain.readBigUInt64BE(0);
  const cap = plain.readUInt16BE(8);
  if (raw > BigInt(Number.MAX_SAFE_INTEGER) || cap < CATCHUP_MIN || cap > CATCHUP_MAX) return null;
  return { number: Number(raw), cap };
}

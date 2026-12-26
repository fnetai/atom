// AC1, AC4: fixed-length, domain-separated sealed cursors for Activity pagination.
// Bound with AES-256-GCM AAD to the installation key (A36, A45), endpoint purpose, user, and filter.

import { NAME_LIMIT, type Id } from "../../../contract/model";
import { ID } from "../runs/places";
import { seal, unseal } from "../secrets";

/** AC1: 30-byte binary payload: updated (int64 BE, 8 bytes) + run ID (22 ASCII bytes). */
const RUN_CURSOR_BYTES = 30;

/** AC4: 256-byte binary payload: nameLen (1 byte, 1..255) + UTF-8 trigger name + zero pad. */
const TRIGGER_CURSOR_BYTES = 1 + NAME_LIMIT;

export type ActivityRunStateFilter = "all" | "active" | "problems";

export interface RunActivityCursor {
  updated: number;
  id: string;
}

const runCursorAad = (user: Id, state: ActivityRunStateFilter, source: string): string =>
  `atom:activity:runs:v1\0${user}\0${state}\0${source}`;

const triggerCursorAad = (user: Id): string => `atom:activity:triggers:v2\0${user}`;

/** AC1: seals `(updated, id)` into a fixed-length opaque base64url cursor bound to `(user, state, source)`. */
export function sealRunCursor(
  key: Uint8Array,
  user: Id,
  state: ActivityRunStateFilter,
  source: string,
  cur: RunActivityCursor,
): string {
  const plain = Buffer.alloc(RUN_CURSOR_BYTES);
  plain.writeBigInt64BE(BigInt(Math.trunc(cur.updated)), 0);
  plain.write(cur.id, 8, 22, "ascii");
  return seal(key, runCursorAad(user, state, source), plain);
}

/** AC1: exact base64url length for 12B iv + 30B plain + 16B GCM tag = 58B -> 78 base64url chars. */
const RUN_CURSOR_CHARS = /^[A-Za-z0-9_-]{78}$/;
/** AC4: exact base64url length for 12B iv + 256B plain + 16B GCM tag = 284B -> 379 base64url chars. */
const TRIGGER_CURSOR_CHARS = /^[A-Za-z0-9_-]{379}$/;

/** AC1: unseals a runs cursor for `(user, state, source)`, returning `null` if invalid, foreign, or mismatched. */
export function unsealRunCursor(
  key: Uint8Array,
  user: Id,
  state: ActivityRunStateFilter,
  source: string,
  text: string,
): RunActivityCursor | null {
  if (typeof text !== "string" || !RUN_CURSOR_CHARS.test(text)) return null;
  const plain = unseal(key, runCursorAad(user, state, source), text);
  if (plain === null || plain.length !== RUN_CURSOR_BYTES) return null;
  const updated = Number(plain.readBigInt64BE(0));
  const id = plain.subarray(8, 30).toString("ascii");
  if (!Number.isSafeInteger(updated) || !ID.test(id)) return null;
  return { updated, id };
}

/** AC4: seals a trigger name into a fixed-length opaque base64url cursor bound to `user` (distinct from H18 marks). */
export function sealTriggerCursor(key: Uint8Array, user: Id, name: string): string {
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length < 1 || nameBytes.length > NAME_LIMIT) {
    throw new RangeError("trigger cursor name out of bounds");
  }
  const plain = Buffer.alloc(TRIGGER_CURSOR_BYTES);
  plain[0] = nameBytes.length;
  nameBytes.copy(plain, 1);
  return seal(key, triggerCursorAad(user), plain);
}

/** AC4: unseals a triggers cursor for `user`, returning `null` if invalid, tampered, wrong-user, or wrong-purpose. */
export function unsealTriggerCursor(key: Uint8Array, user: Id, text: string): string | null {
  if (typeof text !== "string" || !TRIGGER_CURSOR_CHARS.test(text)) return null;
  const plain = unseal(key, triggerCursorAad(user), text);
  if (plain === null || plain.length !== TRIGGER_CURSOR_BYTES) return null;
  const len = plain[0]!;
  if (len < 1 || len > NAME_LIMIT) return null;
  for (let i = 1 + len; i < TRIGGER_CURSOR_BYTES; i++) {
    if (plain[i] !== 0) return null;
  }
  const name = plain.subarray(1, 1 + len).toString("utf8");
  if (!name.isWellFormed() || Buffer.byteLength(name, "utf8") !== len) return null;
  return name;
}

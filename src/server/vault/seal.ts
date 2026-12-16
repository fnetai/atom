// VT1, VT2: sealing and unsealing vault secret values with the key of the installation (A36, A37).
// Key: HMAC-SHA-256(installationKey, "atom vault\n").
// AAD: "atom:vault:v1\0<secretId>\0<version>".
// Nothing here logs or echoes any plaintext value.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { Id } from "../../../contract/model";
import { DESCRIPTION_MAX_CHARS, VALUE_MAX_BYTES } from "./places";

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function vaultKey(key: Uint8Array): Buffer {
  return createHmac("sha256", key).update("atom vault\n").digest();
}

function aadOf(secretId: Id, version: number): Buffer {
  return Buffer.from(`atom:vault:v1\0${secretId}\0${version}`, "utf8");
}

/** VT2: seals a UTF-8 secret value for one `(secretId, version)` with AES-256-GCM. */
export function sealVault(key: Uint8Array, secretId: Id, version: number, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", vaultKey(key), iv);
  cipher.setAAD(aadOf(secretId, version));
  const sealed = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** VT2, A45: opens a value sealed by `sealVault` for the same key, secret, and version; else null. */
export function unsealVault(key: Uint8Array, secretId: Id, version: number, text: string): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const raw = Buffer.from(text, "base64url");
  if (raw.length < 12 + 16) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", vaultKey(key), raw.subarray(0, 12));
    decipher.setAAD(aadOf(secretId, version));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    return null;
  }
}

/** VT2, R13: well-formed text of 1 to 32,768 UTF-8 bytes. */
export function isValidValue(value: unknown): value is string {
  if (typeof value !== "string" || !value.isWellFormed()) return false;
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= 1 && bytes <= VALUE_MAX_BYTES;
}

/** VT1: plain text of at most 200 characters (code points), without control characters. */
export function isValidDescription(value: unknown): value is string {
  if (typeof value !== "string" || !value.isWellFormed()) return false;
  if (CONTROL.test(value)) return false;
  return [...value].length <= DESCRIPTION_MAX_CHARS;
}

// Passkeys as they are kept (A18, A19): a public key, found by the digest of its device's id.

import { createHash } from "node:crypto";
import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import type { PasskeyKey } from "../passkeys";
import { visibleChars } from "../../shared/shown";
import { sessionLabelFromUserAgent } from "../signin/session-label";
import { hasControlOrBidi } from "../signin/welcome";
import { folderOf, iso, PASSKEY, USER } from "./folders";
import { used } from "./sessions";

const EXTRA_FORBIDDEN_LABEL_RE = /[\uFEFF\u2028\u2029]/;
const NON_VISIBLE_LABEL_RE = /[\p{White_Space}\p{Cf}\p{Mn}]/gu;

/** Validates an explicit passkey label (1..100 code points, well-formed, visible, no control/bidi/line-sep/BOM). */
export function cleanPasskeyLabel(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    !raw.isWellFormed() ||
    hasControlOrBidi(raw) ||
    EXTRA_FORBIDDEN_LABEL_RE.test(raw)
  ) {
    throw new AtomError("input.invalid", "name: 1 to 100 characters");
  }
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if (len < 1 || len > 100 || visibleChars(trimmed) === "" || trimmed.replace(NON_VISIBLE_LABEL_RE, "") === "") {
    throw new AtomError("input.invalid", "name: 1 to 100 characters");
  }
  return trimmed;
}

/** Default passkey label from browser/system or cross-platform attachment (hint only, never for decisions). */
export function defaultPasskeyLabel(ua: string | null | undefined, attachment: unknown): string {
  if (attachment === "cross-platform") return "Phone or security key";
  return sessionLabelFromUserAgent(ua) ?? "Passkey";
}

/** Picks the lowest unused label (`base`, `base (2)`, `base (3)`, ...) inside the writing transaction. */
async function nextPasskeyLabel(kernel: KernelReader, folderId: Id, base: string): Promise<string> {
  const existing = (await kernel.children(folderId, { limit: 1000 })).atoms
    .filter(way => way.type === PASSKEY && way.doc.pending !== true && typeof way.doc.label === "string")
    .map(way => String(way.doc.label));
  const usedLabels = new Set(existing);
  if (!usedLabels.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`;
    if (!usedLabels.has(candidate)) return candidate;
  }
}

/**
 * A18: a passkey of a user, in its folder under `sign-in`, found by the id the device gives it:
 * its urn is `passkey/<the SHA-256 of that id, in hex>`, so that one id is one user's passkey.
 */
export async function keepPasskey(
  kernel: KernelWriter,
  user: Id,
  passkey: { id: Uint8Array; key: PasskeyKey; counter: number; label?: string; defaultLabel?: string; handle?: string },
): Promise<Atom> {
  const digest = createHash("sha256").update(passkey.id).digest("hex");
  if ((await kernel.byUrn(`passkey/${digest}`)) !== null) throw new AtomError("input.invalid", "a passkey Atom keeps already");
  const folder = await folderOf(kernel, "sign-in", user, true);
  const label = passkey.label !== undefined ? passkey.label : await nextPasskeyLabel(kernel, folder.id, passkey.defaultLabel ?? "Passkey");
  return kernel.create({
    parent_id: folder.id,
    doc: {
      name: `passkey-${digest.slice(0, 16)}`,
      type: PASSKEY,
      label,
      credential: Buffer.from(passkey.id).toString("base64url"),
      key: passkey.key.jwk,
      alg: passkey.key.alg,
      counter: passkey.counter,
      at: iso(Date.now()),
      used: null,
      ...(passkey.handle !== undefined ? { handle: passkey.handle } : {}),
    },
    urn: `passkey/${digest}`,
  });
}

/** A18: the passkey a device names by its id, and its user; only one in a user's folder under `sign-in`; else null. */
export async function passkeyOf(kernel: KernelReader, id: Uint8Array): Promise<{ passkey: Atom; user: Atom; key: PasskeyKey } | null> {
  const passkey = await kernel.byUrn(`passkey/${createHash("sha256").update(id).digest("hex")}`);
  if (passkey === null || passkey.type !== PASSKEY) return null;
  const folder = passkey.parent_id === null ? null : await kernel.get(passkey.parent_id);
  const user = folder === null || folder.parent_id !== (await kernel.byUrn("sign-in"))?.id ? null : await kernel.get(folder.name);
  if (user === null || user.type !== USER) return null;
  return { passkey, user, key: { jwk: passkey.doc.key as Record<string, string>, alg: passkey.doc.alg as PasskeyKey["alg"] } };
}

/**
 * A19: a counter that is not zero has to grow; a counter of zero, kept and given, is a device
 * that does not count. Asked in the transaction that signs in, and kept with when it was used.
 */
export async function passkeyUsed(kernel: KernelWriter, passkey: Atom, counter: number): Promise<void> {
  const kept = typeof passkey.doc.counter === "number" ? passkey.doc.counter : 0;
  if ((kept !== 0 || counter !== 0) && !(counter > kept)) throw new AtomError("sign_in.refused");
  await kernel.update(passkey.id, { doc: { ...passkey.doc, counter, used: iso(Date.now()) } });
}

/** The ids of a user's passkeys, as the device gave them, so that a device does not make a second one. */
export async function passkeyIdsOf(kernel: KernelReader, user: Id): Promise<string[]> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return [];
  return (await kernel.children(folder.id, { limit: 1000 })).atoms.filter(way => way.type === PASSKEY && typeof way.doc.credential === "string").map(way => String(way.doc.credential));
}

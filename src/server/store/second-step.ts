// The second step as it is kept (A21, A22, A36): an authenticator app's sealed secret and the
// last step taken, and the digests of the recovery codes not yet used.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { seal, unseal } from "../secrets";
import { newRecoveryCodes, recoveryDigest, totpStep } from "../steps";
import { folderOf, iso, RECOVERY, TOTP } from "./folders";

/** A21: an app being added is confirmed within ten minutes, or not at all. */
const PENDING_MINUTES = 10;

/** A user's authenticator app, once confirmed; else null. */
export function secondStepOf(kernel: Kernel, user: Id): Atom | null {
  const folder = folderOf(kernel, "sign-in", user, false);
  const totp = folder === null ? null : kernel.child(folder.id, "totp");
  return totp !== null && totp.type === TOTP ? totp : null;
}

/** A36: an app's secret is sealed, bound to its atom and the field. */
function sealedInto(kernel: Kernel, key: Uint8Array, folder: Id, name: string, secret: Uint8Array, more: JsonObject): Atom {
  const made = kernel.create({ parent_id: folder, doc: { name, type: TOTP, ...more } });
  return kernel.update(made.id, { doc: { ...made.doc, secret: seal(key, `${made.id}\nsecret`, secret) } });
}

function secretOf(key: Uint8Array, totp: Atom): Buffer | null {
  return typeof totp.doc.secret === "string" ? unseal(key, `${totp.id}\nsecret`, totp.doc.secret) : null;
}

/** A21: an app being added, in place of one being added before. */
export function keepPendingApp(kernel: Kernel, key: Uint8Array, user: Id, secret: Uint8Array): void {
  const folder = folderOf(kernel, "sign-in", user, true)!;
  const there = kernel.child(folder.id, "totp-pending");
  if (there !== null) kernel.remove(there.id);
  sealedInto(kernel, key, folder.id, "totp-pending", secret, { pending: true, made: iso(Date.now()) });
}

/** The secret of the app being added, while it may be confirmed; else null. */
export function pendingApp(kernel: Kernel, key: Uint8Array, user: Id): Buffer | null {
  const folder = folderOf(kernel, "sign-in", user, false);
  const pending = folder === null ? null : kernel.child(folder.id, "totp-pending");
  if (pending === null || pending.type !== TOTP || !(Date.now() - Date.parse(String(pending.doc.made)) < PENDING_MINUTES * 60_000)) return null;
  return secretOf(key, pending);
}

/**
 * A21, A22: the app being added becomes the user's second step, in place of one it had, with
 * ten new recovery codes, which are answered once. The step of the code that confirmed it is
 * taken.
 */
export function confirmApp(kernel: Kernel, key: Uint8Array, user: Id, secret: Uint8Array, step: number): string[] {
  removeSecondStep(kernel, user);
  const folder = folderOf(kernel, "sign-in", user, true)!;
  sealedInto(kernel, key, folder.id, "totp", secret, { last: step, at: iso(Date.now()) });
  return keepRecovery(kernel, folder.id);
}

/** A22: ten new recovery codes in place of those the user had. */
export function newRecovery(kernel: Kernel, user: Id): string[] {
  const folder = folderOf(kernel, "sign-in", user, true)!;
  const there = kernel.child(folder.id, "recovery");
  if (there !== null) kernel.remove(there.id);
  return keepRecovery(kernel, folder.id);
}

function keepRecovery(kernel: Kernel, folder: Id): string[] {
  const { codes, digests } = newRecoveryCodes();
  kernel.create({ parent_id: folder, doc: { name: "recovery", type: RECOVERY, codes: digests, at: iso(Date.now()) } });
  return codes;
}

/** Whether the user had a second step, which is gone with its recovery codes and an app being added. */
export function removeSecondStep(kernel: Kernel, user: Id): boolean {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return false;
  let had = false;
  for (const name of ["totp", "recovery", "totp-pending"]) {
    const there = kernel.child(folder.id, name);
    if (there === null) continue;
    if (name === "totp") had = true;
    kernel.remove(there.id);
  }
  return had;
}

/**
 * A22: whether the code is the user's second step, and how: a code of its app, after the last
 * one taken, or one of its recovery codes; either is taken, so that it is good once. Asked in
 * the transaction that does what the step lets in.
 */
export function takeStep(kernel: Kernel, key: Uint8Array, user: Id, code: string): "totp" | "recovery" | null {
  const totp = secondStepOf(kernel, user);
  if (totp === null) return null;
  const secret = secretOf(key, totp);
  const last = typeof totp.doc.last === "number" ? totp.doc.last : 0;
  const step = secret === null ? null : totpStep(secret, code.trim(), last);
  if (step !== null) {
    kernel.update(totp.id, { doc: { ...totp.doc, last: step } });
    return "totp";
  }
  const recovery = kernel.child(totp.parent_id!, "recovery");
  const codes = recovery !== null && Array.isArray(recovery.doc.codes) ? recovery.doc.codes.map(String) : [];
  const digest = recoveryDigest(code);
  if (recovery === null || !codes.includes(digest)) return null;
  kernel.update(recovery.id, { doc: { ...recovery.doc, codes: codes.filter(kept => kept !== digest) } });
  return "recovery";
}

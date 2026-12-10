// The folders of signing in (who-is-asking.md): a user's ways under `sign-in`, its sessions
// under `sessions`, its tokens under `tokens`; no request about atoms reaches them (W14).

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";

export const PASSWORD = "atom.user.password";

export const TOTP = "atom.user.totp";

export const RECOVERY = "atom.user.recovery";

export const PASSKEY = "atom.user.passkey";

export const SESSION = "atom.user.session";

export const TOKEN = "atom.user.token";

export const USER = "atom.user";

export const DAY = 24 * 60 * 60 * 1000;

/** The folder of a user under `sign-in`, `sessions` or `tokens`, made when it is first needed. */
export function folderOf(kernel: Kernel, urn: "sign-in" | "sessions" | "tokens", user: Id, make: boolean): Atom | null {
  const folder = kernel.byUrn(urn);
  if (folder === null) throw new AtomError("store.failed", `the store has no ${urn}`);
  const own = kernel.child(folder.id, user);
  if (own !== null || !make) return own;
  return kernel.create({ parent_id: folder.id, doc: { name: user, type: "atom.folder" } });
}

/** Every atom of a type in a user's folder under `sessions` or `tokens`. */
export function everyOne(kernel: Kernel, urn: "sessions" | "tokens", user: Id, type: string): Atom[] {
  const folder = folderOf(kernel, urn, user, false);
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(folder.id, { limit: 1000, after });
    found.push(...page.atoms.filter(atom => atom.type === type));
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

export function iso(time: number): string {
  return new Date(time).toISOString();
}

// The folders of signing in (who-is-asking.md): a user's ways under `sign-in`, its sessions
// under `sessions`, its tokens under `tokens`; no request about atoms reaches them (W14).

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";

export const PASSWORD = "atom.user.password";

export const TOTP = "atom.user.totp";

export const RECOVERY = "atom.user.recovery";

export const PASSKEY = "atom.user.passkey";

export const SESSION = "atom.user.session";

export const TOKEN = "atom.user.token";

export const USER = "atom.user";

export const DAY = 24 * 60 * 60 * 1000;

/** The folder of a user under `sign-in`, `sessions` or `tokens`, made when it is first needed. */
export function folderOf(kernel: KernelReader, urn: "sign-in" | "sessions" | "tokens", user: Id, make: false): Promise<Atom | null>;
export function folderOf(kernel: KernelWriter, urn: "sign-in" | "sessions" | "tokens", user: Id, make: true): Promise<Atom>;
export function folderOf(kernel: KernelWriter, urn: "sign-in" | "sessions" | "tokens", user: Id, make: boolean): Promise<Atom | null>;
export async function folderOf(kernel: KernelReader | KernelWriter, urn: "sign-in" | "sessions" | "tokens", user: Id, make: boolean): Promise<Atom | null> {
  const folder = await kernel.byUrn(urn);
  if (folder === null) throw new AtomError("store.failed", `the store has no ${urn}`);
  const own = await kernel.child(folder.id, user);
  if (own !== null || !make) return own;
  return (kernel as KernelWriter).create({ parent_id: folder.id, doc: { name: user, type: "atom.folder" } });
}

/** Every atom of a type in a user's folder under `sessions` or `tokens`. */
export async function everyOne(kernel: KernelReader, urn: "sessions" | "tokens", user: Id, type: string): Promise<Atom[]> {
  const folder = await folderOf(kernel, urn, user, false);
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(folder.id, { limit: 1000, after });
    found.push(...page.atoms.filter(atom => atom.type === type));
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

export function iso(time: number): string {
  return new Date(time).toISOString();
}

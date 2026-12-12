// Users as signing in sees them: by name, the administrators, whether one can sign in (A38),
// and what goes with a user switched off or removed (A4).

import type { Atom, Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { everyOne, folderOf, PASSWORD, SESSION, TOKEN, USER } from "./folders";
import { endSession } from "./sessions";
import { endToken } from "./tokens";

/** The user named so in `users`, or null. */
export function userNamed(kernel: Kernel, name: string): Atom | null {
  const users = kernel.byUrn("users");
  if (users === null || name === "" || Buffer.byteLength(name) > 255) return null;
  const user = kernel.child(users.id, name);
  return user !== null && user.type === USER ? user : null;
}

/** A38: a way that signs in alone: a password, a passkey, a provider link. */
export function hasWay(kernel: Kernel, user: Id): boolean {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return false;
  return kernel.children(folder.id, { limit: 1000 }).atoms.some(way => way.type === PASSWORD || way.type === "atom.user.passkey" || way.type === "atom.user.idp");
}

/** Whether a user is one of the administrators. */
export function isAdministrator(kernel: Kernel, user: Id): boolean {
  const members = kernel.byUrn("group/administrators/members");
  return members !== null && kernel.child(members.id, user) !== null;
}

/** The administrators, by the members of `group/administrators`. */
export function administrators(kernel: Kernel): Id[] {
  const members = kernel.byUrn("group/administrators/members");
  if (members === null) return [];
  const found: Id[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(members.id, { limit: 1000, after });
    for (const member of page.atoms) if (kernel.get(member.name)?.type === USER) found.push(member.name);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

/** A38: whether no administrator has a way to sign in. */
export function nobodyCanSignIn(kernel: Kernel): boolean {
  return !administrators(kernel).some(user => hasWay(kernel, user));
}

/** A4: every session and every token of a user ends, as when it is switched off. */
export function endAllOf(kernel: Kernel, user: Id, why: string): void {
  for (const session of everyOne(kernel, "sessions", user, SESSION)) endSession(kernel, session, why);
  for (const token of everyOne(kernel, "tokens", user, TOKEN)) endToken(kernel, token, why);
}

/** A4: a user that is removed takes its ways, its sessions and its tokens with it. */
export function forgetUser(kernel: Kernel, user: Id): void {
  for (const urn of ["sign-in", "sessions", "tokens"] as const) {
    const folder = folderOf(kernel, urn, user, false);
    if (folder !== null) kernel.remove(folder.id);
  }
}

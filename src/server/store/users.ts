// Users as signing in sees them: by name, the administrators, whether one can sign in (A38),
// and what goes with a user switched off or removed (A4).

import type { Atom, Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { everyOne, folderOf, PASSWORD, SESSION, TOKEN, USER } from "./folders";
import { endSession } from "./sessions";
import { endToken } from "./tokens";

/** The user named so in `users`, or null. */
export async function userNamed(kernel: KernelReader, name: string): Promise<Atom | null> {
  const users = await kernel.byUrn("users");
  if (users === null || name === "" || Buffer.byteLength(name) > 255) return null;
  const user = await kernel.child(users.id, name);
  return user !== null && user.type === USER ? user : null;
}

/** A38: a way that signs in alone: a password, a passkey, a provider link. */
export async function hasWay(kernel: KernelReader, user: Id): Promise<boolean> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return false;
  return (await kernel.children(folder.id, { limit: 1000 })).atoms.some(way => way.type === PASSWORD || way.type === "atom.user.passkey" || way.type === "atom.user.idp");
}

/** Whether a user is one of the administrators. */
export async function isAdministrator(kernel: KernelReader, user: Id): Promise<boolean> {
  const members = await kernel.byUrn("group/administrators/members");
  return members !== null && (await kernel.child(members.id, user)) !== null;
}

/** The administrators, by the members of `group/administrators`. */
export async function administrators(kernel: KernelReader): Promise<Id[]> {
  const members = await kernel.byUrn("group/administrators/members");
  if (members === null) return [];
  const found: Id[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(members.id, { limit: 1000, after });
    for (const member of page.atoms) if ((await kernel.get(member.name))?.type === USER) found.push(member.name);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

/** A38: whether no administrator has a way to sign in. */
export async function nobodyCanSignIn(kernel: KernelReader): Promise<boolean> {
  for (const user of await administrators(kernel)) if (await hasWay(kernel, user)) return false;
  return true;
}

/** A4: every session and every token of a user ends, as when it is switched off. */
export async function endAllOf(kernel: KernelWriter, user: Id, why: string): Promise<void> {
  for (const session of await everyOne(kernel, "sessions", user, SESSION)) await endSession(kernel, session, why);
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) await endToken(kernel, token, why);
}

/** A4: a user that is removed takes its ways, its sessions and its tokens with it. */
export async function forgetUser(kernel: KernelWriter, user: Id): Promise<void> {
  for (const urn of ["sign-in", "sessions", "tokens"] as const) {
    const folder = await folderOf(kernel, urn, user, false);
    if (folder !== null) await kernel.remove(folder.id);
  }
}

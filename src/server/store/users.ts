// Users as signing in sees them: by name, the administrators, whether one can sign in (A38),
// and what goes with a user switched off or removed (A4).

import { recorded } from "../asker";
import { AtomError, type Atom, type Id } from "../../../contract/model";
import type { BulkGrantInsert } from "../../kernel/format14";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { everyOne, folderOf, PASSWORD, SESSION, TOKEN, USER } from "./folders";
import { endSession } from "./sessions";
import { endToken } from "./tokens";
import { forgetAgentsOf, stopAllOf } from "../agents/stop";

const DIRECTORY = "atom.user.directory";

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

/** W17: the urns of the administrators' group and its members, kept as the seed made them. */
export const KEPT_OF_ADMINISTRATORS = ["group/administrators", "group/administrators/members"] as const;

/**
 * W21, AG7: the id of the administrators' group, for what names it (a grant list's grant to it); never
 * to ask whether someone is an administrator: that is `isAdministrator`, of the one who asks.
 */
export async function administratorsGroup(kernel: KernelReader): Promise<Id | null> {
  return (await kernel.placeByUrn(KEPT_OF_ADMINISTRATORS[0]))?.id ?? null;
}

/**
 * AG3: who a check for an administrator is asked of: the one who asks, who carries the agent
 * with an agent's key (an `Asker`, or a watcher that keeps what its asker was).
 */
export type AskedOf = { readonly user: Id; readonly agent?: { readonly id: Id; readonly owner: Id; readonly revision?: number } };

/**
 * AG3: whether the one who asks is one of the administrators. An agent never is, whoever owns
 * it: the check is asked of the asker, not of its user.
 */
export async function isAdministrator(kernel: KernelReader, asker: AskedOf): Promise<boolean> {
  // AG3: asked of what Atom recorded when it found who asks; anything else is no administrator.
  const said = recorded(asker);
  if (said === null || said.agent || asker.agent !== undefined) return false;
  return memberOfAdministrators(kernel, said.user);
}

/**
 * Whether a user, found as such (a writer an atom names, a user named by its id), is a member of
 * the administrators. Not for the one who asks: that is `isAdministrator`, which refuses an agent
 * (AG3). Where the user is who last wrote an atom, AG12's `authorOf` is asked first.
 */
export async function memberOfAdministrators(kernel: KernelReader, user: Id): Promise<boolean> {
  const members = await kernel.byUrn(KEPT_OF_ADMINISTRATORS[1]);
  return members !== null && (await kernel.child(members.id, user)) !== null;
}

/** The administrators, by the members of `group/administrators`. */
export async function administrators(kernel: KernelReader): Promise<Id[]> {
  const members = await kernel.byUrn(KEPT_OF_ADMINISTRATORS[1]);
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

/** OW11: whether there is an administrator other than this user (who `root` is, for a guest asking whether avioos is set up). */
export async function anAdministratorBesides(kernel: KernelReader, user: Id | undefined): Promise<boolean> {
  return (await administrators(kernel)).some(id => id !== user);
}

/**
 * AG15: returns the sole active non-root administrator when strictly 1 exists; returns `null` when
 * 0 or >1 exist (ambiguous multi-admin store). Kept in `store/users.ts` to preserve AG3's `KNOWERS` boundary.
 */
export async function soleActiveAdministrator(kernel: KernelReader): Promise<Id | null> {
  const rootId = (await kernel.byUrn("user/root"))?.id;
  let sole: Id | null = null;
  for (const id of await administrators(kernel)) {
    if (id === rootId) continue;
    const atom = await kernel.get(id);
    if (atom === null || atom.type !== USER || atom.doc.off === true) continue;
    if (sole !== null) return null;
    sole = id;
  }
  return sole;
}

/** A38: whether no administrator has a way to sign in. */
export async function nobodyCanSignIn(kernel: KernelReader): Promise<boolean> {
  for (const user of await administrators(kernel)) if (await hasWay(kernel, user)) return false;
  return true;
}

/** A4, AG11: every session and every token of a user ends, as when it is switched off; and its agents stop, with their keys. */
export async function endAllOf(kernel: KernelWriter, user: Id, why: string, by: Id | null = null): Promise<void> {
  for (const session of await everyOne(kernel, "sessions", user, SESSION)) await endSession(kernel, session, why);
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) await endToken(kernel, token, why);
  await stopAllOf(kernel, user, by, "its owner was switched off");
}

/** A4, AG11: a user that is removed takes its ways, its sessions, its tokens and its agents with it. */
export async function forgetUser(kernel: KernelWriter, user: Id): Promise<void> {
  for (const urn of ["sign-in", "sessions", "tokens"] as const) {
    const folder = await folderOf(kernel, urn, user, false);
    if (folder !== null) await kernel.remove(folder.id);
  }
  await forgetAgentsOf(kernel, user);
  // #297, A50, A51: transfer the removed person's Bin entries to the administrators' Bin (`owner_id = NULL`, preserving `was_owner`),
  // and clear their operational `draft` and `opened` rows.
  await kernel.transferBinToAdmin(user);
  await kernel.clearUserDraftsAndOpened(user);
}

/**
 * #297: returns the owning user ID if `path` lies inside an active (non-put-away) user's directory
 * directly under `userdirs` whose named `atom.user` still exists under `users`; otherwise `null`.
 */
export async function directoryOwnerOf(kernel: KernelReader, path: readonly Id[]): Promise<Id | null> {
  const userdirs = await kernel.placeByUrn("userdirs");
  if (userdirs === null) return null;
  const idx = path.indexOf(userdirs.id);
  if (idx < 0 || idx + 1 >= path.length) return null;
  const dir = await kernel.get(path[idx + 1]!);
  if (dir === null || dir.type !== DIRECTORY || dir.parent_id !== userdirs.id) return null;
  const users = await kernel.placeByUrn("users");
  if (users === null) return null;
  const user = await kernel.get(dir.name);
  if (user === null || user.type !== USER || user.parent_id !== users.id) return null;
  return user.id;
}

/**
 * #297, W21: builds the strict replacement grant list for Restore and Copy — `group/administrators`
 * as `role/owner`, plus `ownerUserId` as `role/owner` when provided and still a live user.
 * Kept in `store/users.ts` to preserve AG3's `KNOWERS` boundary for `administratorsGroup`.
 */
export async function strictGrantListGrants(kernel: KernelReader, ownerUserId: Id | null): Promise<BulkGrantInsert[]> {
  const admins = await administratorsGroup(kernel);
  const ownerRole = await kernel.byUrn("role/owner");
  if (admins === null || ownerRole === null) {
    throw new AtomError("store.failed", "missing administrators group or owner role");
  }
  const grants: BulkGrantInsert[] = [{ kind: "group", principalId: admins, roleId: ownerRole.id }];
  if (ownerUserId !== null) {
    const users = await kernel.placeByUrn("users");
    const u = await kernel.get(ownerUserId);
    if (users !== null && u !== null && u.type === USER && u.parent_id === users.id) {
      grants.push({ kind: "user", principalId: u.id, roleId: ownerRole.id });
    }
  }
  return grants;
}

/** #297: resolves the built-in admin group ID once for bulk grant counting (kept in `store/users.ts` for AG3's `KNOWERS` boundary). */
export async function adminGroupId(kernel: KernelReader): Promise<Id | null> {
  return await administratorsGroup(kernel);
}

/** #297: whether `groupId` is the built-in administrators group (kept in `store/users.ts` for AG3's `KNOWERS` boundary). */
export async function isAdminGroup(kernel: KernelReader, groupId: Id): Promise<boolean> {
  const admins = await administratorsGroup(kernel);
  return admins !== null && admins === groupId;
}

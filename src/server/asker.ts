// Who asks a request (A1), what they may do with how they ask (A33), and in whose name a
// request writes (C3 of the-record-of-changes.md).

import { AtomError, type Asked, type Atom, type Id } from "../../contract/model";
import type { KernelReader, KernelWriter, WriteTx } from "../kernel/kernel";
import { stillStands } from "./store/standing";

/** A33, #297: what a token may do: the permissions it names, and, when it names atoms, only on them (and below them unless `exact: true`). */
export interface Scope {
  /** The token's atom, under `tokens`. */
  token: Id;
  permissions: readonly string[];
  atoms: readonly Id[] | null;
  /** #297 (SH10): when true, `atoms` names those exact atoms alone — never their descendants. */
  exact?: boolean;
  /** #297 (SH10): app token metadata recorded from `token.doc` when opened via `/api/v1/apps/:id/open`. */
  app?: { readonly id: Id; readonly place: Id; readonly mode?: "read" | "edit" };
}

export interface Asker {
  /** A1, AG2: the user who asks; with an agent's key, the agent's owner, whose grants are asked at every call. */
  user: Id;
  /** How the one who asks is known: the guest, a session, a token (A1). */
  how: "guest" | "session" | "token";
  /** The digest of the session's token, for its guard (W11). */
  session?: string;
  /** A33: with a token, what it may do; AG2, AG5: with an agent's key, what the key and the agent allow together. */
  scope?: Scope;
  /** AG3, AG5, AG12: with an agent's key, the agent that asks, and its owner (`user`). An agent is never an administrator. */
  agent?: { id: Id; owner: Id; revision?: number; allowed_by?: Id };
}

/**
 * AG3: who asked, as Atom found it. An asker is recorded when it is made (`recordAsker`), by what finds
 * who asks (a session, a token, an agent's key, the guest, the watch); a check for an
 * administrator asks the record, never the object it is given, so that a copy (`{ ...asker }`), an
 * asker with its agent taken off, or a user's id alone is no administrator.
 */
const RECORDED = new WeakMap<object, { user: Id; agent: boolean }>();

/**
 * AG3: records an asker as Atom found it, and freezes it; the same object back. With a token, the
 * token says whether an agent asks (its `doc.agent`), not the caller: an agent's key recorded as a
 * plain user's is refused (`store.failed`), and is recorded as its agent's in any case.
 */
export function recordAsker<T extends Asker>(asker: T, token?: Atom): T {
  const agent = token === undefined ? asker.agent !== undefined : typeof token.doc.agent === "string";
  if (token !== undefined && (asker.how !== "token" || asker.scope?.token !== token.id || (asker.agent?.id ?? null) !== (agent ? token.doc.agent : null))) {
    throw new AtomError("store.failed", "an asker by a token is recorded as its token says");
  }
  RECORDED.set(asker, { user: asker.user, agent });
  return Object.freeze(asker);
}

/** AG3: what keeps an asker for later (a connection of the watch) is recorded as that asker. */
export function keptAs<T extends object>(target: T, asker: Asker): T {
  const said = recorded(asker);
  if (said !== null) RECORDED.set(target, said);
  return target;
}

/** AG3: what was recorded of an asker: its user, and whether an agent asks; null where Atom made no such asker. */
export function recorded(asker: object): { user: Id; agent: boolean } | null {
  return RECORDED.get(asker) ?? null;
}

/** AG3, AG10, AG12: an asker for a held call allowed by its owner; always recorded as an agent, never an administrator. */
export function asAllowedAgent(owner: Id, agent: Id, scope: Scope, allowedBy: Id): Asker {
  const asker: Asker = { user: owner, how: "token", scope, agent: Object.freeze({ id: agent, owner, allowed_by: allowedBy }) };
  RECORDED.set(asker, { user: owner, agent: true });
  return Object.freeze(asker);
}

/** C3, AG12: who a request's writes are by: its user, or its agent acting for its owner (and who allowed a held call). */
export function askedBy(asker: Asker): Asked {
  if (asker.agent === undefined) return asker.user;
  return {
    agent: asker.agent.id,
    for: asker.agent.owner,
    ...(asker.agent.allowed_by === undefined ? {} : { allowed_by: asker.agent.allowed_by }),
  };
}

/**
 * C3 of the-record-of-changes.md: what a request writes for what was asked, as one, in the
 * name of the one who asks: every operation in it that says no user is by that one. A28, A32:
 * and only while what it asks with stands.
 */
export function writingAs<T>(kernel: KernelWriter, asker: Asker, work: (tx: WriteTx) => T | Promise<T>): Promise<T> {
  return kernel.transaction(async tx => {
    await stillStands(tx, asker);
    return work(tx);
  }, askedBy(asker));
}

/** A1, A2: the guest, `user/guest` of the seed. */
export async function guest(kernel: KernelReader): Promise<Asker> {
  const user = await kernel.byUrn("user/guest");
  if (user === null) throw new AtomError("store.failed", "the store has no user/guest");
  return recordAsker({ user: user.id, how: "guest" });
}

/**
 * W2, A33: whether the one who asks may do this on this atom: its user holds the permission
 * there, and, with a token, the token names it, as the kernel asks it (P18: `atom.*` on a
 * system atom is `system.*`), and the atom lies at or below an atom the token names, when it
 * names any.
 */
export async function may(kernel: KernelReader, asker: Asker, permission: string, id: Id): Promise<boolean> {
  const held = await kernel.can(asker.user, permission, id);
  return asker.scope === undefined ? held : held && (await within(kernel, asker.scope, permission, await kernel.get(id)));
}

/** A33: whether a token's scope lets it ask the permission on the atom; the user's own grants are asked apart. */
export async function within(
  kernel: KernelReader,
  scope: Scope,
  permission: string,
  atom: { readonly id: Id; readonly parent_id: Id | null; readonly system: boolean } | null,
  seen?: Map<Id, boolean>,
): Promise<boolean> {
  if (atom === null) return false;
  const asked = atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission;
  if (!scope.permissions.includes(asked)) return false;
  if (scope.atoms === null) return true;
  if (scope.exact === true) return scope.atoms.includes(atom.id);
  return await below(kernel, scope.atoms, atom, seen);
}

/** Whether the atom is one of these or lies below one of them; what was found on the way is kept in `seen`. */
async function below(
  kernel: KernelReader,
  atoms: readonly Id[],
  atom: { readonly id: Id; readonly parent_id: Id | null },
  seen = new Map<Id, boolean>(),
): Promise<boolean> {
  const path: Id[] = [];
  let at: { readonly id: Id; readonly parent_id: Id | null } | null = atom;
  let found = false;
  while (at !== null) {
    const known = seen.get(at.id);
    if (known !== undefined) {
      found = known;
      break;
    }
    path.push(at.id);
    if (atoms.includes(at.id)) {
      found = true;
      break;
    }
    at = at.parent_id === null ? null : await kernel.place(at.parent_id);
  }
  for (const id of path) seen.set(id, found);
  return found;
}

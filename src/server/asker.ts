// Who asks a request (A1), what they may do with how they ask (A33), and in whose name a
// request writes (C3 of the-record-of-changes.md).

import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";

/** A33: what a token may do: the permissions it names, and, when it names atoms, only on them and below them. */
export interface Scope {
  /** The token's atom, under `tokens`. */
  token: Id;
  permissions: readonly string[];
  atoms: readonly Id[] | null;
}

export interface Asker {
  user: Id;
  /** How the one who asks is known: the guest, a session, a token (A1). */
  how: "guest" | "session" | "token";
  /** The digest of the session's token, for its guard (W11). */
  session?: string;
  /** A33: with a token, what it may do. */
  scope?: Scope;
}

/**
 * C3 of the-record-of-changes.md: what a request writes for what was asked, as one, in the
 * name of the one who asks: every operation in it that says no user is by that one.
 */
export function writingAs<T>(kernel: Kernel, asker: Asker, work: () => T): T {
  return kernel.transaction(work, asker.user);
}

/** A1, A2: the guest, `user/guest` of the seed. */
export function guest(kernel: Kernel): Asker {
  const user = kernel.byUrn("user/guest");
  if (user === null) throw new AtomError("store.failed", "the store has no user/guest");
  return { user: user.id, how: "guest" };
}

/**
 * W2, A33: whether the one who asks may do this on this atom: its user holds the permission
 * there, and, with a token, the token names it, as the kernel asks it (P18: `atom.*` on a
 * system atom is `system.*`), and the atom lies at or below an atom the token names, when it
 * names any.
 */
export function may(kernel: Kernel, asker: Asker, permission: string, id: Id): boolean {
  const held = kernel.can(asker.user, permission, id);
  return asker.scope === undefined ? held : held && within(kernel, asker.scope, permission, kernel.get(id));
}

/** A33: whether a token's scope lets it ask the permission on the atom; the user's own grants are asked apart. */
export function within(kernel: Kernel, scope: Scope, permission: string, atom: Atom | null, seen?: Map<Id, boolean>): boolean {
  if (atom === null) return false;
  const asked = atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission;
  if (!scope.permissions.includes(asked)) return false;
  return scope.atoms === null || below(kernel, scope.atoms, atom, seen);
}

/** Whether the atom is one of these or lies below one of them; what was found on the way is kept in `seen`. */
function below(kernel: Kernel, atoms: readonly Id[], atom: Atom, seen = new Map<Id, boolean>()): boolean {
  const path: Id[] = [];
  let at: Atom | null = atom;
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
    at = at.parent_id === null ? null : kernel.get(at.parent_id);
  }
  for (const id of path) seen.set(id, found);
  return found;
}

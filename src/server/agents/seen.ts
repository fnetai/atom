// AG12: what an atom an agent wrote says, and to whom; and that such an atom gives no authority.

import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isActiveAdministrator } from "../activity/access";
import type { Asker } from "../asker";

/** AG12: an atom as answered: `created_via` and `updated_via` are the agent's id, or `true` where the one who asks may not know which agent. */
export type Seen = Omit<Atom, "created_via" | "updated_via"> & { created_via?: Id | true; updated_via?: Id | true };

/**
 * AG12: an atom as the one who asks is told of it. The agent in `created_via` and `updated_via`
 * is answered to the user it acted for (`created_by`, `updated_by`) and to the administrators;
 * to anyone else, an agent among them, as `true`: that an agent wrote it, and for whom, never which.
 * `admin`: whether the one who asks is an administrator, where it is known already.
 */
export async function seenBy(kernel: KernelReader, asker: Asker, atom: Atom, admin?: { known?: boolean }): Promise<Seen> {
  if (atom.created_via === undefined && atom.updated_via === undefined) return atom;
  const own = (user: Id | null) => asker.agent === undefined && asker.how !== "guest" && user === asker.user;
  const madeOwn = atom.created_via === undefined || own(atom.created_by);
  const changedOwn = atom.updated_via === undefined || own(atom.updated_by);
  if (madeOwn && changedOwn) return atom;
  let administrator = admin?.known;
  if (administrator === undefined) {
    administrator = await isActiveAdministrator(kernel, asker);
    if (admin !== undefined) admin.known = administrator;
  }
  if (administrator) return atom;
  const seen: Seen = { ...atom };
  if (!madeOwn) seen.created_via = true;
  if (!changedOwn) seen.updated_via = true;
  return seen;
}

/**
 * AG12: who an atom gives authority from, where Atom takes it from who last wrote it (F1, F4,
 * SH6, GW9, TR16, RN10, and what the vault binds to a version): its `updated_by`, and nobody
 * where the last writer was an agent.
 */
export function authorOf(atom: Atom): Id | null {
  return atom.updated_via === undefined ? atom.updated_by : null;
}

// What the requests of what is a user's own share: a session (A34), the user named (W3), the
// permission on a folder of signing in (W4), and one's own session or token.

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { type Asker, may } from "../asker";
import { readable } from "../atoms";
import { type Gate, guarded } from "../signin/gate";
import { askerOf } from "../signin/who";
import { folderOf } from "../store/folders";

/** A34: what changes how one signs in, or ends sessions or tokens, needs a session; W11: and is Atom's own. */
export async function withSession(gate: Gate, req: Request, change: boolean): Promise<Asker> {
  const asker = await askerOf(gate, req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  if (change) guarded(gate, req, asker);
  return asker;
}

/** W3: the user named, as an atom the one who asks may read; else not there. */
export async function userFor(kernel: KernelReader, asker: Asker, id: Id): Promise<Atom> {
  const user = await readable(kernel, asker, await kernel.get(id));
  if (user === null || user.type !== "atom.user" || user.parent_id !== (await kernel.byUrn("users"))?.id) throw new AtomError("atom.not_found");
  return user;
}

/** W4, A33: the permission on the folder of signing in it is asked on, or permission.denied with it. */
export async function mayOn(kernel: KernelReader, asker: Asker, permission: string, urn: "sign-in" | "sessions" | "tokens" | "idps" | "settings/sign-in"): Promise<void> {
  const folder = (await kernel.byUrn(urn))!;
  if (!(await may(kernel, asker, permission, folder.id))) throw new AtomError("permission.denied", permission);
}

/** A user's own session or token, by its id; else null. */
export async function own(kernel: KernelReader, urn: "sessions" | "tokens", type: string, user: Id, id: Id): Promise<Atom | null> {
  const folder = await folderOf(kernel, urn, user, false);
  const atom = await kernel.get(id);
  return folder !== null && atom !== null && atom.parent_id === folder.id && atom.type === type ? atom : null;
}

export function clearedCookie(gate: Gate): string {
  return new Bun.Cookie(gate.cookie, "", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 0 }).serialize();
}

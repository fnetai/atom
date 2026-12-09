// Who asks a request (A1). Until sign-in is built, every request is asked by the guest.

import { AtomError, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";

export interface Asker {
  user: Id;
  /** How the one who asks is known: the guest, a session, a token (A1). */
  how: "guest" | "session" | "token";
  /** The digest of the session's token, for its guard (W11). */
  session?: string;
}

/** A1, A2: the guest, `user/guest` of the seed. */
export function guest(kernel: Kernel): Asker {
  const user = kernel.byUrn("user/guest");
  if (user === null) throw new AtomError("store.failed", "the store has no user/guest");
  return { user: user.id, how: "guest" };
}

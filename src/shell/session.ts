// Who is signed in, asked of Atom, and signing out: what the shell's frame and the sign-in view use.

import { showAddress } from "./address";
import { api, keepGuard } from "./api";
import { levels } from "./first-level";
import { forgetNames } from "./names";
import { forget as forgetState, me, told } from "./state";

/** Forgets all of who was signed in, what was asked for them among it. */
function forget(): void {
  forgetState();
  forgetNames();
  levels.value = null;
}

/**
 * Who is signed in, asked of Atom: another user than the one drawn for keeps nothing of the one
 * before. Once someone is signed in, the view the address says is shown (SC3): who opened a link
 * and signed in sees what it led to.
 */
export async function start(): Promise<void> {
  const answer = await api("/api/v1/me");
  told.value = true;
  if (!answer.ok || answer.data.guest) {
    forget();
    return;
  }
  if (me.value !== null && me.value.id !== answer.data.user.id) forget();
  keepGuard(answer.data.guard ?? null);
  me.value = { ...answer.data.user, directory: answer.data.directory ?? null };
  await showAddress();
}

/** Signing out forgets everything of who was signed in, and shows the way to sign in at `/` (SC3). */
export async function signOut(): Promise<void> {
  await api("/api/v1/sign-out", { method: "POST" });
  forget();
  keepGuard(null);
  history.replaceState(null, "", "/");
}

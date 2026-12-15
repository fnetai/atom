// Who is signed in, asked of Atom, and signing out: what the shell's frame and the sign-in view use.

import { forgetShellNotices } from "./announce";
import { forgetAsks, loadAsks } from "./asks";
import { forgetTrail, showAddress } from "./address";
import { api, keepGuard } from "./api";
import { levels } from "./first-level";
import { startLive, stopLive } from "./live";
import { startLiveSync, stopLiveSync } from "./live-sync";
import { forgetNames } from "./names";
import { forget as forgetState, me, signedOutNotice, told, unreached } from "./state";
import { said } from "./words";

/** Forgets all of who was signed in, what was asked for them among it. */
function forget(): void {
  stopLive();
  stopLiveSync();
  keepGuard(null);
  forgetState();
  forgetNames();
  forgetTrail();
  forgetShellNotices();
  forgetAsks();
  levels.value = null;
}

/** LV7, LV8, AS13: called when live updates or `POST /answer` reports session loss (`4401` / `401`). */
export function remoteSignOut(): void {
  forget();
  keepGuard(null);
  signedOutNotice.value = said("session.ended");
  history.replaceState(null, "", "/");
  document.title = "Atom";
}

/**
 * Who is signed in, asked of Atom: another user than the one drawn for keeps nothing of the one
 * before. Once someone is signed in, the view the address says is shown (SC3): who opened a link
 * and signed in sees what it led to.
 */
export async function start(): Promise<void> {
  const answer = await api("/api/v1/me");
  // UX5: Atom out of reach is not a signing out: nothing is forgotten, and the shell says so.
  unreached.value = answer.status === 0;
  if (unreached.value) return;
  told.value = true;
  if (!answer.ok || answer.data.guest) {
    forget();
    return;
  }
  if (me.value !== null && me.value.id !== answer.data.user.id) forget();
  signedOutNotice.value = null;
  keepGuard(answer.data.guard ?? null);
  me.value = { ...answer.data.user, directory: answer.data.directory ?? null };
  await showAddress();
  if (me.value !== null) {
    // AS11: populate the Waiting badge regardless of landing route (deduplicated with Home's load, SH4).
    void loadAsks();
    startLiveSync();
    startLive(remoteSignOut);
  }
}

/** Signing out forgets everything of who was signed in, and shows the way to sign in at `/` (SC3). */
export async function signOut(): Promise<void> {
  stopLive();
  stopLiveSync();
  await api("/api/v1/sign-out", { method: "POST" });
  forget();
  signedOutNotice.value = null;
  history.replaceState(null, "", "/");
  document.title = "Atom";
}

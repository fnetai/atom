// Who is signed in, asked of Atom, and signing out: what the shell's frame and the sign-in view use.

import { forgetShellNotices } from "./announce";
import { forgetAsks, loadAsks } from "./asks";
import { forgetTrail, showAddress } from "./address";
import { api, keepGuard } from "./api";
import { clearApproveId, clearWelcomeToken, isDoorRoute } from "./door-token";
import { setFocus } from "./focus";
import { noteFirstRead, onLiveReconnect, preloadLiveTransport, startLive, stopLive } from "./live";
import { cancelOpeningsIfLoaded, doorRoute, expiredWelcome, forget as forgetState, guestSetup, me, place, signedOutNotice, teardownFramesIfLoaded, told, unreached } from "./state";
import { clearStaleBuild, registerStaleBuildHooks } from "./stale-build";
import { SESSION_ENDED } from "./common-words";

let liveSyncMod: typeof import("./live-sync") | null = null;
let liveSyncGen = 0;
let liveSyncRetryCleanup: (() => void) | null = null;

function clearLiveSyncRetry(): void {
  liveSyncRetryCleanup?.();
  liveSyncRetryCleanup = null;
}

function loadLiveSync(gen: number, alsoStartWs: boolean): void {
  if (liveSyncMod !== null) {
    clearLiveSyncRetry();
    liveSyncMod.startLiveSync();
    if (alsoStartWs) startLive(remoteSignOut);
    return;
  }
  void import("./live-sync").then(
    mod => {
      liveSyncMod = mod;
      if (liveSyncGen === gen && me.value !== null) {
        clearLiveSyncRetry();
        mod.startLiveSync();
        if (alsoStartWs) startLive(remoteSignOut);
      }
    },
    () => {
      if (liveSyncGen !== gen || me.value === null) return;
      if (alsoStartWs) startLive(remoteSignOut);
      if (liveSyncRetryCleanup === null) {
        const retry = () => {
          if (liveSyncGen !== gen || me.value === null) return clearLiveSyncRetry();
          clearLiveSyncRetry();
          loadLiveSync(gen, false);
        };
        const unsubWs = onLiveReconnect(() => retry());
        window.addEventListener("online", retry);
        liveSyncRetryCleanup = () => {
          unsubWs();
          window.removeEventListener("online", retry);
        };
      }
    },
  );
}

function beginLive(): void {
  clearLiveSyncRetry();
  preloadLiveTransport();
  loadLiveSync(++liveSyncGen, true);
}

function endLiveSync(): void {
  liveSyncGen++;
  clearLiveSyncRetry();
  liveSyncMod?.stopLiveSync();
}

/** Forgets all of who was signed in, what was asked for them among it. */
function forget(): void {
  stopLive();
  endLiveSync();
  keepGuard(null);
  clearWelcomeToken();
  clearApproveId();
  clearStaleBuild();
  forgetState();
  setFocus(null);
  forgetTrail();
  forgetShellNotices();
  forgetAsks();
}

/** OW8: refreshes guest setup metadata (platform + local) after signing out so "Can't sign in?" keeps <where> accurate. */
function refreshGuestSetup(): void {
  void api("/api/v1/me").then(answer => {
    if (me.value !== null) return;
    if (answer.ok && answer.data?.guest && answer.data?.local === true && typeof answer.data.setup === "string") {
      guestSetup.value = {
        setup: answer.data.setup as "none" | "recover" | "ready",
        platform: typeof answer.data.platform === "string" ? answer.data.platform : undefined,
        local: true,
      };
    } else if (answer.ok && answer.data?.guest) {
      guestSetup.value = null;
    }
  });
}

/** LV7, LV8, AS13: called when live updates or `POST /answer` reports session loss (`4401` / `401`). */
export function remoteSignOut(): void {
  forget();
  keepGuard(null);
  signedOutNotice.value = SESSION_ENDED;
  history.replaceState(null, "", "/");
  document.title = "avioos";
  refreshGuestSetup();
}

registerStaleBuildHooks({ onSignedOut: remoteSignOut, isSignedIn: () => me.value !== null, currentUserId: () => me.value?.id ?? null });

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
  const route = isDoorRoute();
  doorRoute.value = route;
  if (!answer.ok || answer.data.guest) {
    // Keep any captured welcome/approve door token when arriving signed out on `/welcome` or `/approve` (OW4).
    const onDoor = route === "welcome" || route === "approve";
    if (!onDoor) {
      forget();
    } else {
      stopLive();
      endLiveSync();
      keepGuard(null);
      clearStaleBuild();
      forgetState();
      setFocus(null);
      forgetTrail();
      forgetShellNotices();
      forgetAsks();
    }
    if (answer.ok && answer.data?.local === true && typeof answer.data.setup === "string") {
      guestSetup.value = {
        setup: answer.data.setup as "none" | "recover" | "ready",
        platform: typeof answer.data.platform === "string" ? answer.data.platform : undefined,
        local: true,
      };
    } else {
      guestSetup.value = null;
    }
    return;
  }
  guestSetup.value = null;
  expiredWelcome.value = false;
  if (me.value !== null && me.value.id !== answer.data.user.id) forget();
  signedOutNotice.value = null;
  keepGuard(answer.data.guard ?? null);
  me.value = {
    ...answer.data.user,
    directory: answer.data.directory ?? null,
    admin: answer.data.admin === true,
    ...(answer.data.recoveries === true ? { recoveries: true } : {}),
  };
  // OW11: signed-in user opening `/welcome` goes to Home; opening `/approve` stays on the approval door.
  if (route === "welcome") {
    clearWelcomeToken();
    doorRoute.value = null;
    history.replaceState(null, "", "/");
  }
  if (doorRoute.value === "approve") return;
  noteFirstRead();
  await showAddress();
  if (me.value !== null) {
    // AS11: populate the Waiting badge on non-Home landing routes (Home fills `homeWaitingHint` via `/me/home`, SH4).
    if (place.value !== "home") void loadAsks();
    beginLive();
  }
}

/** Signing out forgets everything of who was signed in, and shows the way to sign in at `/` (SC3). */
export async function signOut(): Promise<void> {
  stopLive();
  endLiveSync();
  cancelOpeningsIfLoaded();
  teardownFramesIfLoaded();
  await api("/api/v1/sign-out", { method: "POST" });
  forget();
  signedOutNotice.value = null;
  history.replaceState(null, "", "/");
  document.title = "avioos";
  refreshGuestSetup();
}

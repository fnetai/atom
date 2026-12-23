// LV7, SH13, SH16 (the-live-updates.md): an open app's frame and an open consent sheet kept up to
// date in place, or closed when what they show is gone; apart from live-sync.ts so that Home,
// with neither open, does not load it (SH4).

import { addressOf, syncDocumentTitle } from "./address";
import { leaveRevokedApp, stepUpFromGone, wayTo } from "./address-routes";
import { api } from "./api";
import { firstLevel, levels, mineOnly } from "./first-level";
import { sameAtom, scheduleRefresh } from "./live";
import { mergeWay, nearestSurviving, refreshWay } from "./live-sync";
import { nameOf } from "./names";
import { asking, closeShownFrameImmediate, deletedWhileEditing, me, notice, opened, place, way, type App, type AtomSeen } from "./state";
import { asWords } from "./wording";
import { appGone, VIEW_GONE } from "./common-words";

let pendingOpenedAtom = false;
let pendingOpenedApps = false;

/** Forgets what an open app was to be checked for, on signing out. */
export function forgetOpened(): void {
  pendingOpenedAtom = false;
  pendingOpenedApps = false;
}

/** Handles live edits, removal, and app revocation while an app is open in its frame (LV7, SH16). */
export function refreshOpened(who: string, wantAtom: boolean, wantApps: boolean): void {
  if (wantAtom) pendingOpenedAtom = true;
  if (wantApps) pendingOpenedApps = true;
  scheduleRefresh("opened", async () => {
    const checkAtom = pendingOpenedAtom;
    const checkApps = pendingOpenedApps;
    pendingOpenedAtom = false;
    pendingOpenedApps = false;
    const cur = opened.value;
    if (me.value?.id !== who || cur === null) return;
    const atomId = cur.atom.id;
    const appId = cur.app.id;
    const gonePath = addressOf({ place: "atoms", id: atomId });

    const [atomWay, listedApps] = await Promise.all([
      checkAtom ? wayTo(atomId, true) : Promise.resolve<AtomSeen[] | null | "unreachable">("skip" as unknown as "unreachable"),
      checkApps || checkAtom ? api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atomId)}`, { passive: true }) : Promise.resolve(null),
    ]);
    // Re-check state after awaits.
    const still = opened.value;
    if (me.value?.id !== who || still === null || still.atom.id !== atomId || still.app.id !== appId) return;

    const closeGoneAtom = async () => {
      // Embedded frame inside Explorer / Open / PhoneRead:
      // - While actively editing, NEVER tear down the editor frame or discard typed text; raise warning banner.
      // - While reading, `atoms-store.ts` moves choice to the surviving neighbour without stepping out of the folder.
      if (still.embedded === true) {
        if (still.mode === "edit") {
          deletedWhileEditing.value = atomId;
        }
        return;
      }
      // SH11, LV7: dispose the standalone frame immediately once atom removal/revocation is confirmed.
      const prevAncestors = way.value.slice(0, -1);
      closeShownFrameImmediate();
      opened.value = null;
      const res = await nearestSurviving(prevAncestors, who);
      if (me.value?.id !== who) return;
      if (res === "unreachable") {
        const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
        stepUpFromGone({ place: "atoms", id: null }, [gonePath], VIEW_GONE, fallbackWay);
        return;
      }
      const gonePaths = [gonePath, ...res.deadIds.map(id => addressOf({ place: "atoms", id }))];
      if (res.found !== null) {
        stepUpFromGone({ place: "atoms", id: res.found.at(-1)!.id }, gonePaths, VIEW_GONE, res.found);
      } else {
        await firstLevel(true);
        if (me.value?.id !== who) return;
        const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
        stepUpFromGone({ place: "atoms", id: null }, gonePaths, VIEW_GONE, fallbackWay);
      }
    };

    let freshAtom = still.atom;
    if (checkAtom) {
      if (atomWay === "unreachable") return;
      if (atomWay === null) {
        await closeGoneAtom();
        return;
      }
      freshAtom = atomWay.at(-1)!;
      if (still.embedded !== true) {
        const merged = mergeWay(way.value, atomWay);
        if (merged !== way.value) way.value = merged;
      }
    }

    let freshApp = still.app;
    if (listedApps !== null) {
      if (listedApps.status === 404 || listedApps.status === 403) {
        await closeGoneAtom();
        return;
      }
      if (listedApps.ok && listedApps.data !== null) {
        const match = listedApps.data.apps.find(a => a.id === appId);
        if (match === undefined) {
          // SH16, LV7: app revoked, withdrawn, or no longer opens this atom's type.
          leaveRevokedApp(freshAtom, appGone(asWords(still.app.name)));
          return;
        }
        freshApp = match;
      }
    }

    // Update atom/app/back metadata in place while keeping the exact same `frame` and `token` (no iframe reload, LV7).
    const parentInWay = way.value.length >= 2 && way.value.at(-1)?.id === freshAtom.id ? way.value.at(-2) : undefined;
    const freshBack = still.back === nameOf(still.atom) ? nameOf(freshAtom) : parentInWay !== undefined ? nameOf(parentInWay) : still.back;
    if (!sameAtom(still.atom, freshAtom) || !sameAtom(still.app, freshApp) || still.back !== freshBack) {
      opened.value = { ...still, atom: freshAtom, app: freshApp, back: freshBack };
      syncDocumentTitle();
    }
  });
}

/** Handles live edits, moves, removal, and grant/app changes while a consent sheet is open (LV7, SH13). */
export function refreshConsent(who: string): void {
  scheduleRefresh("consent", async () => {
    const cur = asking.value;
    if (me.value?.id !== who || cur === null) return;
    const atomId = cur.atom.id;
    const appId = cur.app.id;

    const [atomRes, appsRes] = await Promise.all([
      api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atomId)}`, { passive: true }),
      api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atomId)}`, { passive: true }),
    ]);
    const still = asking.value;
    if (me.value?.id !== who || still === null || still.atom.id !== atomId || still.app.id !== appId) return;

    // LV6: only treat 404/403 as gone; transient 0/401/429/5xx leave the sheet untouched.
    if (atomRes.status === 404 || atomRes.status === 403 || appsRes.status === 404 || appsRes.status === 403) {
      asking.value = null;
      if (place.value === "atoms" && way.value.at(-1)?.id === atomId) {
        refreshWay(who);
      } else {
        notice.value = { text: VIEW_GONE, tone: "info" };
      }
      return;
    }
    if (!atomRes.ok || atomRes.data === null || !appsRes.ok || appsRes.data === null) return;

    const match = appsRes.data.apps.find(a => a.id === appId);
    if (match === undefined) {
      asking.value = null;
      notice.value = { text: appGone(asWords(still.app.name)), tone: "info" };
      return;
    }
    // LV7: if the app's grants expanded, close the sheet so the user reviews the new permissions.
    if (match.grants.some(g => !still.app.grants.includes(g))) {
      asking.value = null;
      return;
    }
    const freshAtom = atomRes.data;
    let freshParent = still.parent;
    // UX9: never show a parent above My Atoms (user.directories is never offered as a consent parent).
    if (freshAtom.id === me.value?.directory || freshAtom.parent_id === null || freshAtom.parent_id === undefined) {
      freshParent = undefined;
    } else if (freshParent?.id !== freshAtom.parent_id) {
      const pRes = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(freshAtom.parent_id)}`, { passive: true });
      if (me.value?.id !== who || asking.value?.atom.id !== atomId || asking.value?.app.id !== appId) return;
      freshParent = pRes.ok && pRes.data !== null ? pRes.data : undefined;
    } else if (freshParent !== undefined) {
      // Parent may have been renamed.
      const pRes = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(freshParent.id)}`, { passive: true });
      if (me.value?.id !== who || asking.value?.atom.id !== atomId || asking.value?.app.id !== appId) return;
      if (pRes.ok && pRes.data !== null) freshParent = pRes.data;
      else if (pRes.status === 404 || pRes.status === 403) freshParent = undefined;
    }
    if (!sameAtom(still.atom, freshAtom) || !sameAtom(still.app, match) || !sameAtom(still.parent, freshParent)) {
      asking.value = { app: match, atom: freshAtom, parent: freshParent, mode: still.mode };
    }
  });
}

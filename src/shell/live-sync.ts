// LV6, LV7 (the-live-updates.md): global shell reactions to live invalidation notices — keeping
// `apps`, Atoms' first level and `way`, an open app frame, and an open consent sheet up to date
// quietly in place (or stepping up calmly when what is viewed disappears or loses access).

import { addressOf, leaveRevokedApp, replacePath, stepUpFromGone, syncDocumentTitle, wayTo } from "./address";
import { api } from "./api";
import { refreshAsksPassive } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { focusViewTitle, onLiveNotice, onLiveReconnect, sameAtom, scheduleRefresh, type LiveNotice } from "./live";
import { nameOf } from "./names";
import { apps, asking, me, notice, opened, place, way, type App, type AtomSeen } from "./state";
import { asWords } from "./wording";
import { appGone, VIEW_GONE } from "./words";

let unsubscribe: (() => void) | null = null;
let unsubReconnect: (() => void) | null = null;
let pendingOpenedAtom = false;
let pendingOpenedApps = false;

/** Preserves object identity for unchanged atoms so Inspector text selection is never disturbed (LV6). */
function mergeWay(prev: readonly AtomSeen[], next: AtomSeen[]): AtomSeen[] {
  const byId = new Map(prev.map(a => [a.id, a]));
  let changed = prev.length !== next.length;
  const merged = next.map((atom, i) => {
    const old = byId.get(atom.id);
    if (old !== undefined && sameAtom(old, atom)) {
      if (prev[i] !== old) changed = true;
      return old;
    }
    changed = true;
    return atom;
  });
  return changed ? merged : (prev as AtomSeen[]);
}

/** Finds the nearest surviving readable ancestor from `ancestors` (deepest first), collecting skipped gone ids. */
async function nearestSurviving(
  ancestors: readonly AtomSeen[],
  who: string,
): Promise<{ found: AtomSeen[] | null; deadIds: string[] } | "unreachable"> {
  const deadIds: string[] = [];
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const candidate = ancestors[i]!;
    const found = await wayTo(candidate.id, true);
    if (me.value?.id !== who) return "unreachable";
    if (found === "unreachable") return "unreachable";
    if (found !== null) return { found, deadIds };
    deadIds.push(candidate.id);
  }
  return { found: null, deadIds };
}

/** Handles global `apps` refresh (Home & shared cache for next ⌘K open; open ⌘K freezes its own snapshot, LV6). */
function refreshApps(who: string): void {
  scheduleRefresh("apps", async () => {
    if (me.value?.id !== who) return;
    const listed = await api<{ apps: App[] }>("/api/v1/apps", { passive: true });
    if (me.value?.id !== who || !listed.ok || listed.data === null) return;
    const next = listed.data.apps;
    if (apps.value !== null && JSON.stringify(apps.value) === JSON.stringify(next)) return;
    apps.value = next;
  });
}

/** Handles Atoms' first-level refresh and the LV7 `mineOnly` -> multi-root transition. */
function refreshRoots(who: string): void {
  scheduleRefresh("roots", async () => {
    if (me.value?.id !== who || place.value !== "atoms") return;
    const wasMineOnly = mineOnly.value;
    const got = await firstLevel(true);
    if (me.value?.id !== who || got === "unreachable" || place.value !== "atoms") return;
    // LV7: if viewing My Atoms alone at `/atoms` and another root appears, stay inside My Atoms and update URL with replaceState.
    if (wasMineOnly && !mineOnly.value && location.pathname === "/atoms" && way.value.length >= 1) {
      const target = way.value.at(-1)!;
      replacePath(`/atoms/${encodeURIComponent(target.id)}`);
    } else if (!wasMineOnly && mineOnly.value && way.value.length === 0 && got.mine !== null && location.pathname === "/atoms") {
      way.value = [got.mine];
      syncDocumentTitle();
      focusViewTitle();
    }
  });
}

/** Handles edits, renames, moves, removals, and access loss on the viewed Atoms `way` (LV6, LV7). */
function refreshWay(who: string): void {
  scheduleRefresh("way", async () => {
    if (me.value?.id !== who || place.value !== "atoms" || opened.value !== null) return;
    const prevWay = way.value;
    const target = prevWay.at(-1);
    if (target === undefined) return;
    const targetId = target.id;
    const gonePath = addressOf({ place: "atoms", id: targetId });
    const found = await wayTo(targetId, true);
    if (me.value?.id !== who || place.value !== "atoms" || opened.value !== null || way.value.at(-1)?.id !== targetId) return;
    if (found === "unreachable") return;
    if (found !== null) {
      const merged = mergeWay(way.value, found);
      if (merged !== way.value) way.value = merged;
      syncDocumentTitle();
      return;
    }
    // Atom removed, lost access, or moved under an unreadable ancestor (SC2, LV7): step up to nearest surviving readable parent.
    const res = await nearestSurviving(prevWay.slice(0, -1), who);
    if (me.value?.id !== who || place.value !== "atoms" || opened.value !== null || way.value.at(-1)?.id !== targetId) return;
    if (res === "unreachable") return;
    const gonePaths = [gonePath, ...res.deadIds.map(id => addressOf({ place: "atoms", id }))];
    if (res.found !== null) {
      const parent = res.found.at(-1)!;
      stepUpFromGone({ place: "atoms", id: parent.id }, gonePaths, VIEW_GONE, res.found);
    } else {
      await firstLevel(true);
      if (me.value?.id !== who || place.value !== "atoms" || way.value.at(-1)?.id !== targetId) return;
      const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
      stepUpFromGone({ place: "atoms", id: null }, gonePaths, VIEW_GONE, fallbackWay);
    }
  });
}

/** Handles live edits, removal, and app revocation while an app is open in its frame (LV7, SH16). */
function refreshOpened(who: string, wantAtom: boolean, wantApps: boolean): void {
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
      // SH11, LV7: dispose the frame immediately once atom removal/revocation is confirmed.
      const prevAncestors = way.value.slice(0, -1);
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
      const merged = mergeWay(way.value, atomWay);
      if (merged !== way.value) way.value = merged;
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
function refreshConsent(who: string): void {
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
      asking.value = { app: match, atom: freshAtom, parent: freshParent };
    }
  });
}

function handleNotice(ev: LiveNotice): void {
  const who = me.value?.id;
  if (!who) return;
  const reset = ev.kind === "reset";
  const atomsHit = (id: string | undefined) => id !== undefined && (reset || (ev.atoms?.includes(id) ?? false));

  if (reset || ev.asks) {
    scheduleRefresh("asks", () => refreshAsksPassive(who));
  }

  if (reset || ev.apps) {
    refreshApps(who);
  }

  if (opened.value !== null) {
    const hitAtom = reset || atomsHit(opened.value.atom.id) || way.value.some(a => atomsHit(a.id));
    const hitApps = reset || Boolean(ev.apps);
    if (hitAtom || hitApps) refreshOpened(who, hitAtom, hitApps);
  } else if (place.value === "atoms") {
    if (reset || ev.roots) refreshRoots(who);
    if (way.value.length > 0 && (reset || way.value.some(a => atomsHit(a.id)))) {
      refreshWay(who);
    }
  }

  if (asking.value !== null) {
    if (reset || ev.apps || atomsHit(asking.value.atom.id) || atomsHit(asking.value.parent?.id)) {
      refreshConsent(who);
    }
  }
}

/** Registers the global live-notice handler once (idempotent). */
export function startLiveSync(): void {
  if (unsubscribe !== null) return;
  unsubscribe = onLiveNotice(handleNotice);
  unsubReconnect = onLiveReconnect(() => {
    const who = me.value?.id;
    if (who) scheduleRefresh("asks", () => refreshAsksPassive(who));
  });
}

/** Detaches the global live-notice handler on sign-out. */
export function stopLiveSync(): void {
  pendingOpenedAtom = false;
  pendingOpenedApps = false;
  if (unsubscribe !== null) {
    unsubscribe();
    unsubscribe = null;
  }
  if (unsubReconnect !== null) {
    unsubReconnect();
    unsubReconnect = null;
  }
}

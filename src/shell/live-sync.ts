// LV6, LV7 (the-live-updates.md): global shell reactions to live invalidation notices — keeping
// `apps`, Atoms' first level and `way`, an open app frame, and an open consent sheet up to date
// quietly in place (or stepping up calmly when what is viewed disappears or loses access).

import { effect, untracked } from "@preact/signals";
import { addressOf, replacePath, syncDocumentTitle } from "./address";
import { reconcileFocusForWay, stepUpFromGone, wayTo } from "./address-routes";
import { api } from "./api";
import { asksList } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { focusOn, setFocus } from "./focus";
import { focusViewTitle, onLiveNotice, onLiveReconnect, sameAtom, scheduleRefresh, type LiveNotice } from "./live";
import { apps, asking, deletedWhileEditing, me, notice, opened, place, syncSpareWithAppsIfLoaded, way, type App, type AtomSeen } from "./state";
import { VIEW_GONE } from "./common-words";
import { FOCUS_GONE } from "./words";

let unsubscribe: (() => void) | null = null;
let unsubReconnect: (() => void) | null = null;
let disposeEditEffect: (() => void) | null = null;
let pendingWayAfterEdit = false;

/** Preserves object identity for unchanged atoms so Inspector text selection is never disturbed (LV6). */
export function mergeWay(prev: readonly AtomSeen[], next: AtomSeen[]): AtomSeen[] {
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
export async function nearestSurviving(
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
    syncSpareWithAppsIfLoaded(next);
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
async function runWayRefresh(who: string): Promise<void> {
  const off = () => me.value?.id !== who || place.value !== "atoms" || (opened.value !== null && !opened.value.embedded);
  const keepEdit = () => {
    const o = opened.value;
    if (!o?.embedded || o.mode !== "edit") return false;
    deletedWhileEditing.value = o.atom.id;
    pendingWayAfterEdit = true;
    return true;
  };
  if (off()) return;
  const prevWay = way.value;
  const target = prevWay.at(-1);
  if (target === undefined) return;
  const targetId = target.id;
  const gonePath = addressOf({ place: "atoms", id: targetId });
  const found = await wayTo(targetId, true);
  if (off() || way.value.at(-1)?.id !== targetId) return;
  if (found === "unreachable") return;
  if (found !== null) {
    const merged = mergeWay(way.value, found);
    if (merged !== way.value) way.value = merged;
    reconcileFocusForWay(found);
    syncDocumentTitle();
    return;
  }
  // LV7: never close an active embedded editing frame when its folder or atom disappeared remotely.
  if (keepEdit()) return;
  // Atom removed, lost access, or moved under an unreadable ancestor (SC2, LV7): step up to nearest surviving readable parent.
  const res = await nearestSurviving(prevWay.slice(0, -1), who);
  if (off() || way.value.at(-1)?.id !== targetId) return;
  if (res === "unreachable") return;
  if (keepEdit()) return;
  const gonePaths = [gonePath, ...res.deadIds.map(id => addressOf({ place: "atoms", id }))];
  const activeFocus = focusOn.value;
  const focusLost = activeFocus !== null && (res.found === null || !res.found.some(a => a.id === activeFocus.id));
  if (res.found !== null) {
    const parent = res.found.at(-1)!;
    if (focusLost) setFocus(null);
    stepUpFromGone(
      { place: "atoms", id: parent.id },
      gonePaths,
      focusLost ? FOCUS_GONE : VIEW_GONE,
      res.found,
      focusLost ? { clearFocus: true } : undefined,
    );
  } else {
    await firstLevel(true);
    if (off() || way.value.at(-1)?.id !== targetId) return;
    if (keepEdit()) return;
    const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
    if (focusLost) setFocus(null);
    stepUpFromGone(
      { place: "atoms", id: null },
      gonePaths,
      focusLost ? FOCUS_GONE : VIEW_GONE,
      fallbackWay,
      focusLost ? { clearFocus: true } : undefined,
    );
  }
}

export function refreshWay(who: string): void {
  scheduleRefresh("way", () => runWayRefresh(who));
}

/** LV7, SH13, SH16: what keeps an open app's frame and a consent sheet up to date, loaded when one is open (SH4). */
let withApps: typeof import("./live-sync-apps") | null = null;
const apps_ = () => import("./live-sync-apps").then(module => (withApps = module));

/** SH4: lazily loads `asks-more.ts` for passive asks refreshes; stays quiet on chunk errors or user switch/sign-out. */
export function refreshAsksPassiveLazy(
  who: string,
  loader: () => Promise<Pick<typeof import("./asks-more"), "refreshAsksPassive">> = () => import("./asks-more"),
): Promise<void> {
  return loader().then(
    m => {
      if (me.value?.id !== who) return;
      return m.refreshAsksPassive(who);
    },
    () => undefined,
  );
}

function scheduleAsksRefresh(who: string): void {
  scheduleRefresh("asks", () => refreshAsksPassiveLazy(who));
}

function handleNotice(ev: LiveNotice): void {
  const who = me.value?.id;
  if (!who) return;
  const reset = ev.kind === "reset";
  const atomsHit = (id: string | undefined) => id !== undefined && (reset || (ev.atoms?.includes(id) ?? false));

  if ((reset || ev.asks) && (place.value !== "home" || asksList.value !== null)) {
    scheduleAsksRefresh(who);
  }

  if (reset || ev.apps) {
    refreshApps(who);
  }

  if (opened.value !== null) {
    const hitSelf = reset || atomsHit(opened.value.atom.id);
    const hitAtom = hitSelf || way.value.some(a => atomsHit(a.id));
    const hitApps = reset || Boolean(ev.apps);
    if (hitAtom || hitApps) void apps_().then(module => module.refreshOpened(who, hitAtom, hitApps, hitSelf));
  }
  if (place.value === "atoms" && (opened.value === null || opened.value.embedded === true)) {
    if (reset || ev.roots) refreshRoots(who);
    if (way.value.length > 0 && (reset || way.value.some(a => atomsHit(a.id)))) {
      refreshWay(who);
    }
  }

  if (asking.value !== null) {
    if (reset || ev.apps || atomsHit(asking.value.atom.id) || atomsHit(asking.value.parent?.id)) {
      void apps_().then(module => module.refreshConsent(who));
    }
  }
}

/** Registers the global live-notice handler once (idempotent). */
export function startLiveSync(): void {
  if (unsubscribe !== null) return;
  unsubscribe = onLiveNotice(handleNotice);
  unsubReconnect = onLiveReconnect(reconnect => {
    if (!reconnect) return;
    const who = me.value?.id;
    if (who && (place.value !== "home" || asksList.value !== null)) scheduleAsksRefresh(who);
  });
  disposeEditEffect = effect(() => {
    const o = opened.value;
    if (o?.embedded === true && o.mode === "edit") return;
    if (!pendingWayAfterEdit) return;
    pendingWayAfterEdit = false;
    const who = untracked(() => me.value?.id);
    if (who && untracked(() => place.value) === "atoms") void runWayRefresh(who);
  });
}

/** Detaches the global live-notice handler on sign-out. */
export function stopLiveSync(): void {
  pendingWayAfterEdit = false;
  if (disposeEditEffect !== null) {
    disposeEditEffect();
    disposeEditEffect = null;
  }
  withApps?.forgetOpened();
  if (unsubscribe !== null) {
    unsubscribe();
    unsubscribe = null;
  }
  if (unsubReconnect !== null) {
    unsubReconnect();
    unsubReconnect = null;
  }
}

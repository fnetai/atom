// LV6, LV7 (the-live-updates.md): global shell reactions to live invalidation notices — keeping
// `apps`, Atoms' first level and `way`, an open app frame, and an open consent sheet up to date
// quietly in place (or stepping up calmly when what is viewed disappears or loses access).

import { effect, signal, untracked } from "@preact/signals";
import { addressOf, replacePath, syncDocumentTitle } from "./address";
import { reconcileFocusForWay, stepUpFromGone, wayTo } from "./address-routes";
import { api } from "./api";
import { asksList } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { focusOn, setFocus } from "./focus";
import { focusViewTitle, onLiveNotice, onLiveReconnect, sameAtom, scheduleRefresh, type LiveNotice } from "./live";
import { apps, asking, currentVisit, deletedWhileEditing, editFrameActive, me, notice, opened, place, seeking, syncSpareWithAppsIfLoaded, way, type App, type AtomSeen } from "./state";
import { VIEW_GONE } from "./common-words";
import { FOCUS_GONE } from "./words";

let unsubscribe: (() => void) | null = null;
let unsubReconnect: (() => void) | null = null;
let disposeEditEffect: (() => void) | null = null;
const pendingWayAfterEdit = signal<string | null>(null);
const pendingWayWhileSeeking = signal(false);
let wayRunning = false;
let wayQueuedWho: string | null = null;
let wayRunGen = 0;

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

/** Schedules a passive way re-check once avioos is reachable again (for example after an unreachable ancestor lookup). */
export function rememberPendingWayRetry(targetId: string): void {
  pendingWayAfterEdit.value = targetId;
}

/** Ends Focus with `FOCUS_GONE` when the surviving way drops the focused folder, else steps up with `VIEW_GONE` (LV7). */
export function stepUpFromGoneWithFocus(
  target: { place: "atoms"; id: string | null },
  gonePaths: readonly string[],
  nextWay: AtomSeen[],
): void {
  const activeFocus = focusOn.value;
  const focusLost = activeFocus !== null && !nextWay.some(a => a.id === activeFocus.id);
  if (focusLost) setFocus(null);
  stepUpFromGone(
    target,
    gonePaths,
    focusLost ? FOCUS_GONE : VIEW_GONE,
    nextWay,
    focusLost ? { clearFocus: true } : undefined,
  );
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

/**
 * LV7: resolves the nearest surviving readable ancestor from `ancestors` and steps up cleanly,
 * recording skipped dead ancestors in `gone` and honoring Focus and `"unreachable"` fallback.
 */
export async function stepUpToNearestSurviving(
  ancestors: readonly AtomSeen[],
  who: string,
  visit: number,
  initialGone: readonly string[],
  expectedTailId?: string | null,
): Promise<void> {
  const stale = () =>
    me.value?.id !== who ||
    currentVisit() !== visit ||
    (expectedTailId !== undefined && (way.value.at(-1)?.id ?? null) !== expectedTailId);
  if (stale()) return;
  const res = await nearestSurviving(ancestors, who);
  if (stale()) return;
  if (res === "unreachable") {
    const activeFocus = focusOn.value;
    const focusIdx = activeFocus !== null ? ancestors.findIndex(a => a.id === activeFocus.id) : -1;
    if (focusIdx >= 0 && activeFocus !== null) {
      stepUpFromGone({ place: "atoms", id: activeFocus.id }, initialGone, VIEW_GONE, ancestors.slice(0, focusIdx + 1));
      rememberPendingWayRetry(activeFocus.id);
    } else {
      const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
      stepUpFromGone({ place: "atoms", id: null }, initialGone, VIEW_GONE, fallbackWay);
    }
    return;
  }
  const gonePaths = [...initialGone, ...res.deadIds.map(id => addressOf({ place: "atoms", id }))];
  if (res.found !== null) {
    stepUpFromGoneWithFocus({ place: "atoms", id: res.found.at(-1)!.id }, gonePaths, res.found);
  } else {
    await firstLevel(true);
    if (stale()) return;
    const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
    stepUpFromGoneWithFocus({ place: "atoms", id: null }, gonePaths, fallbackWay);
  }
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
  if (wayRunning) {
    wayQueuedWho = who;
    return;
  }
  const gen = wayRunGen;
  wayRunning = true;
  try {
    await runWayRefreshOnce(who);
  } finally {
    if (gen === wayRunGen) {
      wayRunning = false;
      const queued = wayQueuedWho;
      wayQueuedWho = null;
      if (queued !== null && me.value?.id === queued) void runWayRefresh(queued);
    }
  }
}

async function runWayRefreshOnce(who: string): Promise<void> {
  const off = () => me.value?.id !== who || place.value !== "atoms" || (opened.value !== null && !opened.value.embedded);
  if (off()) return;
  if (seeking.value) {
    pendingWayWhileSeeking.value = true;
    return;
  }
  const prevWay = way.value;
  const target = prevWay.at(-1);
  if (target === undefined) return;
  const targetId = target.id;
  const visit = currentVisit();
  const stale = () => {
    if (off()) return true;
    // Paired with `needSeek` in `src/shell/address.ts`: known-way steps leave `seeking` false so
    // `atoms-store` keeps unwatched listings, and this visit check re-queues overtaken refreshes.
    if (seeking.value || currentVisit() !== visit) {
      pendingWayWhileSeeking.value = true;
      return true;
    }
    return way.value.at(-1)?.id !== targetId;
  };
  const keepEdit = () => {
    const o = opened.value;
    const editingShown = o?.embedded === true && o.mode === "edit";
    if (!editingShown && !editFrameActive.value) return false;
    if (editingShown) deletedWhileEditing.value = o.atom.id;
    pendingWayAfterEdit.value = targetId;
    return true;
  };
  const gonePath = addressOf({ place: "atoms", id: targetId });
  const found = await wayTo(targetId, true);
  if (stale()) return;
  if (found === "unreachable") return;
  if (found !== null) {
    const pending = pendingWayAfterEdit.value;
    if (pending !== null && (pending === targetId || found.some(a => a.id === pending))) {
      pendingWayAfterEdit.value = null;
    }
    const merged = mergeWay(way.value, found);
    if (merged !== way.value) way.value = merged;
    reconcileFocusForWay(found);
    syncDocumentTitle();
    return;
  }
  // LV7: never close an active or retiring editing frame when its folder or atom disappeared remotely.
  if (keepEdit()) return;
  // Atom removed, lost access, or moved under an unreadable ancestor (SC2, LV7): step up to nearest surviving readable parent.
  const res = await nearestSurviving(prevWay.slice(0, -1), who);
  if (stale()) return;
  if (res === "unreachable") return;
  if (keepEdit()) return;
  const gonePaths = [gonePath, ...res.deadIds.map(id => addressOf({ place: "atoms", id }))];
  if (res.found !== null) {
    if (pendingWayAfterEdit.value === targetId) pendingWayAfterEdit.value = null;
    const parent = res.found.at(-1)!;
    stepUpFromGoneWithFocus({ place: "atoms", id: parent.id }, gonePaths, res.found);
  } else {
    const lv = await firstLevel(true);
    if (stale() || lv === "unreachable") return;
    if (keepEdit()) return;
    if (pendingWayAfterEdit.value === targetId) pendingWayAfterEdit.value = null;
    const fallbackWay = mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
    stepUpFromGoneWithFocus({ place: "atoms", id: null }, gonePaths, fallbackWay);
  }
}

function retryPendingWay(who: string | undefined, immediate = false): void {
  const afterEdit = pendingWayAfterEdit.value;
  const afterSeek = pendingWayWhileSeeking.value;
  if (afterEdit === null && !afterSeek) return;
  if (seeking.value) return;
  if (place.value !== "atoms" || (opened.value !== null && !opened.value.embedded)) {
    pendingWayWhileSeeking.value = false;
    return;
  }
  if (afterEdit !== null && !way.value.some(a => a.id === afterEdit)) {
    pendingWayAfterEdit.value = null;
    if (!afterSeek) return;
  }
  if (!who) return;
  if (afterSeek) {
    pendingWayWhileSeeking.value = false;
    if (way.value.length > 0) {
      if (immediate) void runWayRefresh(who);
      else refreshWay(who);
    }
    return;
  }
  if (pendingWayAfterEdit.value !== null && !(opened.value?.embedded === true && opened.value.mode === "edit") && !editFrameActive.value) {
    if (immediate) void runWayRefresh(who);
    else refreshWay(who);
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

export function handleNotice(ev: LiveNotice): void {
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
    } else if (pendingWayAfterEdit.value !== null) {
      retryPendingWay(who);
    }
  }

  if (asking.value !== null) {
    if (reset || ev.apps || atomsHit(asking.value.atom.id) || atomsHit(asking.value.parent?.id)) {
      void apps_().then(module => module.refreshConsent(who));
    }
  }
}

export function handleReconnect(reconnect: boolean): void {
  if (!reconnect) return;
  const who = me.value?.id;
  if (who && (place.value !== "home" || asksList.value !== null)) scheduleAsksRefresh(who);
  retryPendingWay(who);
}

/** Registers the global live-notice handler once (idempotent). */
export function startLiveSync(): void {
  if (unsubscribe !== null) return;
  unsubscribe = onLiveNotice(handleNotice);
  unsubReconnect = onLiveReconnect(handleReconnect);
  disposeEditEffect = effect(() => {
    void pendingWayAfterEdit.value;
    void pendingWayWhileSeeking.value;
    void opened.value;
    void editFrameActive.value;
    void seeking.value;
    void place.value;
    void way.value;
    retryPendingWay(untracked(() => me.value?.id), true);
  });
}

/** Detaches the global live-notice handler on sign-out. */
export function stopLiveSync(): void {
  pendingWayAfterEdit.value = null;
  pendingWayWhileSeeking.value = false;
  wayRunGen++;
  wayRunning = false;
  wayQueuedWho = null;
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

// SH4, SH22, SC3: lazy loader and lightweight bridge for `opening.ts`, `opening-owner.ts`, and
// `frame-host.ts` so browsing `/atoms` never pulls the 37 KiB opener/iframe host into Atoms'
// initial route chunk. Modeled directly on `loadChangingActions` / `prefetchChangingActions`.

import { onSignOutClean } from "./announce";
import { classifyChunkFailure, updateReloadNeeded } from "./stale-build";
import { me, registerFrameHooks, type App, type AtomSeen, type Opened, type OpenMode } from "./state";
import type { OpenInResult, OpeningStoreHooks } from "./opening";
import { shouldHideDrawnFrame, type OpeningPaneState } from "./opening-pane";
import { said } from "./words";

export { shouldHideDrawnFrame };

/** Hidden retiring grace window for editing frames so a last blur draft can flush. */
export const RETIRE_MS = 1_000;

/** UX11: delay before showing the waiting sign while the opener chunk loads cold. */
export const COLD_WAIT_MS = 100;

const OPENING_FAILED_MESSAGE = "Something didn’t load. Try again.";
const IDLE_PANE: OpeningPaneState = { kind: "idle" };
const EMPTY_APPS = new Map<string, App>();

export type OpeningBundle = {
  opening: {
    registerOpeningStoreHooks: (hooks: OpeningStoreHooks) => void;
    setOpeningView: (showingContent: boolean) => void;
    chooseOpeningAtom: (atomId: string | null) => void;
    adoptColdPane: (pane: OpeningPaneState, atoms: ReadonlyMap<string, AtomSeen>) => void;
    noteSeekingLoading: (shown: boolean) => void;
    notifyOpeningFrameInteracted: () => void;
    cancelOpenings: () => void;
    closeOpened: () => void;
    showNonFileOpening: (atom: AtomSeen, paneKind: "folder" | "no-app") => void;
    requestWalkOpening: (atom: AtomSeen, immediate: boolean, keepReopenNotice?: boolean, waitedMs?: number) => void;
    requestExplicitOpening: (
      atom: AtomSeen,
      mode: OpenMode,
      explicitApp?: App,
      consent?: string,
      initialCaret?: "end",
      waitedMs?: number,
    ) => Promise<string | null>;
    requestLiveReloadOpening: (
      app: App,
      atom: AtomSeen,
      preserveOpenedAt: number,
      still: () => boolean,
    ) => Promise<boolean>;
    clearAppsTypeCache: () => void;
    resolveAppsForAtom: (atom: AtomSeen) => Promise<App[] | "gone" | { failed: string }>;
    openIn: (app: App, atom: AtomSeen, consent?: string, mode?: OpenMode) => Promise<OpenInResult>;
  };
  frameHost: {
    setShownHidden: (hidden: boolean) => void;
    requestFocusEditFrame: (atomId: string, origin?: Element | null) => void;
    focusShownWikiLink: () => void;
    mountOpened: (opened: Opened, host: HTMLElement) => void;
    detachBox: (host: HTMLElement) => void;
  };
};

export type OpeningLoadResult =
  | OpeningBundle
  | { signedOut: true }
  | { updated: true }
  | { failed: { text: string; retry: true } };

export interface OpeningPress {
  readonly who: string | null;
  readonly signOutGen: number;
  readonly openGen: number;
  still(): boolean;
}

let loaded: OpeningBundle | null = null;
let loadPromise: Promise<OpeningBundle> | null = null;
let testLoaderOverride: (() => Promise<OpeningBundle>) | null = null;
let registeredForBundle: OpeningBundle | null = null;
let prefetchScheduled = false;
let signOutGen = 0;
let openGen = 0;

let pendingStoreHooks: OpeningStoreHooks | null = null;
let pendingView: boolean | null = null;
let pendingChosenId: string | null | undefined = undefined;
let pendingSeekLoading: boolean | null = null;
let pendingEditFocus: { atomId: string; origin: Element | null } | null = null;

// Single cold pane owned while the opener chunk is unloaded (`idle`, `waiting` after 100 ms,
// `folder`, `no-app`, `failed`). Handed to `opening-owner.ts` via `adopt-pane` once loaded,
// followed immediately by any queued cold opening events in FIFO order so `reduceOpening`
// remains the single place that decides precedence, holds, and replays.
type ColdOpeningEvent =
  | {
      kind: "walk";
      atom: AtomSeen;
      immediate: boolean;
      keepReopenNotice: boolean;
      startedAt: number;
    }
  | {
      kind: "explicit";
      atom: AtomSeen;
      mode: OpenMode;
      explicitApp?: App;
      consent?: string;
      initialCaret?: "end";
      startedAt: number;
      resolve: (err: string | null) => void;
    }
  | {
      kind: "open-in";
      app: App;
      atom: AtomSeen;
      consent?: string;
      mode: OpenMode;
      resolve: (res: OpenInResult) => void;
    };

interface ColdLoadAttempt {
  readonly press: OpeningPress;
  joinedPressAtom: AtomSeen | null;
  joinedShowWaiting: boolean;
}

let coldPane: OpeningPaneState = IDLE_PANE;
const coldAtoms = new Map<string, AtomSeen>();
let coldWaitTimer: ReturnType<typeof setTimeout> | null = null;
let coldWaitAtomId: string | null = null;
let coldQueue: ColdOpeningEvent[] = [];
let activeColdAttempt: ColdLoadAttempt | null = null;

function sameColdPane(a: OpeningPaneState, b: OpeningPaneState): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "idle":
      return true;
    case "waiting":
      return b.kind === "waiting" && a.atomId === b.atomId;
    case "folder":
      return b.kind === "folder" && a.atomId === b.atomId;
    case "no-app":
      return b.kind === "no-app" && a.atomId === b.atomId;
    case "failed":
      return b.kind === "failed" && a.atomId === b.atomId && a.message === b.message && a.mode === b.mode && a.caret === b.caret && a.appId === b.appId;
    default:
      return false;
  }
}

function clearColdWaitTimer(): void {
  if (coldWaitTimer !== null) {
    clearTimeout(coldWaitTimer);
    coldWaitTimer = null;
  }
  coldWaitAtomId = null;
}

function setColdPane(next: OpeningPaneState, atom?: AtomSeen): void {
  if (next.kind === "idle") {
    coldAtoms.clear();
  } else if (atom !== undefined) {
    coldAtoms.set(atom.id, atom);
  }
  if (sameColdPane(coldPane, next)) return;
  coldPane = next;
  pendingStoreHooks?.onPane(next, new Map(coldAtoms), EMPTY_APPS);
}

function hasColdFor(atomId: string): boolean {
  return coldQueue.some(ev => ev.atom.id === atomId);
}

function settleColdQueue(outcome: "cancelled" | "updated" | { failed: string }): void {
  const queued = coldQueue.splice(0);
  if (queued.length === 0) return;
  for (const ev of queued) {
    if (ev.kind === "explicit") {
      ev.resolve(typeof outcome === "object" ? outcome.failed : null);
    } else if (ev.kind === "open-in") {
      ev.resolve(typeof outcome === "object" ? { kind: "failed", message: outcome.failed } : { kind: "replaced" });
    }
  }
}

function flushColdQueue(bundle: OpeningBundle): void {
  const queued = coldQueue.splice(0);
  if (queued.length === 0) return;
  clearColdWaitTimer();
  const now = Date.now();
  for (const ev of queued) {
    if (ev.kind === "walk") {
      bundle.opening.requestWalkOpening(ev.atom, ev.immediate, ev.keepReopenNotice, Math.max(0, now - ev.startedAt));
    } else if (ev.kind === "explicit") {
      void bundle.opening
        .requestExplicitOpening(ev.atom, ev.mode, ev.explicitApp, ev.consent, ev.initialCaret, Math.max(0, now - ev.startedAt))
        .then(ev.resolve);
    } else {
      void bundle.opening.openIn(ev.app, ev.atom, ev.consent, ev.mode).then(ev.resolve);
    }
  }
}

function noteJoinedColdPress(atom: AtomSeen, showWaiting: boolean): void {
  if (activeColdAttempt !== null) {
    activeColdAttempt.joinedPressAtom = atom;
    activeColdAttempt.joinedShowWaiting = activeColdAttempt.joinedShowWaiting || showWaiting;
  }
  if (showWaiting && coldPane.kind === "failed") {
    clearColdWaitTimer();
    setColdPane({ kind: "waiting", atomId: atom.id }, atom);
  }
}

function resetColdPaneState(): void {
  clearColdWaitTimer();
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  coldPane = IDLE_PANE;
  coldAtoms.clear();
}

function cancelColdOpenings(): void {
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
}

registerFrameHooks({
  cancelColdOpenings,
  hasColdPendingEditFocus: () => pendingEditFocus !== null,
  adoptColdPendingEditOrigin: el => {
    if (pendingEditFocus !== null) pendingEditFocus = { ...pendingEditFocus, origin: el };
  },
});

function startColdWaitTimer(atom: AtomSeen, press: OpeningPress): void {
  clearColdWaitTimer();
  coldWaitAtomId = atom.id;
  coldWaitTimer = setTimeout(() => {
    coldWaitTimer = null;
    coldWaitAtomId = null;
    if (!press.still()) return;
    setColdPane({ kind: "waiting", atomId: atom.id }, atom);
  }, COLD_WAIT_MS);
}

function clearPendingState(): void {
  pendingView = null;
  pendingChosenId = undefined;
  pendingSeekLoading = null;
  pendingEditFocus = null;
}

function captureOpeningPress(checkOpenGen = true): OpeningPress {
  const who = me.value?.id ?? null;
  const sg = signOutGen;
  const og = openGen;
  return {
    who,
    signOutGen: sg,
    openGen: og,
    still: () => who !== null && sg === signOutGen && (!checkOpenGen || og === openGen) && (me.value?.id ?? null) === who,
  };
}

function syncPendingInto(bundle: OpeningBundle, handOffColdPane: boolean): void {
  if (pendingStoreHooks !== null && registeredForBundle !== bundle) {
    bundle.opening.registerOpeningStoreHooks(pendingStoreHooks);
    registeredForBundle = bundle;
  }
  if (pendingView !== null) {
    bundle.opening.setOpeningView(pendingView);
    pendingView = null;
  }
  if (pendingChosenId !== undefined) {
    bundle.opening.chooseOpeningAtom(pendingChosenId);
    pendingChosenId = undefined;
  }
  if (handOffColdPane && coldPane.kind !== "idle") {
    const adopted = coldPane;
    const atoms = new Map(coldAtoms);
    coldPane = IDLE_PANE;
    coldAtoms.clear();
    bundle.opening.adoptColdPane(adopted, atoms);
  }
  if (pendingSeekLoading !== null) {
    bundle.opening.noteSeekingLoading(pendingSeekLoading);
    pendingSeekLoading = null;
  }
  if (pendingEditFocus !== null) {
    bundle.frameHost.requestFocusEditFrame(pendingEditFocus.atomId, pendingEditFocus.origin);
    pendingEditFocus = null;
  }
  if (handOffColdPane) {
    flushColdQueue(bundle);
  }
}

function driveColdLoad(press: OpeningPress): void {
  const attempt: ColdLoadAttempt = { press, joinedPressAtom: null, joinedShowWaiting: false };
  activeColdAttempt = attempt;
  void loadOpening({
    press,
    onRetry: () => {
      // `loadOpening` already retried this attempt once on its own; clear any press that joined before that retry.
      attempt.joinedPressAtom = null;
      attempt.joinedShowWaiting = false;
    },
  }).then(res => {
    if (activeColdAttempt === attempt) activeColdAttempt = null;
    if (!press.still()) return;
    if ("opening" in res) {
      syncPendingInto(res, true);
      return;
    }
    clearColdWaitTimer();
    if ("failed" in res) {
      if (attempt.joinedPressAtom !== null && coldQueue.length > 0) {
        if (attempt.joinedShowWaiting) {
          setColdPane({ kind: "waiting", atomId: attempt.joinedPressAtom.id }, attempt.joinedPressAtom);
        }
        driveColdLoad(press);
        return;
      }
      let failAtom: AtomSeen | undefined;
      let failMode: OpenMode | undefined;
      let failCaret: "end" | undefined;
      let failAppId: string | undefined;
      for (let i = coldQueue.length - 1; i >= 0; i--) {
        const ev = coldQueue[i]!;
        if (ev.kind === "walk" || ev.kind === "explicit") {
          failAtom = ev.atom;
          if (ev.kind === "explicit") {
            failMode = ev.mode;
            failCaret = ev.initialCaret;
            failAppId = ev.explicitApp?.id;
          }
          break;
        }
      }
      if (failAtom === undefined && coldPane.kind === "waiting") {
        failAtom = coldAtoms.get(coldPane.atomId);
      }
      settleColdQueue({ failed: res.failed.text });
      if (failAtom !== undefined) {
        pendingEditFocus = null;
        setColdPane(
          {
            kind: "failed",
            atomId: failAtom.id,
            message: res.failed.text,
            ...(failMode === "edit"
              ? { mode: "edit", ...(failCaret !== undefined ? { caret: failCaret } : {}), ...(failAppId !== undefined ? { appId: failAppId } : {}) }
              : {}),
          },
          failAtom,
        );
      }
      return;
    }
    settleColdQueue("signedOut" in res ? "cancelled" : "updated");
    if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
  });
}

function ensureOpeningPromise(
  loader: () => Promise<OpeningBundle> = testLoaderOverride ??
    (() => Promise.all([import("./opening"), import("./frame-host")]).then(([opening, frameHost]) => ({ opening, frameHost }))),
): { promise: Promise<OpeningBundle>; joined: boolean } {
  if (loaded !== null) return { promise: Promise.resolve(loaded), joined: false };
  if (loadPromise !== null) return { promise: loadPromise, joined: true };
  const created = loader().then(
    bundle => {
      if (loadPromise === created) {
        loaded = bundle;
        if (pendingStoreHooks !== null && registeredForBundle !== bundle) {
          bundle.opening.registerOpeningStoreHooks(pendingStoreHooks);
          registeredForBundle = bundle;
        }
      }
      return bundle;
    },
    err => {
      if (loadPromise === created) loadPromise = null;
      throw err;
    },
  );
  loadPromise = created;
  return { promise: created, joined: false };
}

/** Loads `opening.ts` and `frame-host.ts`, classifying failures via SH22 and discarding late results after sign-out. */
export async function loadOpening(opts?: {
  silent?: boolean;
  press?: OpeningPress;
  loader?: () => Promise<OpeningBundle>;
  classify?: typeof classifyChunkFailure;
  onRetry?: () => void;
}): Promise<OpeningLoadResult> {
  const press = opts?.press ?? captureOpeningPress(false);
  const stillSame = (): boolean => press.who !== null && press.signOutGen === signOutGen && (me.value?.id ?? null) === press.who;
  if (!stillSame()) return { signedOut: true };
  if (loaded !== null) {
    // Never adopt `waiting` during a silent/background load when `opening-owner.current` is null.
    syncPendingInto(loaded, coldPane.kind !== "waiting");
    return loaded;
  }
  const silent = opts?.silent === true;
  const runAttempt = async (allowRetry: boolean): Promise<OpeningLoadResult> => {
    const { promise, joined } = ensureOpeningPromise(opts?.loader);
    try {
      const bundle = await promise;
      if (!stillSame()) return { signedOut: true };
      syncPendingInto(bundle, coldPane.kind !== "waiting");
      return bundle;
    } catch {
      if (!stillSame()) return { signedOut: true };
      // A non-silent press that joined an attempt started before it retries once on its own so a dying
      // prefetch or earlier failure never swallows the user's press. No loop: only that attempt reports.
      if (!silent && joined && allowRetry) {
        opts?.onRetry?.();
        return runAttempt(false);
      }
      if (silent) return { failed: { text: OPENING_FAILED_MESSAGE, retry: true } };
      const kind = await (opts?.classify ?? classifyChunkFailure)();
      if (!stillSame()) return { signedOut: true };
      if (kind === "updated") {
        updateReloadNeeded.value = true;
        return { updated: true };
      }
      if (kind === "signed_out") return { signedOut: true };
      if (kind === "offline") return { failed: { text: said("network.failed"), retry: true } };
      return { failed: { text: OPENING_FAILED_MESSAGE, retry: true } };
    }
  };
  return runAttempt(true);
}

/** Prefetches the opener/frame-host chunk when the browser is idle after Atoms draws so opening feels instant. */
export function prefetchOpening(): void {
  if (loaded !== null || prefetchScheduled || typeof window === "undefined") return;
  prefetchScheduled = true;
  const run = () => {
    void loadOpening({ silent: true });
  };
  if ("requestIdleCallback" in window && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 2_000 });
  } else {
    setTimeout(run, 150);
  }
}

/**
 * Hands over immediately when `opening.ts` is evaluated directly by another chunk (e.g.
 * `app-view.tsx`, `atoms-phone.tsx`, `inspector.tsx`, `consent.tsx`, or tests), so there is
 * never a cold bridge beside a live owner.
 */
export function attachLoadedOpening(bundle: OpeningBundle): void {
  if (loaded !== null) return;
  loaded = bundle;
  loadPromise = Promise.resolve(bundle);
  syncPendingInto(bundle, coldPane.kind !== "waiting");
}

export function registerOpeningStoreHooks(hooks: OpeningStoreHooks): void {
  pendingStoreHooks = hooks;
  registeredForBundle = null;
  if (loaded !== null) {
    loaded.opening.registerOpeningStoreHooks(hooks);
    registeredForBundle = loaded;
  }
}

export function setOpeningView(showingContent: boolean): void {
  if (loaded !== null) {
    if (!showingContent && coldQueue.length > 0) cancelColdOpenings();
    loaded.opening.setOpeningView(showingContent);
    return;
  }
  pendingView = showingContent;
  if (!showingContent) {
    cancelColdOpenings();
    setColdPane(IDLE_PANE);
  }
}

function settleOtherColdEvents(atomId: string): void {
  const kept: ColdOpeningEvent[] = [];
  for (const ev of coldQueue) {
    if (ev.atom.id === atomId) {
      kept.push(ev);
    } else if (ev.kind === "explicit") {
      ev.resolve(null);
    } else if (ev.kind === "open-in") {
      ev.resolve({ kind: "replaced" });
    }
  }
  coldQueue = kept;
  if (coldQueue.length === 0) {
    clearColdWaitTimer();
    if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
  }
}

export function chooseOpeningAtom(atomId: string | null): void {
  if (loaded !== null) {
    if (coldQueue.length > 0) {
      if (atomId === null) cancelColdOpenings();
      else settleOtherColdEvents(atomId);
    }
    loaded.opening.chooseOpeningAtom(atomId);
    return;
  }
  pendingChosenId = atomId;
  if (atomId === null) {
    cancelColdOpenings();
    return;
  }
  if (coldQueue.length > 0) {
    if (!hasColdFor(atomId)) cancelColdOpenings();
    else settleOtherColdEvents(atomId);
  }
  const stalePane = (coldPane.kind === "waiting" || coldPane.kind === "failed") && coldPane.atomId !== atomId;
  const staleTimer = coldWaitTimer !== null && coldWaitAtomId !== atomId;
  const needsTimer = coldQueue.length > 0 && coldWaitTimer === null && coldPane.kind === "idle";
  if (stalePane || staleTimer || needsTimer) {
    clearColdWaitTimer();
    if (stalePane) setColdPane(IDLE_PANE);
    const next = coldQueue[0];
    if (next !== undefined) startColdWaitTimer(next.atom, captureOpeningPress(true));
  }
}

export function notifyOpeningFrameInteracted(): void {
  loaded?.opening.notifyOpeningFrameInteracted();
}

export function noteSeekingLoading(shown: boolean): void {
  if (loaded !== null) loaded.opening.noteSeekingLoading(shown);
  else pendingSeekLoading = shown;
}

export function setShownHidden(hidden: boolean): void {
  loaded?.frameHost.setShownHidden(hidden);
}

export function requestFocusEditFrame(atomId: string, origin?: Element | null): void {
  if (loaded !== null) loaded.frameHost.requestFocusEditFrame(atomId, origin);
  else pendingEditFocus = { atomId, origin: origin !== undefined ? origin : (typeof document !== "undefined" ? document.activeElement : null) };
}

export function focusShownWikiLink(): void {
  loaded?.frameHost.focusShownWikiLink();
}

export function clearAppsTypeCache(): void {
  loaded?.opening.clearAppsTypeCache();
}

export function mountOpened(opened: Opened, host: HTMLElement): void {
  loaded?.frameHost.mountOpened(opened, host);
}

export function detachBox(host: HTMLElement): void {
  loaded?.frameHost.detachBox(host);
}

export function resolveAppsForAtom(atom: AtomSeen): Promise<App[] | "gone" | { failed: string }> {
  if (loaded !== null) return loaded.opening.resolveAppsForAtom(atom);
  const press = captureOpeningPress(false);
  return loadOpening({ press }).then(res => {
    if (!press.still()) return [];
    if ("opening" in res) return res.opening.resolveAppsForAtom(atom);
    if ("failed" in res) return { failed: res.failed.text };
    return [];
  });
}

export function openIn(app: App, atom: AtomSeen, consent?: string, mode: OpenMode = "read"): Promise<OpenInResult> {
  if (loaded !== null) {
    syncPendingInto(loaded, true);
    return loaded.opening.openIn(app, atom, consent, mode);
  }
  if (me.value === null) return Promise.resolve({ kind: "replaced" });
  return new Promise<OpenInResult>(resolve => {
    const keepStanding = coldQueue.length > 0 && hasColdFor(atom.id);
    if (!keepStanding) {
      openGen++;
      activeColdAttempt = null;
      clearColdWaitTimer();
      settleColdQueue("cancelled");
      if ((coldPane.kind === "waiting" || coldPane.kind === "failed") && coldPane.atomId !== atom.id) {
        setColdPane(IDLE_PANE);
      }
    }
    coldQueue.push({ kind: "open-in", app, atom, consent, mode, resolve });
    if (!keepStanding) {
      driveColdLoad(captureOpeningPress(true));
    } else {
      noteJoinedColdPress(atom, false);
    }
  });
}

export function cancelOpenings(): void {
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (loaded !== null) loaded.opening.cancelOpenings();
  else if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
}

export function closeOpened(): void {
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (loaded !== null) loaded.opening.closeOpened();
  else setColdPane(IDLE_PANE);
}

export function showNonFileOpening(atom: AtomSeen, paneKind: "folder" | "no-app"): void {
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (loaded !== null) {
    loaded.opening.showNonFileOpening(atom, paneKind);
  } else {
    setColdPane({ kind: paneKind, atomId: atom.id }, atom);
  }
}

export function requestWalkOpening(atom: AtomSeen, immediate: boolean, keepReopenNotice = false): void {
  if (loaded !== null) {
    syncPendingInto(loaded, true);
    loaded.opening.requestWalkOpening(atom, immediate, keepReopenNotice);
    return;
  }
  // Repeated walk alone for the same atom: merge `immediate` / `keepReopenNotice` without restarting the wait timer.
  if (coldQueue.length === 1 && coldQueue[0]!.kind === "walk" && coldQueue[0]!.atom.id === atom.id) {
    coldQueue[0]!.immediate = coldQueue[0]!.immediate || immediate;
    coldQueue[0]!.keepReopenNotice = coldQueue[0]!.keepReopenNotice || keepReopenNotice;
    if (immediate) noteJoinedColdPress(atom, true);
    return;
  }
  // Standing event already queued for this atom (e.g. `open-in` or `explicit`): append in FIFO order
  // so `reduceOpening` holds and replays it instead of letting the walk kill the user's press.
  if (coldQueue.length > 0 && hasColdFor(atom.id)) {
    coldQueue.push({ kind: "walk", atom, immediate, keepReopenNotice, startedAt: Date.now() });
    if (immediate) noteJoinedColdPress(atom, true);
    if (coldWaitTimer === null && !(coldPane.kind === "waiting" && coldPane.atomId === atom.id)) {
      startColdWaitTimer(atom, captureOpeningPress(true));
    }
    return;
  }
  if (pendingChosenId !== undefined && pendingChosenId !== atom.id) return;
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  if ((coldPane.kind === "waiting" || coldPane.kind === "failed") && coldPane.atomId !== atom.id) {
    setColdPane(IDLE_PANE);
  }
  const press = captureOpeningPress(true);
  coldQueue.push({ kind: "walk", atom, immediate, keepReopenNotice, startedAt: Date.now() });
  startColdWaitTimer(atom, press);
  driveColdLoad(press);
}

export function requestExplicitOpening(
  atom: AtomSeen,
  mode: OpenMode,
  explicitApp?: App,
  consent?: string,
  initialCaret?: "end",
): Promise<string | null> {
  if (loaded !== null) {
    syncPendingInto(loaded, true);
    return loaded.opening.requestExplicitOpening(atom, mode, explicitApp, consent, initialCaret);
  }
  if (me.value === null) return Promise.resolve(null);
  return new Promise<string | null>(resolve => {
    const keepStanding = coldQueue.length > 0 && hasColdFor(atom.id);
    if (!keepStanding) {
      openGen++;
      activeColdAttempt = null;
      settleColdQueue("cancelled");
      if ((coldPane.kind === "waiting" || coldPane.kind === "failed") && coldPane.atomId !== atom.id) {
        setColdPane(IDLE_PANE);
      }
    }
    const press = captureOpeningPress(true);
    coldQueue.push({ kind: "explicit", atom, mode, explicitApp, consent, initialCaret, startedAt: Date.now(), resolve });
    if (!keepStanding) {
      startColdWaitTimer(atom, press);
      driveColdLoad(press);
    } else {
      noteJoinedColdPress(atom, true);
      if (coldWaitTimer === null && !(coldPane.kind === "waiting" && coldPane.atomId === atom.id)) {
        startColdWaitTimer(atom, press);
      }
    }
  });
}

export function requestLiveReloadOpening(
  app: App,
  atom: AtomSeen,
  preserveOpenedAt: number,
  still: () => boolean,
): Promise<boolean> {
  if (loaded !== null) {
    syncPendingInto(loaded, coldPane.kind !== "waiting");
    return loaded.opening.requestLiveReloadOpening(app, atom, preserveOpenedAt, still);
  }
  const press = captureOpeningPress(false);
  return loadOpening({ press, silent: true }).then(res => {
    if (!press.still() || !still()) return false;
    if ("opening" in res) {
      return res.opening.requestLiveReloadOpening(app, atom, preserveOpenedAt, still);
    }
    return false;
  });
}

// SC3: if the opener chunk has never loaded, no frame/opening/keep exists; bump generations and
// drop all pending state so a late chunk after sign-out keeps nothing. Once loaded, `opening.ts`
// and `frame-host.ts` run their own `onSignOutClean` and `registerFrameHooks` teardown handlers.
onSignOutClean(() => {
  signOutGen++;
  openGen++;
  activeColdAttempt = null;
  settleColdQueue("cancelled");
  if (loaded === null) {
    loadPromise = null;
    prefetchScheduled = false;
  }
  clearColdWaitTimer();
  setColdPane(IDLE_PANE);
  clearPendingState();
});

/** Overrides the default dynamic chunk loader in unit tests; cleared by `resetOpeningLoadForTest()`. */
export function setOpeningLoaderForTest(loader: (() => Promise<OpeningBundle>) | null): void {
  testLoaderOverride = loader;
}

/** Resets cached lazy opener loader state for deterministic unit tests. */
export function resetOpeningLoadForTest(): void {
  signOutGen++;
  openGen++;
  loaded = null;
  loadPromise = null;
  testLoaderOverride = null;
  registeredForBundle = null;
  prefetchScheduled = false;
  pendingStoreHooks = null;
  resetColdPaneState();
  clearPendingState();
}

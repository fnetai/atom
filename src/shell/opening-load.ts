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
    requestWalkOpening: (atom: AtomSeen, immediate: boolean, keepReopenNotice?: boolean) => void;
    requestExplicitOpening: (
      atom: AtomSeen,
      mode: OpenMode,
      explicitApp?: App,
      consent?: string,
      initialCaret?: "end",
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
let registeredForBundle: OpeningBundle | null = null;
let prefetchScheduled = false;
let signOutGen = 0;
let openGen = 0;

let pendingStoreHooks: OpeningStoreHooks | null = null;
let pendingView: boolean | null = null;
let pendingChosenId: string | null | undefined = undefined;
let pendingSeekLoading: boolean | null = null;
let pendingEditFocus: { atomId: string; origin?: Element | null } | null = null;

// Single cold pane owned while the opener chunk is unloaded (`idle`, `waiting` after 100 ms,
// `folder`, `no-app`, `failed`). Handed to `opening-owner.ts` via `adopt-pane` once loaded.
let coldPane: OpeningPaneState = IDLE_PANE;
const coldAtoms = new Map<string, AtomSeen>();
let coldWaitTimer: ReturnType<typeof setTimeout> | null = null;
let coldRequest: {
  atomId: string;
  kind: "walk" | "explicit";
  immediate: boolean;
  keepReopenNotice: boolean;
  openGen: number;
} | null = null;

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
      return b.kind === "failed" && a.atomId === b.atomId && a.message === b.message;
    default:
      return false;
  }
}

function clearColdWaitTimer(): void {
  if (coldWaitTimer !== null) {
    clearTimeout(coldWaitTimer);
    coldWaitTimer = null;
  }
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

function resetColdPaneState(): void {
  clearColdWaitTimer();
  coldRequest = null;
  coldPane = IDLE_PANE;
  coldAtoms.clear();
}

function cancelColdOpenings(): void {
  openGen++;
  coldRequest = null;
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
  coldWaitTimer = setTimeout(() => {
    coldWaitTimer = null;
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
}

function ensureOpeningPromise(
  loader: () => Promise<OpeningBundle> = () =>
    Promise.all([import("./opening"), import("./frame-host")]).then(([opening, frameHost]) => ({ opening, frameHost })),
): Promise<OpeningBundle> {
  if (loaded !== null) return Promise.resolve(loaded);
  if (loadPromise === null) {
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
  }
  return loadPromise;
}

/** Loads `opening.ts` and `frame-host.ts`, classifying failures via SH22 and discarding late results after sign-out. */
export async function loadOpening(opts?: {
  silent?: boolean;
  press?: OpeningPress;
  loader?: () => Promise<OpeningBundle>;
  classify?: typeof classifyChunkFailure;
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
  try {
    const bundle = await ensureOpeningPromise(opts?.loader);
    if (!stillSame()) return { signedOut: true };
    syncPendingInto(bundle, coldPane.kind !== "waiting");
    return bundle;
  } catch {
    if (!stillSame()) return { signedOut: true };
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
    if (!showingContent && coldRequest !== null) cancelColdOpenings();
    loaded.opening.setOpeningView(showingContent);
    return;
  }
  pendingView = showingContent;
  if (!showingContent) {
    cancelColdOpenings();
    setColdPane(IDLE_PANE);
  }
}

export function chooseOpeningAtom(atomId: string | null): void {
  if (loaded !== null) {
    if (coldRequest !== null && (atomId === null || coldRequest.atomId !== atomId)) cancelColdOpenings();
    loaded.opening.chooseOpeningAtom(atomId);
    return;
  }
  pendingChosenId = atomId;
  if (
    atomId === null ||
    (coldRequest !== null && coldRequest.atomId !== atomId) ||
    (coldPane.kind === "waiting" && coldPane.atomId !== atomId)
  ) {
    cancelColdOpenings();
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
  else pendingEditFocus = { atomId, origin };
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
    if (coldRequest !== null) cancelColdOpenings();
    clearColdWaitTimer();
    syncPendingInto(loaded, true);
    return loaded.opening.openIn(app, atom, consent, mode);
  }
  openGen++;
  coldRequest = null;
  const press = captureOpeningPress(true);
  return loadOpening({ press }).then(res => {
    if (!press.still()) return { kind: "replaced" };
    if ("opening" in res) {
      syncPendingInto(res, true);
      return res.opening.openIn(app, atom, consent, mode);
    }
    if ("failed" in res) return { kind: "failed", message: res.failed.text };
    return { kind: "replaced" };
  });
}

export function cancelOpenings(): void {
  openGen++;
  coldRequest = null;
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (loaded !== null) loaded.opening.cancelOpenings();
  else if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
}

export function closeOpened(): void {
  openGen++;
  coldRequest = null;
  pendingEditFocus = null;
  clearColdWaitTimer();
  if (loaded !== null) loaded.opening.closeOpened();
  else setColdPane(IDLE_PANE);
}

export function showNonFileOpening(atom: AtomSeen, paneKind: "folder" | "no-app"): void {
  openGen++;
  coldRequest = null;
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
    if (coldRequest !== null && !(coldRequest.kind === "explicit" && coldRequest.atomId === atom.id)) {
      cancelColdOpenings();
    }
    clearColdWaitTimer();
    syncPendingInto(loaded, true);
    loaded.opening.requestWalkOpening(atom, immediate, keepReopenNotice);
    return;
  }
  // Same-atom walk behind a standing cold explicit: keep both in order so the owner's hold rule preserves Edit.
  if (coldRequest !== null && coldRequest.kind === "explicit" && coldRequest.atomId === atom.id) {
    const press = captureOpeningPress(true);
    void loadOpening({ press }).then(res => {
      if (!press.still()) return;
      if ("opening" in res) {
        syncPendingInto(res, true);
        res.opening.requestWalkOpening(atom, immediate, keepReopenNotice);
      }
    });
    return;
  }
  // Repeated walk for the same atom: merge `immediate` / `keepReopenNotice` without restarting the wait timer.
  if (coldRequest !== null && coldRequest.kind === "walk" && coldRequest.atomId === atom.id) {
    coldRequest.immediate = coldRequest.immediate || immediate;
    coldRequest.keepReopenNotice = coldRequest.keepReopenNotice || keepReopenNotice;
    return;
  }
  openGen++;
  const press = captureOpeningPress(true);
  const req = { atomId: atom.id, kind: "walk" as const, immediate, keepReopenNotice, openGen: press.openGen };
  coldRequest = req;
  startColdWaitTimer(atom, press);
  void loadOpening({ press }).then(res => {
    if (!press.still()) return;
    if (coldRequest === req) coldRequest = null;
    clearColdWaitTimer();
    if ("opening" in res) {
      syncPendingInto(res, true);
      res.opening.requestWalkOpening(atom, req.immediate, req.keepReopenNotice);
    } else if ("failed" in res) {
      setColdPane({ kind: "failed", atomId: atom.id, message: res.failed.text }, atom);
    } else if ("updated" in res && coldPane.kind === "waiting") {
      setColdPane(IDLE_PANE);
    }
  });
}

export function requestExplicitOpening(
  atom: AtomSeen,
  mode: OpenMode,
  explicitApp?: App,
  consent?: string,
  initialCaret?: "end",
): Promise<string | null> {
  if (loaded !== null) {
    if (coldRequest !== null) cancelColdOpenings();
    clearColdWaitTimer();
    syncPendingInto(loaded, true);
    return loaded.opening.requestExplicitOpening(atom, mode, explicitApp, consent, initialCaret);
  }
  openGen++;
  const press = captureOpeningPress(true);
  const req = { atomId: atom.id, kind: "explicit" as const, immediate: true, keepReopenNotice: false, openGen: press.openGen };
  coldRequest = req;
  startColdWaitTimer(atom, press);
  return loadOpening({ press }).then(res => {
    if (!press.still()) return null;
    if (coldRequest === req) coldRequest = null;
    clearColdWaitTimer();
    if ("opening" in res) {
      syncPendingInto(res, true);
      return res.opening.requestExplicitOpening(atom, mode, explicitApp, consent, initialCaret);
    }
    if ("failed" in res) {
      pendingEditFocus = null;
      setColdPane({ kind: "failed", atomId: atom.id, message: res.failed.text }, atom);
      return res.failed.text;
    }
    if (coldPane.kind === "waiting") setColdPane(IDLE_PANE);
    return null;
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
  coldRequest = null;
  if (loaded === null) {
    loadPromise = null;
    prefetchScheduled = false;
  }
  clearColdWaitTimer();
  setColdPane(IDLE_PANE);
  clearPendingState();
});

/** Resets cached lazy opener loader state for deterministic unit tests. */
export function resetOpeningLoadForTest(): void {
  signOutGen++;
  openGen++;
  loaded = null;
  loadPromise = null;
  registeredForBundle = null;
  prefetchScheduled = false;
  pendingStoreHooks = null;
  resetColdPaneState();
  clearPendingState();
}

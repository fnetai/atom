// UX1, UX4, UX10, UX13, SC1, SH4: Atoms entry view.
// All four desktop/tablet views (Columns, List, Tiles, Explorer) and the phone List/Read views
// read from one shared state module (`atoms-store.ts`), backed by `?fields=light`, and are
// lazily split so each route stays well within the SH4 incremental JS budget.

import type { ComponentChildren, ComponentType } from "preact";
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { clearPendingFocus, passTitleFocusOn, refocusPending } from "../address";
import { onSignOutClean } from "../announce";
import {
  chosenSettled,
  clearWalkTimers,
  contentState,
  ensureChosenInFolder,
  ensureDraftMarks,
  ensureFolderLoaded,
  expandWayFolders,
  foldersVersion,
  openInfoPanel,
  selectAtom,
  syncChosenFromCache,
} from "../atoms-store";
import { FOCUS_KEY, focusHead, focusOn, focusShown } from "../focus";
import { ensureFocusReady, runFocusAction } from "../focus-load";
import { isFolder, resolveShortcutFocusTarget } from "../kinds";
import { closeOpened, noteSeekingLoading, prefetchOpening, setShownHidden, shouldHideDrawnFrame } from "../opening-load";
import { atomsView } from "../prefs";
import { asking, atomsBin, atomsOpen, changedWhileReading, chosenAtom, chosenId, currentVisit, findViewTitle, finding, inspecting, lateFocusOrigin, me, openFind, opened, pendingFocusChosen, pendingFocusViewBtn, seeking, way } from "../state";
import { Banner, TopBar, Waiting } from "../ui/components";
import { ensureCss } from "../ui/css";
import atomsCss from "./atoms.css" with { type: "file" };
import atomsBinCss from "./atoms-bin.css" with { type: "file" };
import atomsMenuCss from "./atoms-menu.css" with { type: "file" };
import atomsViewsCss from "./atoms-views.css" with { type: "file" };
import changesCss from "./changes.css" with { type: "file" };
import { chunkFailureMessage, classifyChunkFailure, type ChunkFailureKind } from "../stale-build";
import { atomsWide, sideBar } from "../ui/layout";
import { NETWORK_FAILED } from "../common-words";
import { binToast } from "../announce";
import { actionDialog, atomMenu, prefetchChangingActions, selectionTargets, sheetOpen } from "../changing";
import { go } from "../address";
import { WikiLinkSlot } from "./wiki-link-slot";

type AtomsBarMod = Pick<typeof import("./atoms-chrome"), "AtomsBar" | "activeFolderPath" | "useNewFolder">;
let cachedBarMod: AtomsBarMod | null = null;

/** What stands while the place itself is still looked for. */
function AtomsSeeking({ inFocus }: { inFocus: boolean }) {
  useLayoutEffect(() => passTitleFocusOn, []);
  return (
    <>
      <TopBar heading={!inFocus} title={inFocus ? null : "Atoms"} search={sideBar.value && !inFocus ? undefined : openFind} />
      <div class="atoms-view-waiting">
        <Waiting />
      </div>
    </>
  );
}

function AtomsViewWaiting() {
  const [mod, setMod] = useState<AtomsBarMod | null>(() => cachedBarMod);
  useEffect(() => {
    if (mod !== null) return;
    let gone = false;
    void import("./atoms-chrome").then(m => {
      const next = { AtomsBar: m.AtomsBar, activeFolderPath: m.activeFolderPath, useNewFolder: m.useNewFolder };
      cachedBarMod = next;
      if (!gone) setMod(next);
    });
    return () => {
      gone = true;
    };
  }, [mod === null]);
  if (mod === null) {
    return (
      <div class="atoms-view-waiting">
        <Waiting />
      </div>
    );
  }
  return <AtomsViewWaitingBar mod={mod} />;
}

type WaitingBarHandoff =
  | { kind: "open-menu"; label: string; visit: number }
  | { kind: "view"; view: string; visit: number }
  | { kind: "crumb"; id: string; visit: number }
  | { kind: "label"; label: string; visit: number }
  | { kind: "text"; text: string; visit: number }
  | { kind: "title"; visit: number };

let waitingBarHandoff: WaitingBarHandoff | null = null;
onSignOutClean(() => {
  waitingBarHandoff = null;
});

function AtomsViewWaitingBar({ mod }: { mod: AtomsBarMod }) {
  useLayoutEffect(() => {
    applyWaitingBarHandoff();
    return captureWaitingBarHandoff;
  }, []);
  const folderPath = mod.activeFolderPath(way.value);
  const making = mod.useNewFolder(folderPath);
  return (
    <>
      <mod.AtomsBar
        path={folderPath}
        canMake={making.may}
        newPending={making.pending}
        onMake={making.open}
        onMakeFile={making.openFile}
        fallback
      />
      <div class="atoms-view-waiting">
        <Waiting />
      </div>
    </>
  );
}

/**
 * UX4, UX5, PA7: a view that has come brings its own bar in place of the waiting view's.
 * Capture any open menu (by `aria-label`) or focused control (matched by `data-view`,
 * `data-crumb-id`, `aria-label`, or button text, else title) before the waiting bar unmounts so
 * focus (or the open menu) hands over in the same commit, never dropping to `body` or letting
 * late row focus steal it.
 */
function captureWaitingBarHandoff(): void {
  if (me.value === null) return;
  const bar = document.querySelector(".main:has(.atoms-view-waiting) .top-bar");
  if (bar === null) return;
  const visit = currentVisit();
  const openLabel = bar.querySelector('button[aria-expanded="true"]')?.getAttribute("aria-label");
  if (openLabel) {
    // The focus is in what is open, so a view chosen by key no longer takes it to its own button.
    pendingFocusViewBtn.value = null;
    waitingBarHandoff = { kind: "open-menu", label: openLabel, visit };
    return;
  }
  const active = document.activeElement;
  const pendingView = pendingFocusViewBtn.value;
  if (pendingView !== null) {
    if (
      !(active instanceof HTMLElement) ||
      active === document.body ||
      active === document.documentElement ||
      (bar.contains(active) && active.getAttribute("data-view") === pendingView)
    ) {
      return;
    }
    pendingFocusViewBtn.value = null;
  }
  if (!(active instanceof HTMLElement) || active === document.body || active === document.documentElement) return;
  if (active === findViewTitle()) {
    waitingBarHandoff = { kind: "title", visit };
    passTitleFocusOn();
    return;
  }
  if (active === lateFocusOrigin.current) return;
  if (!bar.contains(active)) return;
  const view = active.getAttribute("data-view");
  if (view) {
    waitingBarHandoff = { kind: "view", view, visit };
    return;
  }
  const crumbId = active.getAttribute("data-crumb-id");
  if (crumbId) {
    waitingBarHandoff = { kind: "crumb", id: crumbId, visit };
    return;
  }
  const label = active.getAttribute("aria-label");
  if (label) {
    waitingBarHandoff = { kind: "label", label, visit };
    return;
  }
  const text = active.tagName === "BUTTON" ? active.textContent?.trim() : "";
  if (text) {
    waitingBarHandoff = { kind: "text", text, visit };
    return;
  }
  waitingBarHandoff = { kind: "title", visit };
}

function findBarMatch(handoff: Exclude<WaitingBarHandoff, { kind: "open-menu" }>): HTMLElement | null {
  const bar = document.querySelector(".main .top-bar");
  if (handoff.kind === "title") return findViewTitle();
  if (bar === null) return null;
  if (handoff.kind === "view") {
    return bar.querySelector<HTMLElement>(`.segmented-btn[data-view="${CSS.escape(handoff.view)}"]`);
  }
  if (handoff.kind === "crumb") {
    return (
      bar.querySelector<HTMLElement>(`button.crumb[data-crumb-id="${CSS.escape(handoff.id)}"]`) ??
      bar.querySelector<HTMLElement>("button.crumb-more")
    );
  }
  if (handoff.kind === "label") {
    return bar.querySelector<HTMLElement>(`button[aria-label="${CSS.escape(handoff.label)}"]`);
  }
  for (const btn of bar.querySelectorAll<HTMLElement>("button")) {
    if (btn.textContent?.trim() === handoff.text) return btn;
  }
  return null;
}

function applyWaitingBarHandoff(): void {
  const handoff = waitingBarHandoff;
  if (handoff === null) return;
  waitingBarHandoff = null;
  if (handoff.visit !== currentVisit()) return;
  if (handoff.kind === "open-menu") {
    const reopen = (): boolean => {
      const button = document.querySelector<HTMLElement>(
        `.main .top-bar button[aria-label="${CSS.escape(handoff.label)}"][aria-expanded="false"]`,
      );
      if (button === null) return false;
      pendingFocusChosen.value = false;
      clearPendingFocus();
      button.focus({ preventScroll: true });
      button.click();
      return true;
    };
    if (!reopen()) {
      const visit = handoff.visit;
      setTimeout(() => {
        if (currentVisit() !== visit) return;
        if (!reopen()) {
          const cur = document.activeElement;
          if (cur === null || cur === document.body || cur === document.documentElement) {
            pendingFocusChosen.value = false;
            clearPendingFocus();
            findViewTitle()?.focus({ preventScroll: true });
          }
        }
      });
    }
    return;
  }
  if (pendingFocusViewBtn.value !== null) return;
  const active = document.activeElement;
  if (active !== null && active !== document.body && active !== document.documentElement && active.isConnected) return;
  const matched = findBarMatch(handoff);
  if (handoff.kind !== "title") pendingFocusChosen.value = false;
  clearPendingFocus();
  if (matched !== null) {
    matched.focus({ preventScroll: true });
    return;
  }
  if (handoff.kind === "label" && handoff.label === "Earlier steps") {
    const visit = handoff.visit;
    setTimeout(() => {
      if (currentVisit() !== visit) return;
      const cur = document.activeElement;
      if (cur !== null && cur !== document.body && cur !== document.documentElement) return;
      (findBarMatch(handoff) ?? findViewTitle())?.focus({ preventScroll: true });
    });
    return;
  }
  findViewTitle()?.focus({ preventScroll: true });
}

function lazyPart(load: () => Promise<ComponentType>, renderWaiting?: () => ComponentChildren): ComponentType & { prepare: () => Promise<ComponentType> } {
  let cached: ComponentType | null = null;
  let pending: Promise<ComponentType> | null = null;
  const prepare = () =>
    (pending ??= load().then(
      c => {
        cached = c;
        return c;
      },
      err => {
        pending = null;
        throw err;
      },
    ));
  return Object.assign(function LazyAtomsPart() {
    const [Comp, setComp] = useState<ComponentType | null>(() => cached);
    const [failKind, setFailKind] = useState<ChunkFailureKind | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      setFailKind(null);
      let gone = false;
      void prepare().then(
        c => {
          if (gone) return;
          setComp(() => c);
        },
        () => {
          if (gone) return;
          void classifyChunkFailure().then(kind => {
            if (!gone && kind !== "signed_out") setFailKind(kind);
          });
        },
      );
      return () => {
        gone = true;
      };
    }, [attempt]);
    useLayoutEffect(() => {
      if (Comp !== null) applyWaitingBarHandoff();
    }, [Comp]);
    useLayoutEffect(() => {
      if (failKind !== null && waitingBarHandoff?.kind === "open-menu") {
        waitingBarHandoff = { kind: "label", label: waitingBarHandoff.label, visit: waitingBarHandoff.visit };
      }
    }, [failKind]);
    useEffect(() => {
      if (Comp !== null) refocusPending();
    }, [Comp]);
    if (failKind !== null) {
      if (failKind === "updated") return null;
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAttempt(a => a + 1) }}>
          {chunkFailureMessage(failKind)}
        </Banner>
      );
    }
    return Comp !== null ? (
      <Comp />
    ) : renderWaiting ? (
      <>{renderWaiting()}</>
    ) : (
      <div class="atoms-view-waiting">
        <Waiting />
      </div>
    );
  }, { prepare });
}

const AtomsExplorer = lazyPart(() => import("./atoms-explorer").then(m => m.AtomsExplorer), () => <AtomsViewWaiting />);
const AtomsColumns = lazyPart(() => import("./atoms-columns").then(m => m.AtomsColumns), () => <AtomsViewWaiting />);
const AtomsList = lazyPart(() => import("./atoms-list").then(m => m.AtomsList), () => <AtomsViewWaiting />);
const AtomsTiles = lazyPart(() => import("./atoms-tiles").then(m => m.AtomsTiles), () => <AtomsViewWaiting />);
const AtomsPhone = lazyPart(() => import("./atoms-phone").then(m => m.AtomsPhone));
/** SC1: whether the phone's part has come (or failed, which it says itself): until then a window made narrow keeps its wide view. */
const phoneHere = signal(false);
const preparePhone = () => {
  const here = () => (phoneHere.value = true);
  void AtomsPhone.prepare().then(here, here);
};
const AtomsOpenSurface = lazyPart(() => import("./atoms-content").then(m => m.AtomsOpenSurface));
const AtomsBin = lazyPart(() => import("./atoms-bin").then(m => m.AtomsBin));
const LazyAtomsFoot = lazyPart(() => import("./atoms-selection-bar").then(m => m.AtomsFoot), () => null);
const LazyAtomMenuHost = lazyPart(() =>
  import("./atoms-menu").then(m => {
    const Host = m.AtomMenuHost;
    return function WiredAtomMenuHost() {
      return (
        <Host
          onAbout={target => {
            if (!atomsWide.value) {
              go({ place: "atoms", id: target.atom.id }, { about: true }, true, "down");
              return;
            }
            selectAtom(target.atom, { parentPath: target.path.slice(0, -1) });
            openInfoPanel();
          }}
        />
      );
    };
  }),
);

function hasStoredFocus(): boolean {
  if (focusOn.value !== null) return true;
  if ((history.state as { focus?: unknown } | null)?.focus != null) return true;
  try {
    return sessionStorage.getItem(FOCUS_KEY) !== null;
  } catch {
    return false;
  }
}

/** Preloads Atoms-only CSS and Focus chunk/CSS in parallel on reload so neither flashes. */
export async function readyAtoms(): Promise<typeof Atoms> {
  const styles = ensureCss(atomsCss, atomsViewsCss, atomsMenuCss, atomsBinCss, changesCss);
  if (hasStoredFocus()) await Promise.all([styles, ensureFocusReady()]);
  else await styles;
  return Atoms;
}

export function Atoms() {
  const wideBody = useRef<ComponentChildren>(null);
  const path = way.value;
  const cId = chosenId.value;
  const fVer = foldersVersion.value;

  // Load Focus head chunk lazily if Back/Forward enters Focus while Atoms is already mounted.
  useEffect(() => {
    if (focusShown.value && focusHead.value === null) void ensureFocusReady();
  }, [focusShown.value]);

  // Load draft marks once on entering Atoms; prefetch mutation actions & bar ref on idle; clear walk/reload timers on unmount (DI14).
  useEffect(() => {
    void ensureDraftMarks();
    prefetchChangingActions();
    prefetchOpening();
    if (cachedBarMod === null && atomsWide.value) {
      void import("./atoms-chrome").then(m => {
        cachedBarMod = { AtomsBar: m.AtomsBar, activeFolderPath: m.activeFolderPath, useNewFolder: m.useNewFolder };
      });
    }
    return () => {
      clearWalkTimers();
    };
  }, []);

  // Apple-only ⌥F toggles Focus on the chosen/standing folder (no key on non-Apple platforms).
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const isApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
      if (!isApple || ev.defaultPrevented || ev.repeat) return;
      if (!ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      const isF = ev.key === "f" || ev.key === "F" || ev.key === "ƒ" || ev.code === "KeyF";
      if (!isF) return;
      if (
        atomsBin.value ||
        asking.value !== null ||
        finding.value ||
        atomMenu.value !== null ||
        actionDialog.value !== null ||
        sheetOpen.value !== null ||
        document.querySelector("dialog[open]") !== null
      ) {
        return;
      }
      const el = ev.target as HTMLElement | null;
      if (el !== null && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (!focusShown.value) {
        if (selectionTargets.value !== null) return;
        if (resolveShortcutFocusTarget(way.value, chosenId.value, chosenAtom.value) === null) return;
      }
      ev.preventDefault();
      void runFocusAction((m, guard) => m.toggleFocusFromShortcut(guard));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Part 6a: arriving at `/atoms/<id>` with `{ about: true }` on desktop/tablet opens the Info panel.
  const isInspecting = inspecting.value;
  useEffect(() => {
    if (atomsWide.value && isInspecting) {
      openInfoPanel();
    }
  }, [atomsWide.value, isInspecting]);

  // SH8, SH10: narrowing desktop Explorer down to Phone list tears down any open embedded frame immediately.
  useEffect(() => {
    if (!atomsWide.value && !atomsOpen.value && opened.value?.embedded === true) {
      closeOpened();
      changedWhileReading.value = null;
    }
  }, [atomsWide.value, atomsOpen.value]);

  // SC1: with a file open, the phone's part is there before the window is made narrow.
  const fileOpen = opened.value !== null;
  useEffect(() => {
    if (phoneHere.value) return;
    if (!atomsWide.value) preparePhone();
    else if (fileOpen) (window.requestIdleCallback ?? setTimeout)(preparePhone);
  }, [atomsWide.value, fileOpen]);

  // Keep folders along `way` expanded & cached in the shared store.
  useEffect(() => {
    expandWayFolders(path);
    const active = path.at(-1);
    if (active !== undefined && isFolder(active)) {
      void ensureFolderLoaded(active.id);
    }
  }, [path]);

  // Keep `chosenAtom` in sync when `chosenId` is restored from history or folders arrive.
  useEffect(() => {
    syncChosenFromCache();
  }, [cId, fVer]);

  // If `chosenId` lies past page 1, page forward up to 10 pages and fetch it directly so Explorer opens it immediately.
  const activeFolderId = path.at(-1) !== undefined && isFolder(path.at(-1)!) ? path.at(-1)!.id : null;
  useEffect(() => {
    if (cId !== null && activeFolderId !== null) {
      void ensureChosenInFolder(activeFolderId, cId);
    } else if (cId !== null && activeFolderId === null) {
      chosenSettled.value = cId;
    }
  }, [cId, activeFolderId]);

  // UX11: hide the drawn frame (without ending it) while Atoms shows Loading for a slow navigation.
  useLayoutEffect(() => {
    if (!seeking.value) {
      noteSeekingLoading(false);
      return;
    }
    setShownHidden(shouldHideDrawnFrame(contentState.value, true));
    const timer = setTimeout(() => {
      if (seeking.value) noteSeekingLoading(true);
    }, 100);
    return () => {
      clearTimeout(timer);
      setShownHidden(shouldHideDrawnFrame(contentState.value, false));
    };
  }, [seeking.value]);

  if (focusShown.value && focusHead.value === null) {
    return (
      <div class="atoms-view-waiting">
        <Waiting />
      </div>
    );
  }

  if (seeking.value) return <AtomsSeeking inFocus={focusShown.value} />;

  let body;
  if (atomsBin.value) {
    body = <AtomsBin />;
  } else if (!atomsWide.value) {
    body = phoneHere.value || wideBody.current === null ? <AtomsPhone /> : wideBody.current;
  } else if (atomsOpen.value && chosenId.value !== null) {
    body =
      chosenAtom.value === null ? (
        <div class="atoms-view-waiting">
          <Waiting />
        </div>
      ) : !isFolder(chosenAtom.value) ? (
        <AtomsOpenSurface />
      ) : null;
  }

  if (body === undefined || body === null) {
    const view = atomsView.value;
    if (view === "columns") body = <AtomsColumns />;
    else if (view === "list") body = <AtomsList />;
    else if (view === "tiles") body = <AtomsTiles />;
    else body = <AtomsExplorer />;
  }
  if (atomsWide.value && !atomsBin.value) wideBody.current = body;

  const needMenuHost = atomMenu.value !== null || actionDialog.value !== null;
  const needFoot = binToast.value !== null || selectionTargets.value !== null;

  return (
    <>
      {body}
      {needFoot ? <LazyAtomsFoot /> : null}
      {needMenuHost ? <LazyAtomMenuHost /> : null}
      <WikiLinkSlot />
    </>
  );
}

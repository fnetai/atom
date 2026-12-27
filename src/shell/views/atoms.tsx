// UX1, UX4, UX10, UX13, SC1, SH4: Atoms entry view.
// All four desktop/tablet views (Columns, List, Tiles, Explorer) and the phone List/Read views
// read from one shared state module (`atoms-store.ts`), backed by `?fields=light`, and are
// lazily split so each route stays well within the SH4 incremental JS budget.

import type { ComponentType } from "preact";
import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { refocusPending } from "../address";
import {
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
import { setShownHidden } from "../frame-host";
import { shouldHideDrawnFrame } from "../opening-owner";
import { FOCUS_KEY, focusHead, focusOn, focusShown } from "../focus";
import { ensureFocusReady, runFocusAction } from "../focus-load";
import { canFocusFolder, isFolder } from "../kinds";
import { closeOpened, noteSeekingLoading } from "../opening";
import { atomsView } from "../prefs";
import { asking, atomsBin, atomsOpen, changedWhileReading, chosenAtom, chosenId, finding, inspecting, openFind, opened, seeking, way } from "../state";
import { Banner, TopBar, Waiting } from "../ui/components";
import { chunkFailureMessage, classifyChunkFailure, type ChunkFailureKind } from "../stale-build";
import { atomsWide, sideBar } from "../ui/layout";
import { NETWORK_FAILED } from "../common-words";
import { binToast } from "../announce";
import { actionDialog, atomMenu, prefetchChangingActions, selectionTargets, sheetOpen } from "../changing";
import { go } from "../address";

function lazyPart(load: () => Promise<ComponentType>): ComponentType {
  let cached: ComponentType | null = null;
  let pending: Promise<ComponentType> | null = null;
  return function LazyAtomsPart() {
    const [Comp, setComp] = useState<ComponentType | null>(() => cached);
    const [failKind, setFailKind] = useState<ChunkFailureKind | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      setFailKind(null);
      pending ??= load().then(
        c => {
          cached = c;
          return c;
        },
        err => {
          pending = null;
          throw err;
        },
      );
      let gone = false;
      void pending.then(
        c => {
          if (!gone) setComp(() => c);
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
    return Comp !== null ? <Comp /> : <Waiting />;
  };
}

const AtomsExplorer = lazyPart(() => import("./atoms-explorer").then(m => m.AtomsExplorer));
const AtomsColumns = lazyPart(() => import("./atoms-columns").then(m => m.AtomsColumns));
const AtomsList = lazyPart(() => import("./atoms-list").then(m => m.AtomsList));
const AtomsTiles = lazyPart(() => import("./atoms-tiles").then(m => m.AtomsTiles));
const AtomsPhone = lazyPart(() => import("./atoms-phone").then(m => m.AtomsPhone));
const AtomsOpenSurface = lazyPart(() => import("./atoms-content").then(m => m.AtomsOpenSurface));
const AtomsBin = lazyPart(() => import("./atoms-bin").then(m => m.AtomsBin));
const LazyAtomsFoot = lazyPart(() => import("./atoms-selection-bar").then(m => m.AtomsFoot));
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

/** Preloads Focus chunk and CSS in parallel on reload in Focus so the desk head never flashes. */
export async function readyAtoms(): Promise<typeof Atoms> {
  if (hasStoredFocus()) await ensureFocusReady();
  return Atoms;
}

export function Atoms() {
  const path = way.value;
  const cId = chosenId.value;
  const fVer = foldersVersion.value;

  // Load Focus head chunk lazily if Back/Forward enters Focus while Atoms is already mounted.
  useEffect(() => {
    if (focusShown.value && focusHead.value === null) void ensureFocusReady();
  }, [focusShown.value]);

  // Load draft marks once on entering Atoms; prefetch mutation actions on idle; clear walk/reload timers on unmount (DI14).
  useEffect(() => {
    void ensureDraftMarks();
    prefetchChangingActions();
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
        const cId = chosenId.value;
        const candidate = cId !== null ? (chosenAtom.value?.id === cId ? chosenAtom.value : null) : way.value.at(-1) ?? null;
        const parent =
          candidate === null
            ? undefined
            : way.value.at(-1)?.id === candidate.id
              ? way.value.at(-2)
              : way.value.at(-1);
        if (!canFocusFolder(candidate, parent)) return;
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
    return <Waiting />;
  }

  if (seeking.value) {
    const inFocus = focusShown.value;
    return (
      <>
        <TopBar heading={!inFocus} title={inFocus ? null : "Atoms"} search={sideBar.value && !inFocus ? undefined : openFind} />
        <Waiting />
      </>
    );
  }

  let body;
  if (atomsBin.value) {
    body = <AtomsBin />;
  } else if (!atomsWide.value) {
    body = <AtomsPhone />;
  } else if (atomsOpen.value && chosenId.value !== null) {
    body = chosenAtom.value === null ? <Waiting /> : !isFolder(chosenAtom.value) ? <AtomsOpenSurface /> : null;
  }

  if (body === undefined || body === null) {
    const view = atomsView.value;
    if (view === "columns") body = <AtomsColumns />;
    else if (view === "list") body = <AtomsList />;
    else if (view === "tiles") body = <AtomsTiles />;
    else body = <AtomsExplorer />;
  }

  const needMenuHost = atomMenu.value !== null || actionDialog.value !== null;
  const needFoot = binToast.value !== null || selectionTargets.value !== null;

  return (
    <>
      {body}
      {needFoot ? <LazyAtomsFoot /> : null}
      {needMenuHost ? <LazyAtomMenuHost /> : null}
    </>
  );
}

// UX1, UX4, UX10, UX13, SC1, SH4: Atoms entry view.
// All four desktop/tablet views (Columns, List, Tiles, Explorer) and the phone List/Read views
// read from one shared state module (`atoms-store.ts`), backed by `?fields=light`, and are
// lazily split so each route stays well within the SH4 incremental JS budget.

import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";
import { refocusPending } from "../address";
import {
  clearWalkTimers,
  ensureDraftMarks,
  ensureFolderLoaded,
  expandWayFolders,
  foldersVersion,
  syncChosenFromCache,
} from "../atoms-store";
import { isFolder } from "../kinds";
import { closeOpened } from "../opening";
import { atomsView } from "../prefs";
import { atomsOpen, changedWhileReading, chosenAtom, chosenId, openFind, opened, seeking, way } from "../state";
import { Banner, TopBar, Waiting } from "../ui/components";
import { atomsWide, sideBar } from "../ui/layout";
import { NETWORK_FAILED } from "../common-words";

function lazyPart(load: () => Promise<ComponentType>): ComponentType {
  let cached: ComponentType | null = null;
  let pending: Promise<ComponentType> | null = null;
  return function LazyAtomsPart() {
    const [Comp, setComp] = useState<ComponentType | null>(() => cached);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      setFailed(false);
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
          if (!gone) setFailed(true);
        },
      );
      return () => {
        gone = true;
      };
    }, [attempt]);
    useEffect(() => {
      if (Comp !== null) refocusPending();
    }, [Comp]);
    if (failed) {
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAttempt(a => a + 1) }}>
          {NETWORK_FAILED}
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

export function Atoms() {
  const path = way.value;
  const cId = chosenId.value;
  const fVer = foldersVersion.value;

  // Load draft marks once on entering Atoms; clear walk/reload timers on unmount (DI14).
  useEffect(() => {
    void ensureDraftMarks();
    return () => {
      clearWalkTimers();
    };
  }, []);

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

  if (seeking.value) {
    return (
      <>
        <TopBar title="Atoms" search={sideBar.value ? undefined : openFind} />
        <Waiting />
      </>
    );
  }

  if (!atomsWide.value) {
    return <AtomsPhone />;
  }

  if (atomsOpen.value && chosenId.value !== null) {
    if (chosenAtom.value === null) return <Waiting />;
    if (!isFolder(chosenAtom.value)) return <AtomsOpenSurface />;
  }

  const view = atomsView.value;
  if (view === "columns") return <AtomsColumns />;
  if (view === "list") return <AtomsList />;
  if (view === "tiles") return <AtomsTiles />;
  return <AtomsExplorer />;
}

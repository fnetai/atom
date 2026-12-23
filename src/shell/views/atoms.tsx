// UX1, UX4, UX10, UX13, SC1, SH4: Atoms entry view.
// All four desktop/tablet views (Columns, List, Tiles, Explorer) and the phone List/Read views
// read from one shared state module (`atoms-store.ts`), backed by `?fields=light`, and are
// lazily split so each route stays well within the SH4 incremental JS budget.

import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";
import { refocusPending } from "../address";
import {
  currentFolderAtoms,
  ensureDraftMarks,
  ensureFolderLoaded,
  expandWayFolders,
  foldersVersion,
  scheduleExplorerContent,
  siblingNavOf,
  syncChosenFromCache,
} from "../atoms-store";
import { isFolder } from "../kinds";
import { nameOf } from "../names";
import { atomsView } from "../prefs";
import { atomsOpen, chosenAtom, chosenId, openFind, seeking, way } from "../state";
import { TopBar, Waiting } from "../ui/components";
import { atomsWide, sideBar } from "../ui/layout";
import { AtomsBanners, AtomsBar, AtomsInfoPanel, activeFolderPath, useNewFolder } from "./atoms-chrome";
import { AtomsContent } from "./atoms-content";

function lazyPart(load: () => Promise<ComponentType>): ComponentType {
  let cached: ComponentType | null = null;
  let pending: Promise<ComponentType> | null = null;
  return function LazyAtomsPart() {
    const [Comp, setComp] = useState<ComponentType | null>(() => cached);
    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      pending ??= load().then(c => {
        cached = c;
        return c;
      });
      let gone = false;
      void pending.then(c => {
        if (!gone) setComp(() => c);
      });
      return () => {
        gone = true;
      };
    }, []);
    useEffect(() => {
      if (Comp !== null) refocusPending();
    }, [Comp]);
    return Comp !== null ? <Comp /> : <Waiting />;
  };
}

const AtomsExplorer = lazyPart(() => import("./atoms-explorer").then(m => m.AtomsExplorer));
const AtomsColumns = lazyPart(() => import("./atoms-columns").then(m => m.AtomsColumns));
const AtomsList = lazyPart(() => import("./atoms-list").then(m => m.AtomsList));
const AtomsTiles = lazyPart(() => import("./atoms-tiles").then(m => m.AtomsTiles));
const AtomsPhone = lazyPart(() => import("./atoms-phone").then(m => m.AtomsPhone));

/** Desktop/Tablet Open surface: identical to Explorer's right pane with the tree put away. */
function AtomsOpenSurface() {
  const path = way.value;
  const folder = path.at(-1) ?? null;
  const target = chosenAtom.value;
  void foldersVersion.value;

  useEffect(() => {
    if (folder !== null) void ensureFolderLoaded(folder.id);
  }, [folder?.id]);

  useEffect(() => {
    if (target !== null) scheduleExplorerContent(target, true);
  }, [target?.id]);

  const { atoms } = currentFolderAtoms();
  const fileSiblings = atoms.filter(a => !isFolder(a));
  const { prev, next } = siblingNavOf(fileSiblings.length > 0 ? fileSiblings : atoms);
  const folderPath = activeFolderPath(path);
  const making = useNewFolder(folderPath);
  const targetPath = target !== null ? [...folderPath, target] : folderPath;

  return (
    <>
      <AtomsBar path={folderPath} canMake={making.may} onMake={making.open} />
      <AtomsBanners />
      {making.sheet}
      <div class="atoms-explorer open-surface">
        <AtomsContent
          atom={target}
          atomPath={targetPath}
          prev={prev}
          next={next}
          openSurface
          backLabel={folder !== null ? nameOf(folder) : "Atoms"}
        />
        <AtomsInfoPanel hideOpen />
      </div>
    </>
  );
}

export function Atoms() {
  const path = way.value;
  const cId = chosenId.value;
  const fVer = foldersVersion.value;

  // Load draft marks once on entering Atoms.
  useEffect(() => {
    void ensureDraftMarks();
  }, []);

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

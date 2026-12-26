// UX1, UX4, UX10, UX20: Tiles view — leading-edge responsive card grid showing kind icon,
// truncated name, and Changed time for files (no Size, no folder child counts), sharing place,
// choice, order, and light-list pagination with the other views.

import { useEffect, useMemo, useRef } from "preact/hooks";
import { again, up } from "../address";
import {
  TOO_MANY_SORT_SENTENCE,
  currentFolderAtoms,
  draftIds,
  ensureFolderLoaded,
  enterFolder,
  foldersVersion,
  loadMoreFolder,
  openAtom,
  orderChangeSeq,
  selectAtom,
  showTooManySortNotice,
  switchAtomsView,
} from "../atoms-store";
import { plainShown } from "../changing";
import { levels } from "../first-level";
import { iconKindOf, isFolder, isProtectedFolder, protectedAppOf } from "../kinds";
import { nameOf } from "../names";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel, useProtectedChildren } from "../protected";
import { chosenId, notice, way, type AtomSeen } from "../state";
import { Banner, Button, Waiting } from "../ui/components";
import { Empty } from "../ui/empty-view";
import {
  clearSelection,
  consumeLongPress,
  endLongPress,
  handleAtomsActionKey,
  isMenuOpenFor,
  isMultiSelected,
  moveLongPress,
  noteAtomsContainerFocus,
  noteAtomsRowPointerDown,
  openAtomMenu,
  selectRange,
  selectedIds,
  startLongPress,
  targetsForAction,
  toggleMultiSelect,
} from "../atoms-actions";
import { MoreButton } from "../ui/action-menu";
import { AtomKindIcon } from "../ui/icons";
import { Split } from "../ui/split";
import { saidWhen } from "../when";
import { said } from "../words";
import { ActionsWaitingOverlay, AtomsBanners, AtomsBar, AtomsInfoPanel, EmptyOf, ProtectedChildren, activeFolderPath, isInfoPanelOpen, useAtomsPlaceFocus, useNewFolder } from "./atoms-chrome";
import { useSelectionTargets } from "./atoms-selection-bar";

export function AtomsTiles() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const path = way.value;
  const folder = path.at(-1) ?? null;
  const above = path.at(-2);
  const pApp = folder !== null ? protectedAppOf(folder, above) : null;
  const protectedState = useProtectedChildren(pApp !== null ? folder!.id : null, pApp, scrollRef);

  const drafts = draftIds.value;
  const activeId = chosenId.value;
  void foldersVersion.value;

  useEffect(() => {
    if (folder !== null && pApp === null && !isProtectedFolder(folder, above)) {
      void ensureFolderLoaded(folder.id);
    }
  }, [folder?.id, pApp]);

  const { atoms, entry } = currentFolderAtoms();
  const folderPath = activeFolderPath(path);
  const making = useNewFolder(folderPath);
  const protectedAction =
    pApp !== null && canOpenProtectedApp(pApp)
      ? { label: protectedOpenLabel(pApp), onClick: () => openProtectedApp(pApp, false) }
      : undefined;

  const activeIdx = useMemo(() => {
    if (activeId === null) return atoms.length > 0 ? 0 : -1;
    const hit = atoms.findIndex(a => a.id === activeId);
    return hit >= 0 ? hit : atoms.length > 0 ? 0 : -1;
  }, [atoms, activeId]);

  // Automatic scroll pagination near the bottom of the tile pane.
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null || folder === null || entry?.next === null) return;
    const onScroll = () => {
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
        void loadMoreFolder(folder.id);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [folder?.id, entry?.next, atoms.length]);

  const focusTile = (idx: number) => {
    const atom = atoms[idx];
    if (atom === undefined) return;
    selectAtom(atom, { parentPath: path });
    requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-tile-id="${CSS.escape(atom.id)}"]`);
      if (el !== null && el !== undefined) {
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey) return;
    const target = event.target as HTMLElement | null;
    const tile = target?.closest<HTMLElement>("[data-tile-id]");
    if (tile === null || tile === undefined) return;
    const id = tile.dataset.tileId;
    const idx = atoms.findIndex(a => a.id === id);
    if (idx === -1) return;
    const cur = atoms[idx]!;
    if (event.metaKey) {
      const targets = targetsForAction(cur, atoms, a => [...path, a]);
      handleAtomsActionKey(event, targets);
      return;
    }

    // Estimate columns per row from current tile layout for Up/Down arrow stepping.
    const grid = tile.parentElement;
    const cards = grid ? [...grid.querySelectorAll<HTMLElement>("[data-tile-id]")] : [];
    const firstTop = cards[0]?.offsetTop ?? 0;
    let cols = cards.findIndex(c => c.offsetTop > firstTop);
    if (cols <= 0) cols = Math.max(1, cards.length);

    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (idx + 1 < atoms.length) focusTile(idx + 1);
      else if (activeId === null) focusTile(idx);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (idx > 0) focusTile(idx - 1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      focusTile(Math.min(atoms.length - 1, idx + cols));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusTile(Math.max(0, idx - cols));
    } else if (event.key === "Home") {
      event.preventDefault();
      focusTile(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusTile(atoms.length - 1);
    } else if (event.key === " ") {
      event.preventDefault();
      selectAtom(cur, { parentPath: path });
      switchAtomsView("explorer");
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (isFolder(cur)) enterFolder(cur, path);
      else openAtom(cur, path);
    } else {
      const targets = targetsForAction(cur, atoms, a => [...path, a]);
      handleAtomsActionKey(event, targets);
    }
  };

  const title = folder !== null ? nameOf(folder) : "Atoms";
  const orderSeq = orderChangeSeq.value;
  const resetOrderRef = useRef(orderSeq);
  const isWaiting =
    (folder === null && levels.value === null) ||
    (folder !== null && pApp === null && (entry === null || entry.loading || entry.loadingSort));
  const failed = entry?.failed ?? null;
  const underUserDirs = folder?.urn === "userdirs";

  // LV6: a new order always starts at its top (also once a sorted load settles).
  useEffect(() => {
    if (orderSeq === resetOrderRef.current || isWaiting) return;
    resetOrderRef.current = orderSeq;
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
  }, [orderSeq, isWaiting]);

  useAtomsPlaceFocus({
    loading: isWaiting,
    containerRef: scrollRef,
    deps: [folder?.id, activeId, atoms.length, foldersVersion.value],
    resolveTarget: () => {
      if (atoms.length === 0) return null;
      const chosenIdx = activeId !== null ? atoms.findIndex(a => a.id === activeId) : -1;
      const target = atoms[chosenIdx >= 0 ? chosenIdx : 0];
      if (target === undefined) return null;
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-tile-id="${CSS.escape(target.id)}"]`);
      return el !== null && el !== undefined ? { el } : null;
    },
  });

  const selSet = selectedIds.value;
  const selectedTargets =
    selSet.size >= 2 ? atoms.filter(a => selSet.has(a.id)).map(a => ({ atom: a, path: [...path, a] })) : [];

  useSelectionTargets(selSet.size >= 2 ? selectedTargets : null);

  const infoOpenNow = isInfoPanelOpen();
  const tilesPaneEl = (
        <div
          class="atoms-tiles-pane"
          ref={scrollRef}
          tabIndex={-1}
          data-main=""
          data-print=""
          onFocusIn={noteAtomsContainerFocus}
          onPointerDown={noteAtomsRowPointerDown}
          onKeyDown={ev => {
            if (ev.target === scrollRef.current && ev.key === "ArrowLeft" && path.length > 0) {
              ev.preventDefault();
              up({ place: "atoms", id: above?.id ?? null });
            }
          }}
        >
          {pApp !== null ? (
            <ProtectedChildren
              listed={protectedState.listed}
              label={title}
              whole
              showHeaderOpen
              onMore={() => void protectedState.loadMore()}
            />
          ) : isWaiting ? (
            <Waiting />
          ) : failed !== null ? (
            notice.value?.tone === "failure" ? null : entry?.failedRetryable ? (
              <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
                {failed}
              </Banner>
            ) : (
              <Empty>{failed}</Empty>
            )
          ) : atoms.length === 0 ? (
            <EmptyOf atom={folder ?? undefined} whole make={making.may ? making.open : undefined} />
          ) : (
            <>
              <div class="atoms-tiles-grid" role="listbox" aria-label={title} onKeyDown={onKeyDown}>
                {atoms.map((atom: AtomSeen, idx: number) => {
                  const multi = isMultiSelected(atom.id);
                  const selected = selSet.size > 0 ? multi : activeId === atom.id;
                  const menuOpen = isMenuOpenFor(atom.id);
                  const roving = idx === activeIdx || (activeIdx === -1 && idx === 0);
                  const isDir = isFolder(atom);
                  const when = atom.updated_at ? saidWhen(atom.updated_at) : "";
                  const isDraft = drafts.has(atom.id);
                  const openTileMenu = (anchor: { x: number; y: number } | { el: HTMLElement }, returnFocus: HTMLElement | null) => {
                    if (!multi) {
                      clearSelection();
                      selectAtom(atom, { parentPath: path });
                    }
                    const targets = targetsForAction(atom, atoms, a => [...path, a]);
                    openAtomMenu({ targets, anchor, returnFocus });
                  };
                  return (
                    <div
                      key={atom.id}
                      class={`atom-tile tile-card${selected ? " selected" : ""}${menuOpen ? " menu-open" : ""}`}
                      role="option"
                      aria-selected={selected ? "true" : "false"}
                      aria-posinset={idx + 1}
                      aria-setsize={entry !== null && entry.next !== null ? -1 : atoms.length}
                      tabIndex={roving ? 0 : -1}
                      data-tile-id={atom.id}
                      data-live-id={atom.id}
                      onClick={ev => {
                        if (consumeLongPress()) return;
                        if (ev.metaKey || ev.ctrlKey) {
                          ev.preventDefault();
                          toggleMultiSelect(atom, activeId);
                          return;
                        }
                        if (ev.shiftKey) {
                          ev.preventDefault();
                          selectRange(atoms, atom);
                          return;
                        }
                        clearSelection();
                        selectAtom(atom, { parentPath: path });
                      }}
                      onContextMenu={ev => {
                        ev.preventDefault();
                        const tileEl = ev.currentTarget as HTMLElement;
                        const anchor = ev.clientX === 0 && ev.clientY === 0 ? { el: tileEl } : { x: ev.clientX, y: ev.clientY };
                        openTileMenu(anchor, tileEl);
                      }}
                      onTouchStart={ev => {
                        const el = ev.currentTarget as HTMLElement;
                        startLongPress(ev, (x, y) => openTileMenu({ x, y }, el));
                      }}
                      onTouchMove={moveLongPress}
                      onTouchEnd={endLongPress}
                      onTouchCancel={endLongPress}
                      onDblClick={() => {
                        if (isDir) enterFolder(atom, path);
                        else openAtom(atom, path);
                      }}
                    >
                      <span class="atom-tile-well">
                        <AtomKindIcon kind={iconKindOf(atom, folder ?? undefined)} large />
                        {isDraft ? <span class="tile-draft">Draft</span> : null}
                        <MoreButton
                          variant="row"
                          class="tile-dots-btn"
                          label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                          hiddenFromTree
                          onClick={ev => {
                            ev.stopPropagation();
                            openTileMenu({ el: ev.currentTarget as HTMLElement }, ev.currentTarget as HTMLElement);
                          }}
                        />
                      </span>
                      <span class="atom-tile-name">
                        <bdi dir="auto">{plainShown(nameOf(atom, underUserDirs))}</bdi>
                      </span>
                      {when ? <span class="atom-tile-meta">{when}</span> : null}
                    </div>
                  );
                })}
              </div>
              {entry !== null && entry.next !== null && folder !== null ? (
                <div class="atoms-more">
                  {entry.moreError ? <Banner tone="failure">{entry.moreError}</Banner> : null}
                  <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(folder.id)}>
                    Load more
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
  );

  return (
    <>
      <AtomsBar path={folderPath} canMake={making.may} onMake={making.open} onMakeFile={making.openFile} protectedAction={protectedAction} />
      <AtomsBanners waiting={false} />
      {showTooManySortNotice(entry) ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {making.sheet}
      <Split
        name="info"
        side="end"
        own="var(--info-width)"
        min="var(--info-min)"
        restMin="var(--list-min)"
        label="Width of About"
        controlsId="atoms-info-pane"
        class="atoms-body-split"
        print
        pane={infoOpenNow ? <AtomsInfoPanel /> : null}
      >
        {tilesPaneEl}
        <ActionsWaitingOverlay inline />
      </Split>
    </>
  );
}

// UX1, UX4, UX10, UX20: List view — full-width leading-edge virtualized grid with sortable
// Name, Changed, By, Kind columns (no Size column, no folder child counts). Supports 1,000+
// rows with exact ARIA grid semantics, automatic scroll pagination for Name, and up-to-1,000
// client sorting with the fallback sentence for larger folders.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { again, up } from "../address";
import {
  TOO_MANY_SORT_SENTENCE,
  changeOrder,
  currentFolderAtoms,
  draftIds,
  ensureFolderLoaded,
  enterFolder,
  foldersVersion,
  getFolderEntry,
  loadMoreFolder,
  openAtom,
  orderChangeSeq,
  selectAtom,
  showTooManySortNotice,
  sortAtoms,
  switchAtomsView,
} from "../atoms-store";
import { plainShown } from "../changing";
import { levels } from "../first-level";
import { focusOn, focusShown } from "../focus";
import { iconKindOf, isFolder, isProtectedFolder, kindLabelOf, protectedAppOf } from "../kinds";
import { changedByOf } from "../changed-by";
import { nameOf } from "../names";
import { atomsOrder } from "../prefs";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel, useProtectedChildren } from "../protected";
import { chosenId, notice, way, type AtomSeen } from "../state";
import { AgentIcon } from "../ui/agent-icon";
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
import { finePointer } from "../ui/atoms-layout";
import { focusRow } from "../ui/row-focus";
import { Split } from "../ui/split";
import { VirtualList } from "../ui/virtual-list";
import { saidWhenFully } from "../when-fully";
import { said } from "../words";
import { ActionsWaitingOverlay, AtomsBanners, AtomsBar, AtomsInfoPanel, EmptyOf, ProtectedChildren, activeFolderPath, isInfoPanelOpen, useAtomsPlaceFocus, useNewFolder, useSelectionOfFolder } from "./atoms-chrome";
import { useSelectionTargets } from "./atoms-selection-bar";

function ListHeader({
  sortArrow,
  ariaSortOf,
}: {
  sortArrow: (col: "name" | "changed" | "kind") => string;
  ariaSortOf: (col: "name" | "changed" | "kind") => "ascending" | "descending" | "none";
}) {
  return (
    <div class="atoms-list-header" role="row" aria-rowindex={1}>
      <div class="col-name" role="columnheader" aria-sort={ariaSortOf("name")}>
        <button type="button" class="list-col-btn" onClick={() => changeOrder("name")}>
          {`Name${sortArrow("name")}`}
        </button>
      </div>
      <div class="col-changed" role="columnheader" aria-sort={ariaSortOf("changed")}>
        <button type="button" class="list-col-btn" onClick={() => changeOrder("changed")}>
          {`Changed${sortArrow("changed")}`}
        </button>
      </div>
      <div class="list-col-label col-by" role="columnheader">
        By
      </div>
      <div class="col-kind" role="columnheader" aria-sort={ariaSortOf("kind")}>
        <button type="button" class="list-col-btn" onClick={() => changeOrder("kind")}>
          {`Kind${sortArrow("kind")}`}
        </button>
      </div>
      <div class="col-actions" role="columnheader">
        <span class="visually-hidden">Actions</span>
      </div>
    </div>
  );
}

/**
 * Shared List-style folder rows (no top bar) reused by Explorer when a folder is chosen.
 * Reads straight from `atoms-store.ts` so no extra network request is made.
 */
export function AtomsFolderRows({
  folder,
  folderPath,
  make,
  onOpen,
}: {
  folder: AtomSeen;
  folderPath: readonly AtomSeen[];
  make?: () => void;
  onOpen: (atom: AtomSeen) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const above = folderPath.at(-2);
  const pApp = protectedAppOf(folder, above);
  const protectedState = useProtectedChildren(pApp !== null ? folder.id : null, pApp, scrollRef);
  const order = atomsOrder.value;
  const drafts = draftIds.value;
  void foldersVersion.value;

  useEffect(() => {
    setFocusedId(null);
  }, [folder.id]);

  useEffect(() => {
    if (pApp === null && !isProtectedFolder(folder, above)) {
      void ensureFolderLoaded(folder.id);
    }
  }, [folder.id, pApp]);

  const entry = getFolderEntry(folder.id) ?? null;
  const atoms = entry !== null ? sortAtoms(entry.atoms, order, entry.tooManyForSort, folder) : [];
  const rowHeight = finePointer.value ? 36 : 44;
  const activeIdx = useMemo(() => {
    if (atoms.length === 0) return -1;
    if (focusedId === null) return 0;
    const hit = atoms.findIndex(a => a.id === focusedId);
    return hit >= 0 ? hit : 0;
  }, [atoms, focusedId]);

  const listTitle = nameOf(folder);
  const isWaiting = pApp === null && (entry === null || entry.loading || entry.loadingSort);
  const failed = entry?.failed ?? null;
  const underUserDirs = folder.urn === "userdirs";
  const orderSeq = orderChangeSeq.value;

  const sortArrow = (col: "name" | "changed" | "kind") => {
    if (entry?.tooManyForSort) return col === "name" ? " ↑" : "";
    if (order.by !== col) return "";
    return order.dir === "asc" ? " ↑" : " ↓";
  };

  const ariaSortOf = (col: "name" | "changed" | "kind"): "ascending" | "descending" | "none" => {
    if (entry?.tooManyForSort) return col === "name" ? "ascending" : "none";
    if (order.by !== col) return "none";
    return order.dir === "asc" ? "ascending" : "descending";
  };

  const focusFolderIdx = (idx: number) => {
    const target = atoms[idx];
    if (!target) return;
    setFocusedId(target.id);
    focusRow(scrollRef.current, "data-list-id", target.id);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey) return;
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-list-id]");
    if (!row) return;
    const idx = atoms.findIndex(a => a.id === row.dataset.listId);
    if (idx === -1) return;
    const cur = atoms[idx]!;
    if (event.metaKey) {
      handleAtomsActionKey(event, [{ atom: cur, path: [...folderPath, cur] }], { inFolderPane: true });
      return;
    }
    if (event.key === "ArrowDown" && idx + 1 < atoms.length) {
      event.preventDefault();
      focusFolderIdx(idx + 1);
    } else if (event.key === "ArrowUp" && idx > 0) {
      event.preventDefault();
      focusFolderIdx(idx - 1);
    } else if (event.key === "Home" && atoms.length > 0) {
      event.preventDefault();
      focusFolderIdx(0);
    } else if (event.key === "End" && atoms.length > 0) {
      event.preventDefault();
      focusFolderIdx(atoms.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen(cur);
    } else {
      handleAtomsActionKey(event, [{ atom: cur, path: [...folderPath, cur] }], { inFolderPane: true });
    }
  };

  return (
    <div
      class="atoms-list-pane explorer-folder-pane"
      tabIndex={-1}
      data-main=""
      data-print=""
      onFocusIn={noteAtomsContainerFocus}
      onPointerDown={noteAtomsRowPointerDown}
      onMouseDown={ev => {
        if (ev.detail > 1) ev.preventDefault();
      }}
    >
      {showTooManySortNotice(entry, order) ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {pApp !== null ? (
        <div class="atoms-protected-scroll" ref={scrollRef}>
          <ProtectedChildren
            listed={protectedState.listed}
            label={listTitle}
            whole
            showHeaderOpen
            onMore={() => void protectedState.loadMore()}
          />
        </div>
      ) : isWaiting ? (
        <Waiting />
      ) : failed !== null ? (
        notice.value?.tone === "failure" ? null : entry?.failedRetryable ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void ensureFolderLoaded(folder.id, true) }}>
            {failed}
          </Banner>
        ) : (
          <Empty>{failed}</Empty>
        )
      ) : atoms.length === 0 ? (
        <EmptyOf atom={folder} whole make={make} />
      ) : (
        <VirtualList
          items={atoms}
          keyOf={a => a.id}
          rowHeight={rowHeight}
          role="grid"
          ariaLabel={listTitle}
          ariaRowCount={entry !== null && entry.next !== null ? -1 : atoms.length + 1}
          className="atoms-list-grid"
          scrollRef={scrollRef}
          focusedIndex={activeIdx >= 0 ? activeIdx : undefined}
          resetScrollKey={orderSeq}
          onNearEnd={entry !== null && entry.next !== null ? () => void loadMoreFolder(folder.id) : undefined}
          onKeyDown={onKeyDown}
          header={<ListHeader sortArrow={sortArrow} ariaSortOf={ariaSortOf} />}
          footer={
            entry !== null && entry.next !== null ? (
              <div class="atoms-more">
                {entry.moreError ? <Banner tone="failure">{entry.moreError}</Banner> : null}
                <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(folder.id)}>
                  Load more
                </Button>
              </div>
            ) : null
          }
          renderRow={(atom: AtomSeen, idx: number) => {
            const menuOpen = isMenuOpenFor(atom.id);
            const roving = idx === activeIdx || (activeIdx === -1 && idx === 0);
            const when = atom.updated_at ? saidWhenFully(atom.updated_at) : "";
            const rawBy = changedByOf(atom.updated_by, atom.updated_via);
            const by = rawBy.isYou ? "" : rawBy.short;
            const kind = kindLabelOf(atom, folder);
            const isDraft = drafts.has(atom.id);
            const openRowMenu = (anchor: { x: number; y: number } | { el: HTMLElement }, returnFocus: HTMLElement | null) => {
              openAtomMenu({ targets: [{ atom, path: [...folderPath, atom] }], anchor, returnFocus, inFolderPane: true });
            };
            return (
              <div
                class={`atoms-list-row${menuOpen ? " menu-open" : ""}`}
                role="row"
                aria-rowindex={idx + 2}
                tabIndex={roving ? 0 : -1}
                data-list-id={atom.id}
                onFocus={() => setFocusedId(atom.id)}
                onMouseDown={ev => {
                  if (ev.detail > 1) ev.preventDefault();
                }}
                onClick={ev => {
                  if (consumeLongPress()) return;
                  if (ev.detail > 1) return;
                  onOpen(atom);
                }}
                onContextMenu={ev => {
                  ev.preventDefault();
                  const rowEl = ev.currentTarget as HTMLElement;
                  const anchor = ev.clientX === 0 && ev.clientY === 0 ? { el: rowEl } : { x: ev.clientX, y: ev.clientY };
                  openRowMenu(anchor, rowEl);
                }}
                onTouchStart={ev => {
                  const el = ev.currentTarget as HTMLElement;
                  startLongPress(ev, (x, y) => openRowMenu({ x, y }, el));
                }}
                onTouchMove={moveLongPress}
                onTouchEnd={endLongPress}
                onTouchCancel={endLongPress}
              >
                <span class="list-cell col-name" role="gridcell">
                  <AtomKindIcon kind={iconKindOf(atom, folder)} />
                  <span class="list-name-text">
                    <bdi dir="auto">{plainShown(nameOf(atom, underUserDirs))}</bdi>
                  </span>
                  {isDraft ? <span class="tree-draft">Draft</span> : null}
                </span>
                <span class="list-cell col-changed" role="gridcell">
                  {when}
                </span>
                <span class="list-cell col-by" role="gridcell">
                  {rawBy.isAgent && by !== "" ? (
                    <span class="by-agent" title={rawBy.byTitle}>
                      <AgentIcon small />
                      {rawBy.hiddenAgent ? <span class="visually-hidden">agent </span> : null}
                      <span class="by-agent-name">
                        <bdi dir="auto">{plainShown(by)}</bdi>
                      </span>
                    </span>
                  ) : (
                    <bdi dir="auto">{plainShown(by)}</bdi>
                  )}
                </span>
                <span class="list-cell col-kind" role="gridcell">
                  {kind}
                </span>
                <span class="list-cell col-actions" role="gridcell">
                  <MoreButton
                    variant="row"
                    label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                    hiddenFromTree
                    onClick={ev => {
                      ev.stopPropagation();
                      const btn = ev.currentTarget as HTMLElement;
                      openRowMenu({ el: btn }, btn);
                    }}
                  />
                </span>
              </div>
            );
          }}
        />
      )}
    </div>
  );
}

export function AtomsList() {
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const path = way.value;
  const folder = path.at(-1) ?? null;
  const above = path.at(-2);
  const pApp = folder !== null ? protectedAppOf(folder, above) : null;
  const protectedState = useProtectedChildren(pApp !== null ? folder!.id : null, pApp, scrollRef);

  const order = atomsOrder.value;
  const drafts = draftIds.value;
  const activeId = chosenId.value;
  void foldersVersion.value;
  useSelectionOfFolder(folder?.id ?? null);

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

  const rowHeight = finePointer.value ? 36 : 44;

  const focusIndex = (idx: number) => {
    const atom = atoms[idx];
    if (atom === undefined) return;
    const el = scrollRef.current;
    if (el !== null) {
      const top = idx * rowHeight;
      const bottom = top + rowHeight;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
    }
    selectAtom(atom, { parentPath: path });
    focusRow(scrollRef.current, "data-list-id", atom.id);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey) return;
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>("[data-list-id]");
    if (row === null || row === undefined) return;
    const id = row.dataset.listId;
    const idx = atoms.findIndex(a => a.id === id);
    if (idx === -1) return;
    const cur = atoms[idx]!;
    if (event.metaKey) {
      const targets = targetsForAction(cur, atoms, a => [...path, a]);
      handleAtomsActionKey(event, targets);
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (idx + 1 < atoms.length) focusIndex(idx + 1);
      else if (activeId === null) focusIndex(idx);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (idx > 0) focusIndex(idx - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (atoms.length > 0) focusIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      if (atoms.length > 0) focusIndex(atoms.length - 1);
    } else if (event.key === "ArrowRight") {
      if (isFolder(cur)) {
        event.preventDefault();
        enterFolder(cur, path);
      }
    } else if (event.key === "ArrowLeft") {
      if (path.length > 0 && !(focusShown.value && folder?.id === focusOn.value?.id)) {
        event.preventDefault();
        up({ place: "atoms", id: above?.id ?? null });
      }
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

  const listTitle = folder !== null ? nameOf(folder) : "Atoms";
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
    containerRef: paneRef,
    scrollContainerRef: scrollRef,
    deps: [folder?.id, activeId, atoms.length, foldersVersion.value],
    resolveTarget: () => {
      if (atoms.length === 0) return null;
      const chosenIdx = activeId !== null ? atoms.findIndex(a => a.id === activeId) : -1;
      const targetIdx = chosenIdx >= 0 ? chosenIdx : 0;
      const target = atoms[targetIdx];
      if (target === undefined) return null;
      const scroller = scrollRef.current;
      const top = targetIdx * rowHeight;
      const bottom = top + rowHeight;
      const nextScrollTop =
        scroller !== null && (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight)
          ? Math.max(0, top - Math.floor(scroller.clientHeight / 3))
          : (scroller?.scrollTop ?? 0);
      return {
        scrollTop: nextScrollTop,
        query: () => scrollRef.current?.querySelector<HTMLElement>(`[data-list-id="${CSS.escape(target.id)}"]`) ?? null,
      };
    },
  });

  const sortArrow = (col: "name" | "changed" | "kind") => {
    if (entry?.tooManyForSort) return col === "name" ? " ↑" : "";
    if (order.by !== col) return "";
    return order.dir === "asc" ? " ↑" : " ↓";
  };

  const ariaSortOf = (col: "name" | "changed" | "kind"): "ascending" | "descending" | "none" => {
    if (entry?.tooManyForSort) return col === "name" ? "ascending" : "none";
    if (order.by !== col) return "none";
    return order.dir === "asc" ? "ascending" : "descending";
  };

  const selSet = selectedIds.value;
  const selectedTargets =
    selSet.size >= 2 ? atoms.filter(a => selSet.has(a.id)).map(a => ({ atom: a, path: [...path, a] })) : [];

  useSelectionTargets(selSet.size >= 2 ? selectedTargets : null);

  const infoOpenNow = isInfoPanelOpen();
  const listPaneEl = (
        <div
          class="atoms-list-pane"
          ref={paneRef}
          tabIndex={-1}
          data-main=""
          data-print=""
          onFocusIn={noteAtomsContainerFocus}
          onPointerDown={noteAtomsRowPointerDown}
          onKeyDown={ev => {
            if (ev.target === paneRef.current && ev.key === "ArrowLeft" && path.length > 0) {
              ev.preventDefault();
              up({ place: "atoms", id: above?.id ?? null });
            }
          }}
        >
          {pApp !== null ? (
            <div class="atoms-protected-scroll" ref={scrollRef}>
              <ProtectedChildren
                listed={protectedState.listed}
                label={listTitle}
                whole
                showHeaderOpen
                onMore={() => void protectedState.loadMore()}
              />
            </div>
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
            <VirtualList
              items={atoms}
              keyOf={a => a.id}
              rowHeight={rowHeight}
              role="grid"
              ariaLabel={listTitle}
              ariaRowCount={entry !== null && entry.next !== null ? -1 : atoms.length + 1}
              className="atoms-list-grid"
              scrollRef={scrollRef}
              focusedIndex={activeIdx >= 0 ? activeIdx : undefined}
              resetScrollKey={orderSeq}
              onNearEnd={folder !== null && entry !== null && entry.next !== null ? () => void loadMoreFolder(folder.id) : undefined}
              onKeyDown={onKeyDown}
              header={<ListHeader sortArrow={sortArrow} ariaSortOf={ariaSortOf} />}
              footer={
                entry !== null && entry.next !== null && folder !== null ? (
                  <div class="atoms-more">
                    {entry.moreError ? <Banner tone="failure">{entry.moreError}</Banner> : null}
                    <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(folder.id)}>
                      Load more
                    </Button>
                  </div>
                ) : null
              }
              renderRow={(atom: AtomSeen, idx: number) => {
                const multi = isMultiSelected(atom.id);
                const selected = selSet.size > 0 ? multi : activeId === atom.id;
                const menuOpen = isMenuOpenFor(atom.id);
                const roving = idx === activeIdx || (activeIdx === -1 && idx === 0);
                const isDir = isFolder(atom);
                const when = atom.updated_at ? saidWhenFully(atom.updated_at) : "";
                const rawBy = changedByOf(atom.updated_by, atom.updated_via);
                const by = rawBy.isYou ? "" : rawBy.short;
                const kind = kindLabelOf(atom, folder ?? undefined);
                const isDraft = drafts.has(atom.id);
                const openRowMenu = (anchor: { x: number; y: number } | { el: HTMLElement }, returnFocus: HTMLElement | null) => {
                  if (!multi) {
                    clearSelection();
                    selectAtom(atom, { parentPath: path });
                  }
                  const targets = targetsForAction(atom, atoms, a => [...path, a]);
                  openAtomMenu({ targets, anchor, returnFocus });
                };
                return (
                  <div
                    class={`atoms-list-row${selected ? " selected" : ""}${menuOpen ? " menu-open" : ""}`}
                    role="row"
                    aria-rowindex={idx + 2}
                    aria-selected={selected ? "true" : "false"}
                    tabIndex={roving ? 0 : -1}
                    data-list-id={atom.id}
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
                      const rowEl = ev.currentTarget as HTMLElement;
                      const anchor = ev.clientX === 0 && ev.clientY === 0 ? { el: rowEl } : { x: ev.clientX, y: ev.clientY };
                      openRowMenu(anchor, rowEl);
                    }}
                    onTouchStart={ev => {
                      const el = ev.currentTarget as HTMLElement;
                      startLongPress(ev, (x, y) => openRowMenu({ x, y }, el));
                    }}
                    onTouchMove={moveLongPress}
                    onTouchEnd={endLongPress}
                    onTouchCancel={endLongPress}
                    onDblClick={() => {
                      if (isDir) enterFolder(atom, path);
                      else openAtom(atom, path);
                    }}
                  >
                    <span class="list-cell col-name" role="gridcell">
                      <AtomKindIcon kind={iconKindOf(atom, folder ?? undefined)} />
                      <span class="list-name-text">
                        <bdi dir="auto">{plainShown(nameOf(atom, underUserDirs))}</bdi>
                      </span>
                      {isDraft ? <span class="tree-draft">Draft</span> : null}
                    </span>
                    <span class="list-cell col-changed" role="gridcell">
                      {when}
                    </span>
                    <span class="list-cell col-by" role="gridcell">
                      {rawBy.isAgent && by !== "" ? (
                        <span class="by-agent" title={rawBy.byTitle}>
                          <AgentIcon small />
                          {rawBy.hiddenAgent ? <span class="visually-hidden">agent </span> : null}
                          <span class="by-agent-name">
                            <bdi dir="auto">{plainShown(by)}</bdi>
                          </span>
                        </span>
                      ) : (
                        <bdi dir="auto">{plainShown(by)}</bdi>
                      )}
                    </span>
                    <span class="list-cell col-kind" role="gridcell">
                      {kind}
                    </span>
                    <span class="list-cell col-actions" role="gridcell">
                      <MoreButton
                        variant="row"
                        label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                        hiddenFromTree
                        onClick={ev => {
                          ev.stopPropagation();
                          openRowMenu({ el: ev.currentTarget as HTMLElement }, ev.currentTarget as HTMLElement);
                        }}
                      />
                    </span>
                  </div>
                );
              }}
            />
          )}
        </div>
  );

  return (
    <>
      <AtomsBar path={folderPath} canMake={making.may} newPending={making.pending} onMake={making.open} onMakeFile={making.openFile} protectedAction={protectedAction} />
      <AtomsBanners waiting={false} />
      {showTooManySortNotice(entry, order) ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {making.sheet}
      <Split
        name="info"
        side="end"
        own="var(--info-width)"
        min="var(--info-min)"
        restMin="var(--list-min)"
        label="Width of Info"
        controlsId="atoms-info-pane"
        class="atoms-body-split"
        print
        pane={infoOpenNow ? <AtomsInfoPanel /> : null}
      >
        {listPaneEl}
        <ActionsWaitingOverlay inline />
      </Split>
    </>
  );
}

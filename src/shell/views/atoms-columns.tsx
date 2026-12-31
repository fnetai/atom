// UX1, UX4, UX10, UX11, UX20: Columns view — horizontal scrolling folder columns powered by
// the shared light-list store (`?fields=light`), with virtualized listbox rows and a right-hand
// preview/information pane offering Open and Read in Explorer (Space).

import { batch } from "@preact/signals";
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { again, go } from "../address";
import {
  TOO_MANY_SORT_SENTENCE,
  columnsInfoOpen,
  draftIds,
  ensureFolderLoaded,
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
import { levels, mineOnly } from "../first-level";
import { focusedAtomOn, focusShown } from "../focus";
import { iconKindOf, isFolder, isProtectedFolder, protectedAppOf, type ProtectedApp } from "../kinds";
import { markKeyRepeatNavigation } from "../live";
import { nameOf } from "../names";
import { scrolled } from "../panes";
import { putBackPane } from "../panes-back";
import { atomsOrder, showSystemAtoms } from "../prefs";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel, useProtectedChildren } from "../protected";
import { atomsOpen, chosenAtom, chosenId, me, notice, way, type AtomSeen } from "../state";
import { Banner, Button, Chevron, InfoIcon, Pane, Section, Waiting } from "../ui/components";
import { Empty, EmptyView } from "../ui/empty-view";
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
  openBinPlace,
  selectRange,
  selectedIds,
  startLongPress,
  targetsForAction,
  toggleMultiSelect,
} from "../atoms-actions";
import { MoreButton } from "../ui/action-menu";
import { AtomKindIcon, BinIcon } from "../ui/icons";
import { finePointer } from "../ui/atoms-layout";
import { focusRow } from "../ui/row-focus";
import { SplitHandle, readPaneWidth } from "../ui/split";
import { VirtualList } from "../ui/virtual-list";
import { useSystemUpdate } from "../update-data";
import { useUpdateSheetOpener } from "./update-sheet-load";
import { said } from "../words";
import { AtomsBanners, AtomsBar, EmptyOf, MoreFooter, MultiSelectInfoPanel, ProtectedChildren, activeFolderPath, useAtomsPlaceFocus, useNewFolder } from "./atoms-chrome";
import { useSelectionTargets } from "./atoms-selection-bar";
import { Inspector } from "./inspector";

function chooseInColumn(depth: number, atom: AtomSeen, parentPath: readonly AtomSeen[]): void {
  const own = me.value?.directory ?? null;
  if (isFolder(atom)) {
    const nextWay = own !== null && atom.id === own ? [atom] : [...way.value.slice(0, depth), atom];
    go({ place: "atoms", id: atom.id }, { chosen: atom.id, open: false }, false, null, scrolled(), () => {
      batch(() => {
        way.value = nextWay;
        chosenId.value = atom.id;
        chosenAtom.value = atom;
        atomsOpen.value = false;
      });
    });
    void ensureFolderLoaded(atom.id);
    return;
  }
  // File chosen in column `depth`: trim `way` back to its parent folder and keep choice on this file.
  const folderWay = way.value.slice(0, depth);
  const currentEnd = way.value.at(-1)?.id ?? null;
  const parentEnd = folderWay.at(-1)?.id ?? null;
  if (currentEnd !== parentEnd) {
    go({ place: "atoms", id: parentEnd }, { chosen: atom.id, open: false }, false, null, scrolled(), () => {
      way.value = folderWay;
      chosenId.value = atom.id;
      chosenAtom.value = atom;
    });
  } else {
    selectAtom(atom, { parentPath });
  }
}

let pendingFocusColumnId: string | null = null;

function adjacentColumn(el: Element | null, dir: "prev" | "next"): HTMLElement | null {
  let cur = dir === "prev" ? el?.previousElementSibling : el?.nextElementSibling;
  while (cur !== null && cur !== undefined) {
    if (cur.classList.contains("column")) return cur as HTMLElement;
    cur = dir === "prev" ? cur.previousElementSibling : cur.nextElementSibling;
  }
  return null;
}

function useColumnPaneStyle(
  colRef: RefObject<HTMLDivElement | null>,
  colName: string | undefined,
): Record<string, string> | undefined {
  const prevNameRef = useRef<string | undefined>(colName);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    prevNameRef.current = colName;
  }, [colName]);
  if (mountedRef.current && prevNameRef.current === colName && colRef.current !== null) {
    const cur = colRef.current.style.getPropertyValue("--split-w");
    return cur ? { "--split-w": cur } : undefined;
  }
  const stored = readPaneWidth(colName);
  return stored !== null ? { "--split-w": `${stored}rem` } : undefined;
}

function ColumnKeyNav(
  event: KeyboardEvent,
  items: readonly AtomSeen[],
  container: HTMLElement | null,
  depth: number,
  parentPath: readonly AtomSeen[],
  rowHeight: number,
): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.shiftKey) return;
  const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-col-id]");
  if (row === null || row === undefined || container === null) return;
  const id = row.dataset.colId;
  const idx = items.findIndex(a => a.id === id);
  if (idx === -1) return;
  const cur = items[idx]!;
  if (event.metaKey) {
    const targets = targetsForAction(cur, items, a => [...parentPath, a]);
    handleAtomsActionKey(event, targets);
    return;
  }

  const stepTo = (nextIdx: number) => {
    const target = items[nextIdx];
    if (target === undefined) return;
    const top = nextIdx * rowHeight;
    const bottom = top + rowHeight;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
    chooseInColumn(depth, target, parentPath);
    focusRow(container, "data-col-id", target.id);
  };

  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (event.repeat) markKeyRepeatNavigation();
    if (idx + 1 < items.length) stepTo(idx + 1);
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (event.repeat) markKeyRepeatNavigation();
    if (idx > 0) stepTo(idx - 1);
    return;
  }
  if (event.key === "Home") {
    event.preventDefault();
    if (items.length > 0) stepTo(0);
    return;
  }
  if (event.key === "End") {
    event.preventDefault();
    if (items.length > 0) stepTo(items.length - 1);
    return;
  }

  const rtl = getComputedStyle(container).direction === "rtl";
  const prevKey = rtl ? "ArrowRight" : "ArrowLeft";
  const nextKey = rtl ? "ArrowLeft" : "ArrowRight";

  if (event.key === prevKey) {
    event.preventDefault();
    const col = container.closest<HTMLElement>(".column");
    const prevCol = adjacentColumn(col, "prev");
    const target =
      prevCol?.querySelector<HTMLElement>(".col-row.selected, .col-row.ancestor") ??
      prevCol?.querySelector<HTMLElement>('[tabindex="0"]') ??
      prevCol?.querySelector<HTMLElement>("[data-col-id]") ??
      null;
    if (target !== null) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    return;
  }

  if (event.key === nextKey) {
    event.preventDefault();
    if (isFolder(cur)) {
      const col = container.closest<HTMLElement>(".column");
      const nextCol = adjacentColumn(col, "next");
      const inWay = way.value[depth]?.id === cur.id;
      if (inWay && nextCol !== null) {
        const target =
          nextCol.querySelector<HTMLElement>(".col-row.selected, .col-row.ancestor") ??
          nextCol.querySelector<HTMLElement>('[tabindex="0"]') ??
          nextCol.querySelector<HTMLElement>("[data-col-id]") ??
          null;
        if (target !== null) {
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
        } else {
          pendingFocusColumnId = cur.id;
        }
      } else {
        pendingFocusColumnId = cur.id;
        chooseInColumn(depth, cur, parentPath);
      }
    }
    return;
  }

  if (event.key === " ") {
    event.preventDefault();
    selectAtom(cur, { parentPath });
    switchAtomsView("explorer");
    return;
  }

  if (event.key === "Enter") {
    event.preventDefault();
    if (isFolder(cur)) chooseInColumn(depth, cur, parentPath);
    else openAtom(cur, parentPath);
    return;
  }

  const targets = targetsForAction(cur, items, a => [...parentPath, a]);
  handleAtomsActionKey(event, targets);
}

function FirstLevelColumn({ chosen }: { chosen?: AtomSeen }) {
  const ref = useRef<HTMLDivElement>(null);
  const lv = levels.value;
  const showSys = showSystemAtoms.value;
  const update = useSystemUpdate(showSys && lv?.vault === true);
  const updateSheet = useUpdateSheetOpener();
  const hasUpdate = showSys && update !== null && update.available !== null;
  const hasTooOld = showSys && update?.notice === "system.too_old" && typeof update.message === "string";

  useLayoutEffect(() => {
    if (lv !== null) putBackPane(ref.current?.closest<HTMLElement>("[data-pane]") ?? null);
  }, [lv !== null]);

  if (lv === null) return <Waiting />;
  const personal: AtomSeen[] = [...(lv.mine ? [lv.mine] : []), ...lv.others];
  const system: AtomSeen[] = showSys ? lv.system : [];
  const roots: AtomSeen[] = [...personal, ...system];
  if (roots.length === 0 && !hasUpdate && !hasTooOld) {
    return (
      <EmptyView title="No atoms yet" sign="atoms">
        Atoms you keep will be here.
      </EmptyView>
    );
  }

  const activeId = chosenId.value ?? chosen?.id ?? null;
  const rowHeight = finePointer.value ? 30 : 44;

  const renderRoot = (atom: AtomSeen, idx: number) => {
    const isSelected = activeId === atom.id;
    const isAncestor = !isSelected && chosen?.id === atom.id;
    const roving = isSelected || isAncestor || (activeId === null && chosen === undefined && idx === 0);
    const dir = isFolder(atom);
    return (
      <button
        key={atom.id}
        type="button"
        class={`col-row${isSelected ? " selected" : isAncestor ? " ancestor" : ""}`}
        role="option"
        aria-selected={isSelected ? "true" : "false"}
        aria-posinset={idx + 1}
        aria-setsize={roots.length}
        tabIndex={roving ? 0 : -1}
        data-col-id={atom.id}
        data-live-id={atom.id}
        onClick={() => chooseInColumn(0, atom, [])}
      >
        <AtomKindIcon kind={iconKindOf(atom)} />
        <span class="col-row-name">
          <bdi dir="auto">{plainShown(nameOf(atom))}</bdi>
        </span>
        {dir ? <Chevron /> : null}
      </button>
    );
  };

  return (
    <div class="col-list first-level" ref={ref}>
      {personal.length > 0 ? (
        <div
          role="listbox"
          aria-label="Atoms"
          onKeyDown={ev => ColumnKeyNav(ev, roots, ref.current, 0, [], rowHeight)}
        >
          {personal.map((atom, idx) => renderRoot(atom, idx))}
        </div>
      ) : null}
      {system.length > 0 ? (
        <Section id="atoms-system" title="System" options>
          <div
            role="listbox"
            aria-labelledby="atoms-system"
            onKeyDown={ev => ColumnKeyNav(ev, roots, ref.current, 0, [], rowHeight)}
          >
            {system.map((atom, idx) => renderRoot(atom, personal.length + idx))}
          </div>
        </Section>
      ) : null}
      {hasUpdate && update.available ? (
        <>
          <button
            type="button"
            class="col-row"
            aria-disabled={updateSheet.loading || undefined}
            aria-busy={updateSheet.loading || undefined}
            onClick={updateSheet.open}
          >
            <InfoIcon />
            <span class="col-row-name">{`avioos ${update.available.version} is out`}</span>
            {updateSheet.slowLoading ? (
              <span class="spinner" aria-hidden="true" />
            ) : (
              <Chevron />
            )}
          </button>
          {updateSheet.error !== null ? (
            <div ref={updateSheet.bannerRef}>
              <Banner tone="failure">{updateSheet.error}</Banner>
            </div>
          ) : null}
        </>
      ) : null}
      {hasTooOld && update?.message ? <Banner tone="info">{update.message}</Banner> : null}
      <hr class="bin-nav-sep" />
      <button type="button" class="col-row" data-bin-nav="" onClick={openBinPlace}>
        <BinIcon />
        <span class="col-row-name">Bin</span>
      </button>
      {updateSheet.Sheet !== null && update?.available ? (
        <updateSheet.Sheet
          available={update.available}
          notice={update.notice}
          managed={update.managed}
          onClose={updateSheet.close}
        />
      ) : null}
    </div>
  );
}

function ProtectedColumn({
  parent,
  app,
  colIdx,
  isLastCol,
  containerRef,
  restMin,
  dividerTabIndex,
  onFocusCol,
  onHoldForCol,
}: {
  parent: AtomSeen;
  app: ProtectedApp;
  colIdx: number;
  isLastCol: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  restMin?: string;
  dividerTabIndex: number;
  onFocusCol: () => void;
  onHoldForCol: (col: HTMLElement | null, event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
}) {
  const colRef = useRef<HTMLDivElement>(null);
  const colName = colIdx < 8 ? `column-${colIdx}` : undefined;
  const domId = `atoms-col-${colIdx}`;
  const colStyle = useColumnPaneStyle(colRef, colName);
  const { listed, loadMore } = useProtectedChildren(parent.id, app, colRef);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (listed !== null) putBackPane(colRef.current);
  }, [listed !== null]);
  const items = listed !== null && "items" in listed ? listed.items : [];
  const active = focusedId !== null && items.some(i => i.id === focusedId) ? focusedId : (items[0]?.id ?? null);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-live-id]");
    if (row === null || row === undefined || colRef.current === null) return;
    const idx = items.findIndex(i => i.id === row.dataset.liveId);
    if (idx === -1) return;
    const focusIdx = (next: number) => {
      const target = items[next];
      if (target === undefined) return;
      setFocusedId(target.id);
      const el = colRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(target.id)}"]`);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    const rtl = getComputedStyle(colRef.current).direction === "rtl";
    const prevKey = rtl ? "ArrowRight" : "ArrowLeft";
    const nextKey = rtl ? "ArrowLeft" : "ArrowRight";
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (idx + 1 < items.length) focusIdx(idx + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (idx > 0) focusIdx(idx - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (items.length > 0) focusIdx(0);
    } else if (event.key === "End") {
      event.preventDefault();
      if (items.length > 0) focusIdx(items.length - 1);
    } else if (event.key === nextKey) {
      event.preventDefault();
    } else if (event.key === prevKey) {
      event.preventDefault();
      const prevCol = adjacentColumn(colRef.current, "prev");
      const target =
        prevCol?.querySelector<HTMLElement>(".col-row.selected, .col-row.ancestor") ??
        prevCol?.querySelector<HTMLElement>('[tabindex="0"]') ??
        prevCol?.querySelector<HTMLElement>("[data-col-id]") ??
        null;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  return (
    <>
      <Pane
        id={`column:${parent.id}`}
        domId={domId}
        label={nameOf(parent)}
        print={isLastCol}
        class={isLastCol ? "column last" : "column"}
        paneRef={colRef}
        style={colStyle}
      >
        <div onKeyDown={onKeyDown} onFocusIn={onFocusCol}>
          <ProtectedChildren
            listed={listed}
            label={nameOf(parent)}
            whole={false}
            showHeaderOpen={false}
            tabIndexFor={id => (id === active ? 0 : -1)}
            onMore={() => void loadMore()}
          />
        </div>
      </Pane>
      <SplitHandle
        name={colName}
        side="start"
        own="var(--column-width)"
        min="var(--pane-min)"
        restMin={restMin}
        label={`Width of ${plainShown(nameOf(parent))}`}
        controlsId={domId}
        paneRef={colRef}
        containerRef={containerRef}
        class={isLastCol ? "last" : undefined}
        tabIndex={dividerTabIndex}
        onFocus={onFocusCol}
        onHold={(event, panePx) => onHoldForCol(colRef.current, event, panePx)}
      />
    </>
  );
}

function FolderColumn({
  parent,
  depth,
  parentPath,
  isLast,
  make,
  colIdx,
  isLastCol,
  containerRef,
  restMin,
  dividerTabIndex,
  onFocusCol,
  onHoldForCol,
}: {
  parent: AtomSeen;
  depth: number;
  parentPath: readonly AtomSeen[];
  isLast: boolean;
  make?: () => void;
  colIdx: number;
  isLastCol: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  restMin?: string;
  dividerTabIndex: number;
  onFocusCol: () => void;
  onHoldForCol: (col: HTMLElement | null, event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  const colName = colIdx < 8 ? `column-${colIdx}` : undefined;
  const domId = `atoms-col-${colIdx}`;
  const colStyle = useColumnPaneStyle(paneRef, colName);
  const order = atomsOrder.value;
  const orderSeq = orderChangeSeq.value;
  const resetOrderRef = useRef(orderSeq);
  const drafts = draftIds.value;
  void foldersVersion.value;

  useEffect(() => {
    void ensureFolderLoaded(parent.id);
  }, [parent.id]);

  const entry = getFolderEntry(parent.id);
  const isWaiting = entry === undefined || entry.loading || entry.loadingSort;
  useEffect(() => {
    if (orderSeq === resetOrderRef.current || isWaiting) return;
    resetOrderRef.current = orderSeq;
    if (isLast && paneRef.current !== null) paneRef.current.scrollTop = 0;
  }, [orderSeq, isWaiting, isLast]);
  const items = useMemo(
    () => (entry ? sortAtoms(entry.atoms, order, entry.tooManyForSort, parent) : []),
    [entry, order, parent],
  );

  useLayoutEffect(() => {
    if (entry !== undefined && !entry.loading) {
      putBackPane(paneRef.current);
    }
  }, [entry !== undefined && !entry.loading]);

  useEffect(() => {
    if (pendingFocusColumnId !== parent.id || items.length === 0) return;
    const first = paneRef.current?.querySelector<HTMLElement>("[data-col-id]");
    if (first !== null && first !== undefined) {
      pendingFocusColumnId = null;
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [parent.id, items.length]);

  const ancestorInCol = way.value[depth];
  const activeId = chosenId.value;
  const activeIdx = useMemo(() => {
    if (activeId !== null) {
      const hit = items.findIndex(a => a.id === activeId);
      if (hit >= 0) return hit;
    }
    if (ancestorInCol !== undefined) {
      const hit = items.findIndex(a => a.id === ancestorInCol.id);
      if (hit >= 0) return hit;
    }
    return items.length > 0 ? 0 : -1;
  }, [items, activeId, ancestorInCol?.id]);

  const rowHeight = finePointer.value ? 30 : 44;
  const whole =
    mineOnly.value &&
    depth === 1 &&
    way.value.length === 1 &&
    entry !== undefined &&
    !entry.loading &&
    entry.atoms.length === 0 &&
    entry.next === null;
  const underUserDirs = parent.urn === "userdirs";

  const colClass = whole ? "column whole last" : isLastCol ? "column last" : "column";
  return (
    <>
      <Pane
        id={`column:${parent.id}`}
        domId={domId}
        label={nameOf(parent)}
        print={isLastCol}
        class={colClass}
        paneRef={paneRef}
        style={colStyle}
      >
        {entry === undefined || entry.loading || entry.loadingSort ? (
          <Waiting />
        ) : entry.failed !== null ? (
          notice.value?.tone === "failure" ? null : entry.failedRetryable ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
              {entry.failed}
            </Banner>
          ) : (
            <Empty>{entry.failed}</Empty>
          )
        ) : items.length === 0 && entry.next === null ? (
          <EmptyOf atom={parent} whole={whole} make={whole ? make : undefined} />
        ) : items.length === 0 && entry.next !== null ? (
          <div class="atoms-more">
            {entry.moreError !== null ? (
              <Banner tone="failure" action={{ label: "Try again", busy: entry.loadingMore, onClick: () => void loadMoreFolder(parent.id) }}>
                {entry.moreError}
              </Banner>
            ) : (
              <>
                <Empty>Nothing to show yet.</Empty>
                <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(parent.id)}>
                  Load more
                </Button>
              </>
            )}
          </div>
        ) : (
          <VirtualList
            items={items}
            keyOf={a => a.id}
            rowHeight={rowHeight}
            role="listbox"
            ariaLabel={nameOf(parent)}
            className="col-vlist"
            scrollContainerRef={paneRef}
            focusedIndex={activeIdx >= 0 ? activeIdx : undefined}
            anchorKey={!isLast && orderSeq !== resetOrderRef.current ? (ancestorInCol?.id ?? null) : null}
            resetScrollKey={isLast ? orderSeq : undefined}
            onNearEnd={entry.next !== null ? () => void loadMoreFolder(parent.id) : undefined}
            onKeyDown={ev => ColumnKeyNav(ev, items, paneRef.current, depth, parentPath, rowHeight)}
            footer={entry.next !== null ? <MoreFooter entry={entry} folderId={parent.id} /> : null}
            renderRow={(atom, idx) => {
              const multi = isMultiSelected(atom.id);
              const isSelected = selectedIds.value.size > 0 ? multi : activeId === atom.id;
              const isAncestor = !isSelected && ancestorInCol?.id === atom.id;
              const menuOpen = isMenuOpenFor(atom.id);
              const roving = idx === activeIdx || (activeIdx === -1 && idx === 0);
              const dir = isFolder(atom);
              const locked = isProtectedFolder(atom, parent);
              const isDraft = drafts.has(atom.id);
              const openRowMenu = (anchor: { x: number; y: number } | { el: HTMLElement }, returnFocus: HTMLElement | null) => {
                if (!multi) {
                  clearSelection();
                  chooseInColumn(depth, atom, parentPath);
                }
                const targets = targetsForAction(atom, items, a => [...parentPath, a]);
                openAtomMenu({ targets, anchor, returnFocus });
              };
              return (
                <div
                  role="presentation"
                  class={`col-row-wrap${isSelected ? " selected" : isAncestor ? " ancestor" : ""}${menuOpen ? " menu-open" : ""}`}
                  onFocusIn={onFocusCol}
                  onContextMenu={ev => {
                    ev.preventDefault();
                    const rowEl = ev.currentTarget.querySelector<HTMLElement>(".col-row");
                    const anchor = ev.clientX === 0 && ev.clientY === 0 && rowEl !== null ? { el: rowEl } : { x: ev.clientX, y: ev.clientY };
                    openRowMenu(anchor, rowEl);
                  }}
                  onTouchStart={ev => {
                    const rowEl = ev.currentTarget.querySelector<HTMLElement>(".col-row");
                    startLongPress(ev, (x, y) => openRowMenu({ x, y }, rowEl));
                  }}
                  onTouchMove={moveLongPress}
                  onTouchEnd={endLongPress}
                  onTouchCancel={endLongPress}
                >
                  <button
                    type="button"
                    class={`col-row${isSelected ? " selected" : isAncestor ? " ancestor" : ""}`}
                    role="option"
                    aria-selected={isSelected ? "true" : "false"}
                    aria-posinset={idx + 1}
                    aria-setsize={entry.next !== null ? -1 : items.length}
                    tabIndex={roving ? 0 : -1}
                    data-col-id={atom.id}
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
                        selectRange(items, atom);
                        return;
                      }
                      clearSelection();
                      chooseInColumn(depth, atom, parentPath);
                    }}
                    onDblClick={() => {
                      if (!dir) openAtom(atom, parentPath);
                    }}
                  >
                    <AtomKindIcon kind={iconKindOf(atom, parent)} />
                    <span class="col-row-name">
                      <bdi dir="auto">{plainShown(nameOf(atom, underUserDirs))}</bdi>
                    </span>
                    {locked ? <span class="visually-hidden">Protected</span> : null}
                    {isDraft ? <span class="tree-draft">Draft</span> : null}
                    {dir ? <Chevron /> : null}
                  </button>
                  <MoreButton
                    variant="row"
                    label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                    hiddenFromTree
                    onClick={ev => {
                      ev.stopPropagation();
                      openRowMenu({ el: ev.currentTarget as HTMLElement }, ev.currentTarget as HTMLElement);
                    }}
                  />
                </div>
              );
            }}
          />
        )}
      </Pane>
      {whole ? null : (
        <SplitHandle
          name={colName}
          side="start"
          own="var(--column-width)"
          min="var(--pane-min)"
          restMin={restMin}
          label={`Width of ${plainShown(nameOf(parent))}`}
          controlsId={domId}
          paneRef={paneRef}
          containerRef={containerRef}
          measureSelector=".col-row-wrap"
          nameSelector=".col-row-name"
          measureExtra={(row, rootPx, measureText) => {
            const over = row.querySelector<HTMLElement>(".row-dots-btn");
            if (over === null || getComputedStyle(over).position !== "absolute") return rootPx * 0.5;
            const draft = row.querySelector<HTMLElement>(".tree-draft, .col-row-tag");
            if (draft === null) return over.offsetWidth + rootPx * 0.5;
            const cs = getComputedStyle(draft);
            const startMargin = parseFloat(cs.marginInlineStart || cs.marginLeft) || 0;
            const endMargin = parseFloat(cs.marginInlineEnd || cs.marginRight) || 0;
            const narrowDraftSpan = draft.getBoundingClientRect().width + startMargin + endMargin;
            const wideDraftSpan = measureText(draft) + (draft.classList.contains("tree-draft") ? rootPx * 0.5 : 0);
            const draftDelta = Math.max(0, wideDraftSpan - narrowDraftSpan);
            return over.offsetWidth + draftDelta + rootPx * 0.5;
          }}
          class={isLastCol ? "last" : undefined}
          tabIndex={dividerTabIndex}
          onFocus={onFocusCol}
          onHold={(event, panePx) => onHoldForCol(paneRef.current, event, panePx)}
        />
      )}
    </>
  );
}

export function AtomsColumns() {
  const path = way.value;
  const top = mineOnly.value;
  const focused = focusShown.value ? focusedAtomOn(path) : null;
  const focusIdx = focused !== null ? path.findIndex(a => a.id === focused.id) : -1;
  const inFocus = focusIdx >= 0;
  const startIdx = inFocus ? focusIdx : 0;
  const hideTop = top || inFocus;
  const atomsColumnsRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const topColRef = useRef<HTMLDivElement>(null);
  const [focusedColIdx, setFocusedColIdx] = useState<number | null>(null);
  const topColStyle = useColumnPaneStyle(topColRef, hideTop ? undefined : "column-0");
  const chosen = chosenAtom.value ?? path.at(-1) ?? null;

  // Keep the trailing column scrolled into view as the path grows deeper.
  useEffect(() => {
    const strip = columnsRef.current;
    const all = strip === null ? [] : [...strip.querySelectorAll<HTMLElement>(":scope > .column")];
    const end = all.at(-1);
    if (strip === null || end === undefined) return;
    const origin = strip.getBoundingClientRect().left - strip.scrollLeft;
    const start = (column: HTMLElement) => column.getBoundingClientRect().left - origin;
    const reach = end.getBoundingClientRect().right - origin;
    const first = all.find(column => reach - start(column) <= strip.clientWidth) ?? end;
    strip.scrollTo({
      left: Math.min(start(first), strip.scrollWidth - strip.clientWidth),
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [path.length, path.at(-1)?.id]);

  const folderPath = activeFolderPath(path);
  const making = useNewFolder(folderPath);
  const last = path.at(-1);
  const lastProtectedApp = last !== undefined ? protectedAppOf(last, path.at(-2)) : null;
  const protectedAction =
    lastProtectedApp !== null && canOpenProtectedApp(lastProtectedApp)
      ? { label: protectedOpenLabel(lastProtectedApp), onClick: () => openProtectedApp(lastProtectedApp, false) }
      : undefined;

  // Check if any visible column hit the 1,000-item sort cap when non-name-asc ordered.
  const anyTooMany = path.slice(startIdx).some(a => showTooManySortNotice(getFolderEntry(a.id)));

  const chosenPath =
    chosen === null
      ? []
      : path.some(a => a.id === chosen.id)
        ? path.slice(0, path.findIndex(a => a.id === chosen.id) + 1)
        : [...path, chosen];
  const chosenParent = chosenPath.at(-2);

  const pathLoading = path.slice(startIdx).some((a, offsetIdx) => {
    const i = startIdx + offsetIdx;
    if (!isFolder(a) || isProtectedFolder(a, i > 0 ? path[i - 1] : undefined)) return false;
    const e = getFolderEntry(a.id);
    return e === undefined || e.loading || e.loadingSort;
  });

  useAtomsPlaceFocus({
    loading: pathLoading,
    containerRef: columnsRef,
    deps: [path.map(a => a.id).join("/"), chosen?.id, chosenId.value, foldersVersion.value],
    resolveTarget: wished => {
      const host = columnsRef.current;
      if (host === null) return null;
      const targetId = chosenId.value;
      if (targetId !== null) {
        const chosenEl = host.querySelector<HTMLElement>(`[data-col-id="${CSS.escape(targetId)}"]`);
        if (chosenEl !== null) return { el: chosenEl };
        if (wished !== null) return null;
      }
      const cols = host.querySelectorAll<HTMLElement>(".column");
      const lastCol = cols[cols.length - 1] ?? null;
      const firstInLast = lastCol?.querySelector<HTMLElement>("[data-col-id]") ?? null;
      if (firstInLast !== null) return { el: firstInLast };
      return null;
    },
  });

  const panelOpen = columnsInfoOpen.value;
  const heldRef = useRef<{
    handle: HTMLElement;
    col: HTMLElement;
    colW: number;
    stripW: number;
    startScrollLeft: number;
  } | null>(null);
  const settleCleanupRef = useRef<(() => void) | null>(null);

  const clearSettle = () => {
    settleCleanupRef.current?.();
    settleCleanupRef.current = null;
  };

  useEffect(() => {
    clearSettle();
  }, [panelOpen]);

  useEffect(() => {
    return () => {
      clearSettle();
      heldRef.current = null;
      const strip = columnsRef.current;
      if (strip !== null) {
        strip.classList.remove("held");
        strip.style.removeProperty("--strip-held");
      }
    };
  }, []);

  const ensureHandleInView = (strip: HTMLElement, handle: HTMLElement) => {
    const sRect = strip.getBoundingClientRect();
    const hRect = handle.getBoundingClientRect();
    if (hRect.right > sRect.right) {
      strip.scrollLeft += hRect.right - sRect.right;
    } else if (hRect.left < sRect.left) {
      strip.scrollLeft -= sRect.left - hRect.left;
    }
  };

  const onHoldForCol = (col: HTMLElement | null, event: "start" | "move" | "end" | "cancel", panePx?: number) => {
    const strip = columnsRef.current;
    if (event === "start") {
      clearSettle();
      const handle = col?.nextElementSibling as HTMLElement | null;
      if (strip === null || col === null || handle === null || !handle.classList.contains("split-handle")) return;
      const stripW = strip.getBoundingClientRect().width;
      heldRef.current = {
        handle,
        col,
        colW: col.getBoundingClientRect().width,
        stripW,
        startScrollLeft: strip.scrollLeft,
      };
      strip.style.setProperty("--strip-held", `${stripW}px`);
      strip.classList.add("held");
      return;
    }
    const held = heldRef.current;
    if (strip === null) {
      heldRef.current = null;
      return;
    }
    if (held === null || (col !== null && held.col !== col)) {
      return;
    }
    if (event === "move") {
      if (!held.handle.isConnected || !held.col.isConnected) return;
      if (panePx !== undefined) {
        const nextStripW = Math.max(0, held.stripW + panePx - held.colW);
        strip.style.setProperty("--strip-held", `${nextStripW}px`);
      } else {
        const prevScroll = strip.scrollLeft;
        const curW = held.col.getBoundingClientRect().width;
        const nextStripW = Math.max(0, held.stripW + curW - held.colW);
        strip.style.setProperty("--strip-held", `${nextStripW}px`);
        if (strip.scrollLeft !== prevScroll) strip.scrollLeft = prevScroll;
      }
      ensureHandleInView(strip, held.handle);
      return;
    }
    heldRef.current = null;
    if (event === "cancel") {
      strip.scrollLeft = held.startScrollLeft;
      strip.classList.remove("held");
      strip.style.removeProperty("--strip-held");
      if (held.handle.isConnected) ensureHandleInView(strip, held.handle);
      return;
    }
    if (held.handle.isConnected) {
      ensureHandleInView(strip, held.handle);
    }
    if (!strip.classList.contains("held")) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      strip.classList.remove("held");
      strip.style.removeProperty("--strip-held");
      return;
    }
    const beforeW = strip.getBoundingClientRect().width;
    const at = strip.scrollLeft;
    strip.classList.remove("held");
    const afterW = strip.getBoundingClientRect().width;
    if (Math.abs(afterW - beforeW) > 0.5) {
      strip.classList.add("held");
      strip.scrollLeft = at;
      strip.classList.add("settling");
      strip.classList.remove("held");
      const finish = (ev: TransitionEvent) => {
        if (ev.target !== strip || ev.propertyName !== "max-width") return;
        clearSettle();
      };
      strip.addEventListener("transitionend", finish);
      strip.addEventListener("transitioncancel", finish);
      settleCleanupRef.current = () => {
        strip.classList.remove("settling");
        strip.removeEventListener("transitionend", finish);
        strip.removeEventListener("transitioncancel", finish);
      };
    }
    strip.style.removeProperty("--strip-held");
  };

  const selSet = selectedIds.value;
  const lastFolder = folderPath.at(-1);
  const lastFolderAtoms = lastFolder ? (getFolderEntry(lastFolder.id)?.atoms ?? []) : [];
  const selectedTargets =
    selSet.size >= 2
      ? lastFolderAtoms.filter(a => selSet.has(a.id)).map(a => ({ atom: a, path: [...folderPath, a] }))
      : [];
  useSelectionTargets(selSet.size >= 2 ? selectedTargets : null);

  const visibleCols: Array<{ kind: "protected"; atom: AtomSeen; app: ProtectedApp; pathIdx: number } | { kind: "folder"; atom: AtomSeen; pathIdx: number }> = [];
  for (let i = startIdx; i < path.length; i++) {
    const atom = path[i]!;
    const prev = i > 0 ? path[i - 1] : undefined;
    const pApp = protectedAppOf(atom, prev);
    if (pApp !== null) visibleCols.push({ kind: "protected", atom, app: pApp, pathIdx: i });
    else if (!isProtectedFolder(atom, prev) && isFolder(atom)) visibleCols.push({ kind: "folder", atom, pathIdx: i });
  }
  const offset = hideTop ? 0 : 1;
  const totalCols = offset + visibleCols.length;
  let activeDividerIdx = 0;
  if (focusedColIdx !== null && focusedColIdx >= 0 && focusedColIdx < totalCols) {
    activeDividerIdx = focusedColIdx;
  } else if (chosen !== null) {
    const wayMatch = visibleCols.findIndex(c => c.atom.id === chosen.id);
    if (wayMatch >= 0) activeDividerIdx = offset + wayMatch;
    else if (visibleCols.length > 0) activeDividerIdx = totalCols - 1;
    else activeDividerIdx = 0;
  }

  const colRestMin = panelOpen ? "var(--inspector-width)" : undefined;
  const columnsStrip = (
    <div class={panelOpen ? "columns" : "columns full"} ref={columnsRef} tabIndex={-1} data-main="last">
      {hideTop ? null : (
        <>
          <Pane
            id="column:top"
            domId="atoms-col-0"
            label="Atoms"
            print={visibleCols.length === 0}
            class={visibleCols.length === 0 ? "column last" : "column"}
            paneRef={topColRef}
            style={topColStyle}
          >
            <div onFocusIn={() => setFocusedColIdx(0)}>
              <FirstLevelColumn chosen={path[0]} />
            </div>
          </Pane>
          <SplitHandle
            name="column-0"
            side="start"
            own="var(--column-width)"
            min="var(--pane-min)"
            restMin={colRestMin}
            label="Width of Atoms"
            controlsId="atoms-col-0"
            paneRef={topColRef}
            containerRef={atomsColumnsRef}
            measureSelector=".col-row"
            nameSelector=".col-row-name"
            class={visibleCols.length === 0 ? "last" : undefined}
            tabIndex={activeDividerIdx === 0 ? 0 : -1}
            onFocus={() => setFocusedColIdx(0)}
            onHold={(event, panePx) => onHoldForCol(topColRef.current, event, panePx)}
          />
        </>
      )}
      {visibleCols.map((col, idx) => {
        const colIdx = offset + idx;
        const isLastCol = idx === visibleCols.length - 1;
        if (col.kind === "protected") {
          return (
            <ProtectedColumn
              key={col.atom.id}
              parent={col.atom}
              app={col.app}
              colIdx={colIdx}
              isLastCol={isLastCol}
              containerRef={atomsColumnsRef}
              restMin={colRestMin}
              dividerTabIndex={activeDividerIdx === colIdx ? 0 : -1}
              onFocusCol={() => setFocusedColIdx(colIdx)}
              onHoldForCol={onHoldForCol}
            />
          );
        }
        return (
          <FolderColumn
            key={col.atom.id}
            parent={col.atom}
            depth={col.pathIdx + 1}
            parentPath={path.slice(0, col.pathIdx + 1)}
            isLast={col.pathIdx === path.length - 1}
            make={making.may ? making.open : undefined}
            colIdx={colIdx}
            isLastCol={isLastCol}
            containerRef={atomsColumnsRef}
            restMin={colRestMin}
            dividerTabIndex={activeDividerIdx === colIdx ? 0 : -1}
            onFocusCol={() => setFocusedColIdx(colIdx)}
            onHoldForCol={onHoldForCol}
          />
        );
      })}
    </div>
  );

  const inspectorEl = panelOpen ? (
    <Pane id="inspector" domId="atoms-columns-inspector" as="aside" label="Info" print class="inspector-pane">
      {selectedIds.value.size >= 2 ? (
        <MultiSelectInfoPanel />
      ) : chosen === null ? (
        <Empty>Choose an atom to see it here.</Empty>
      ) : (
        <Inspector
          key={chosen.id}
          atom={chosen}
          path={chosenPath}
          preview={
            !isFolder(chosen)
              ? {
                  parent: chosenParent,
                  showSpaceHint: finePointer.value,
                  onOpen: () => openAtom(chosen, chosenPath.slice(0, -1)),
                  onReadInExplorer: () => {
                    selectAtom(chosen, { parentPath: chosenPath.slice(0, -1) });
                    switchAtomsView("explorer");
                  },
                }
              : undefined
          }
        />
      )}
    </Pane>
  ) : null;

  return (
    <>
      <AtomsBar
        path={folderPath}
        canMake={making.may}
        newPending={making.pending}
        onMake={making.open}
        onMakeFile={making.openFile}
        protectedAction={protectedAction}
        infoActive={panelOpen}
        onToggleInfo={() => (columnsInfoOpen.value = !columnsInfoOpen.value)}
      />
      <AtomsBanners />
      {anyTooMany ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {making.sheet}
      <div class="atoms-columns" ref={atomsColumnsRef} onFocusIn={noteAtomsContainerFocus} onPointerDown={noteAtomsRowPointerDown}>
        {columnsStrip}
        {inspectorEl}
      </div>
    </>
  );
}

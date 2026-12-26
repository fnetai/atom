// UX1, UX4, UX10, UX11, UX20: Columns view — horizontal scrolling folder columns powered by
// the shared light-list store (`?fields=light`), with virtualized listbox rows and a right-hand
// preview/information pane offering Open and Read in Explorer (Space).

import { batch } from "@preact/signals";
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
import { iconKindOf, isFolder, isProtectedFolder, protectedAppOf, type ProtectedApp } from "../kinds";
import { markKeyRepeatNavigation } from "../live";
import { nameOf } from "../names";
import { scrolled } from "../panes";
import { putBackPane } from "../panes-back";
import { atomsOrder, showSystemAtoms } from "../prefs";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel, useProtectedChildren } from "../protected";
import { atomsOpen, chosenAtom, chosenId, me, notice, way, type AtomSeen } from "../state";
import { Banner, Button, Chevron, Empty, InfoIcon, Pane, Section, Waiting } from "../ui/components";
import { EmptyView } from "../ui/empty-view";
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
import { AtomKindIcon, BinIcon, DotsIcon } from "../ui/icons";
import { finePointer } from "../ui/layout";
import { VirtualList } from "../ui/virtual-list";
import { UpdateSheet, useSystemUpdate } from "../update-data";
import { said } from "../words";
import { AtomsBanners, AtomsBar, EmptyOf, ProtectedChildren, activeFolderPath, useAtomsPlaceFocus, useNewFolder } from "./atoms-chrome";
import { SelectionBar } from "./atoms-selection-bar";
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
    requestAnimationFrame(() => {
      const el = container.querySelector<HTMLElement>(`[data-col-id="${CSS.escape(target.id)}"]`);
      if (el !== null) {
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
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
    const prevCol = col?.previousElementSibling as HTMLElement | null;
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
      const nextCol = col?.nextElementSibling as HTMLElement | null;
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
  const [updateOpen, setUpdateOpen] = useState(false);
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
            aria-labelledby="atoms-system-h"
            onKeyDown={ev => ColumnKeyNav(ev, roots, ref.current, 0, [], rowHeight)}
          >
            {system.map((atom, idx) => renderRoot(atom, personal.length + idx))}
          </div>
        </Section>
      ) : null}
      {hasUpdate && update.available ? (
        <button type="button" class="col-row" onClick={() => setUpdateOpen(true)}>
          <InfoIcon />
          <span class="col-row-name">{`avioos ${update.available.version} is out`}</span>
          <Chevron />
        </button>
      ) : null}
      {hasTooOld && update?.message ? <Banner tone="info">{update.message}</Banner> : null}
      <hr class="bin-nav-sep" />
      <button type="button" class="col-row" data-bin-nav="" onClick={openBinPlace}>
        <BinIcon />
        <span class="col-row-name">Bin</span>
      </button>
      {updateOpen && update?.available ? (
        <UpdateSheet
          available={update.available}
          notice={update.notice}
          managed={update.managed}
          onClose={() => setUpdateOpen(false)}
        />
      ) : null}
    </div>
  );
}

function ProtectedColumn({ parent, app }: { parent: AtomSeen; app: ProtectedApp }) {
  const colRef = useRef<HTMLDivElement>(null);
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
      const prevCol = colRef.current.previousElementSibling as HTMLElement | null;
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
    <Pane id={`column:${parent.id}`} label={nameOf(parent)} class="column" paneRef={colRef}>
      <div onKeyDown={onKeyDown}>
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
  );
}

function FolderColumn({
  parent,
  depth,
  parentPath,
  isLast,
  make,
}: {
  parent: AtomSeen;
  depth: number;
  parentPath: readonly AtomSeen[];
  isLast: boolean;
  make?: () => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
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

  return (
    <Pane id={`column:${parent.id}`} label={nameOf(parent)} class={whole ? "column whole" : "column"} paneRef={paneRef}>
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
          footer={
            entry.next !== null ? (
              <div class="atoms-more">
                {entry.moreError ? <Banner tone="failure">{entry.moreError}</Banner> : null}
                <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(parent.id)}>
                  Load more
                </Button>
              </div>
            ) : null
          }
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
                  {locked ? <span class="col-row-tag">Protected</span> : null}
                  {isDraft ? <span class="tree-draft">Draft</span> : null}
                  {dir ? <Chevron /> : null}
                </button>
                <button
                  type="button"
                  class="row-dots-btn"
                  aria-label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                  aria-hidden="true"
                  tabIndex={-1}
                  onClick={ev => {
                    ev.stopPropagation();
                    openRowMenu({ el: ev.currentTarget as HTMLElement }, ev.currentTarget as HTMLElement);
                  }}
                >
                  <DotsIcon />
                </button>
              </div>
            );
          }}
        />
      )}
    </Pane>
  );
}

export function AtomsColumns() {
  const path = way.value;
  const top = mineOnly.value;
  const columnsRef = useRef<HTMLDivElement>(null);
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
  const anyTooMany = path.some(a => showTooManySortNotice(getFolderEntry(a.id)));

  const chosenPath =
    chosen === null
      ? []
      : path.some(a => a.id === chosen.id)
        ? path.slice(0, path.findIndex(a => a.id === chosen.id) + 1)
        : [...path, chosen];
  const chosenParent = chosenPath.at(-2);

  const pathLoading = path.some((a, i) => {
    if (!isFolder(a) || isProtectedFolder(a, i > 0 ? path[i - 1] : undefined)) return false;
    const e = getFolderEntry(a.id);
    return e === undefined || e.loading || e.loadingSort;
  });

  useAtomsPlaceFocus({
    loading: pathLoading,
    containerRef: columnsRef,
    deps: [path.map(a => a.id).join("/"), chosen?.id, chosenId.value, foldersVersion.value],
    resolveTarget: () => {
      const host = columnsRef.current;
      if (host === null) return null;
      const targetId = chosenId.value;
      if (targetId !== null) {
        const chosenEl = host.querySelector<HTMLElement>(`[data-col-id="${CSS.escape(targetId)}"]`);
        if (chosenEl !== null) return { el: chosenEl };
      }
      const cols = host.querySelectorAll<HTMLElement>(".column");
      const lastCol = cols[cols.length - 1] ?? null;
      const firstInLast = lastCol?.querySelector<HTMLElement>("[data-col-id]") ?? null;
      if (firstInLast !== null) return { el: firstInLast };
      return null;
    },
  });

  const panelOpen = columnsInfoOpen.value;
  const selSet = selectedIds.value;
  const lastFolder = folderPath.at(-1);
  const lastFolderAtoms = lastFolder ? (getFolderEntry(lastFolder.id)?.atoms ?? []) : [];
  const selectedTargets =
    selSet.size >= 2
      ? lastFolderAtoms.filter(a => selSet.has(a.id)).map(a => ({ atom: a, path: [...folderPath, a] }))
      : [];
  return (
    <>
      <AtomsBar
        path={folderPath}
        canMake={making.may}
        onMake={making.open}
        onMakeFile={making.openFile}
        protectedAction={protectedAction}
        infoActive={panelOpen}
        onToggleInfo={() => (columnsInfoOpen.value = !columnsInfoOpen.value)}
      />
      <AtomsBanners />
      {anyTooMany ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      <SelectionBar targets={selectedTargets} />
      {making.sheet}
      <div class="atoms-columns" onFocusIn={noteAtomsContainerFocus} onPointerDown={noteAtomsRowPointerDown}>
        <div class={panelOpen ? "columns" : "columns full"} ref={columnsRef} tabIndex={-1} data-main="last">
          {top ? null : (
            <Pane id="column:top" label="Atoms" class="column">
              <FirstLevelColumn chosen={path[0]} />
            </Pane>
          )}
          {path.map((atom, i) => {
            const prev = i > 0 ? path[i - 1] : undefined;
            const pApp = protectedAppOf(atom, prev);
            if (pApp !== null) return <ProtectedColumn key={atom.id} parent={atom} app={pApp} />;
            if (isProtectedFolder(atom, prev)) return null;
            if (!isFolder(atom)) return null;
            return (
              <FolderColumn
                key={atom.id}
                parent={atom}
                depth={i + 1}
                parentPath={path.slice(0, i + 1)}
                isLast={i === path.length - 1}
                make={making.may ? making.open : undefined}
              />
            );
          })}
        </div>
        {panelOpen ? (
          <Pane id="inspector" as="aside" label="Inspector" print class="inspector-pane">
            {chosen === null ? (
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
        ) : null}
      </div>
    </>
  );
}

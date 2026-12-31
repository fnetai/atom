// UX1, UX4, UX10, UX13, UX20: Explorer view — virtualized tree beside the shared reading/editing
// content pane. Supports 1,000+ rows with exact WAI-ARIA tree semantics, 60 ms debounced keyboard
// walking, Draft marks from `/api/v1/me/drafts`, and automatic tree folding when content would
// narrow below 26.25 rem (420 CSS px).

import { batch } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { again } from "../address";
import {
  TOO_MANY_SORT_SENTENCE,
  contentState,
  draftIds,
  ensureFolderLoaded,
  enterFolder,
  expandedIds,
  foldersVersion,
  getFolderEntry,
  loadMoreFolder,
  openAtom,
  orderChangeSeq,
  requestFocusChosen,
  scheduleExplorerContent,
  selectAtom,
  showTooManySortNotice,
  siblingNavOf,
  sortAtoms,
  toggleFolderExpanded,
  treeFolded,
  visibleExpandedInFocus,
} from "../atoms-store";
import { plainShown } from "../changing";
import { levels, mineOnly } from "../first-level";
import { focusedAtomOn, focusShown } from "../focus";
import { iconKindOf, isFolder, isProtectedFolder, protectedAppOf } from "../kinds";
import { nameOf } from "../names";
import { atomsOrder, showSystemAtoms } from "../prefs";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel } from "../protected";
import { chosenAtom, chosenId, embeddedExplorerActive, findViewTitle, lateFocusOrigin, notice, way, type AtomSeen } from "../state";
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
  openBinPlace,
  selectRange,
  selectedIds,
  startLongPress,
  targetsForAction,
  toggleMultiSelect,
} from "../atoms-actions";
import { MoreButton } from "../ui/action-menu";
import { AtomKindIcon, BinIcon } from "../ui/icons";
import { explorerCanSplit, finePointer } from "../ui/atoms-layout";
import { focusRow } from "../ui/row-focus";
import { Split } from "../ui/split";
import { VirtualList } from "../ui/virtual-list";
import { ActionsWaitingOverlay, AtomsBanners, AtomsBar, AtomsInfoPanel, EmptyOf, activeFolderPath, isInfoPanelOpen, useAtomsPlaceFocus, useNewFolder } from "./atoms-chrome";
import { AtomsContent, useContentBar } from "./atoms-content";
import { AtomsFolderRows } from "./atoms-list";
import { TreeToggleIcon } from "../ui/icons";
import { useSelectionTargets } from "./atoms-selection-bar";

function DelayedTreeLoading({ level }: { level: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 100);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div
      class="tree-loading-row"
      role="status"
      aria-live="polite"
      style={{ paddingInlineStart: `calc(var(--space-3) + ${level - 1} * var(--space-4))` }}
    >
      {shown ? "Loading…" : null}
    </div>
  );
}

interface TreeAtomNode {
  kind: "atom";
  key: string;
  atom: AtomSeen;
  parent: AtomSeen | undefined;
  path: AtomSeen[];
  level: number;
  posInSet: number;
  setSize: number;
  canExpand: boolean;
  expanded: boolean;
  isDraft: boolean;
}

interface TreeMoreNode {
  kind: "more";
  key: string;
  folderId: string;
  level: number;
  loadingMore: boolean;
  count: number;
}

interface TreeLoadingNode {
  kind: "loading";
  key: string;
  level: number;
}

interface TreeFailedNode {
  kind: "failed";
  key: string;
  folderId: string;
  level: number;
  message: string;
  status: number;
  retryable: boolean;
}

type TreeNode = TreeAtomNode | TreeMoreNode | TreeLoadingNode | TreeFailedNode;

export function AtomsExplorer() {
  const treePaneRef = useRef<HTMLElement>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const pendingMoreAdvanceRef = useRef<{ folderId: string; afterAtomId: string } | null>(null);
  const pendingRetryFocusRef = useRef<string | null>(null);
  const [narrowTreeOpen, setNarrowTreeOpen] = useState(false);
  const [pressedFolderId, setPressedFolderId] = useState<string | null>(null);
  const prevWayIdsRef = useRef<string[]>([]);

  // Track active Explorer mount so `address.ts` keeps embedded frames only while Explorer stays active (SH8, SH10).
  useEffect(() => {
    embeddedExplorerActive.value = true;
    return () => {
      embeddedExplorerActive.value = false;
    };
  }, []);

  const lv = levels.value;
  const order = atomsOrder.value;
  const expanded = expandedIds.value;
  const drafts = draftIds.value;
  const showSys = showSystemAtoms.value;
  const mineOnlyMode = mineOnly.value;
  const path = way.value;
  const focused = focusShown.value ? focusedAtomOn(path) : null;
  const focusIdx = focused !== null ? path.findIndex(a => a.id === focused.id) : -1;
  const chosen = chosenAtom.value;
  const activeId = chosenId.value ?? path.at(-1)?.id ?? null;
  const canSplit = explorerCanSplit.value;
  const treeHidden = canSplit ? treeFolded.value : !narrowTreeOpen;

  // Subscribe to folder updates.
  void foldersVersion.value;

  // Ensure root folder (focused folder in Focus, My Atoms when mineOnly) and visible expanded folders are loaded.
  useEffect(() => {
    if (focused !== null) {
      for (const id of visibleExpandedInFocus(focused.id, expanded)) {
        const e = getFolderEntry(id);
        if (e === undefined || e.failed === null) void ensureFolderLoaded(id);
      }
      return;
    }
    if (lv === null) return;
    if (mineOnlyMode && lv.mine !== null) {
      void ensureFolderLoaded(lv.mine.id);
    } else if (!mineOnlyMode && lv.mine !== null && expanded.size === 0 && path.length === 0) {
      toggleFolderExpanded(lv.mine.id, true);
    }
    for (const id of expanded) {
      const e = getFolderEntry(id);
      if (e === undefined || e.failed === null) void ensureFolderLoaded(id);
    }
  }, [focused?.id, lv, mineOnlyMode, expanded]);

  // Build flattened visible tree nodes + collect any folder hitting the 1,000-item sort cap when non-name-asc ordered.
  const { nodes, tooManyFolder } = useMemo(() => {
    const out: TreeNode[] = [];
    let tooMany = false;

    const pushChildren = (parent: AtomSeen, parentPath: AtomSeen[], level: number) => {
      const entry = getFolderEntry(parent.id);
      if (entry === undefined || ((entry.loading || entry.loadingSort) && entry.atoms.length === 0)) {
        out.push({ kind: "loading", key: `loading:${parent.id}`, level });
        return;
      }
      if (entry.failed !== null && entry.atoms.length === 0) {
        out.push({
          kind: "failed",
          key: `failed:${parent.id}`,
          folderId: parent.id,
          level,
          message: entry.failed,
          status: entry.failedStatus,
          retryable: entry.failedRetryable,
        });
        return;
      }
      if (showTooManySortNotice(entry, order)) tooMany = true;
      const sorted = sortAtoms(entry.atoms, order, entry.tooManyForSort, parent);
      const setSize = entry.next !== null ? -1 : sorted.length;
      for (let i = 0; i < sorted.length; i++) {
        const atom = sorted[i]!;
        const nodePath = [...parentPath, atom];
        const locked = isProtectedFolder(atom, parent);
        const canExpand = isFolder(atom) && !locked;
        const isExp = canExpand && expanded.has(atom.id);
        out.push({
          kind: "atom",
          key: atom.id,
          atom,
          parent,
          path: nodePath,
          level,
          posInSet: i + 1,
          setSize,
          canExpand,
          expanded: isExp,
          isDraft: drafts.has(atom.id),
        });
        if (isExp) {
          pushChildren(atom, nodePath, level + 1);
        }
      }
      if (entry.loadingSort && entry.atoms.length > 0) {
        out.push({ kind: "loading", key: `loading:${parent.id}`, level });
      }
      if (entry.failed !== null && entry.atoms.length > 0) {
        out.push({
          kind: "failed",
          key: `failed:${parent.id}`,
          folderId: parent.id,
          level,
          message: entry.failed,
          status: entry.failedStatus,
          retryable: entry.failedRetryable,
        });
      }
      if (entry.next !== null) {
        out.push({
          kind: "more",
          key: `more:${parent.id}`,
          folderId: parent.id,
          level,
          loadingMore: entry.loadingMore,
          count: entry.atoms.length,
        });
      }
    };

    if (focused !== null && focusIdx >= 0) {
      const rootEntry = getFolderEntry(focused.id);
      if (rootEntry !== undefined && !(rootEntry.loading && rootEntry.atoms.length === 0) && !(rootEntry.failed !== null && rootEntry.atoms.length === 0)) {
        pushChildren(focused, path.slice(0, focusIdx + 1), 1);
      }
    } else if (lv !== null) {
      if (mineOnlyMode && lv.mine !== null) {
        const rootEntry = getFolderEntry(lv.mine.id);
        if (rootEntry !== undefined && !(rootEntry.loading && rootEntry.atoms.length === 0) && !(rootEntry.failed !== null && rootEntry.atoms.length === 0)) {
          pushChildren(lv.mine, [lv.mine], 1);
        }
      } else {
        const roots: AtomSeen[] = [
          ...(lv.mine ? [lv.mine] : []),
          ...lv.others,
          ...(showSys ? lv.system : []),
        ];
        const setSize = roots.length;
        for (let i = 0; i < roots.length; i++) {
          const root = roots[i]!;
          const locked = isProtectedFolder(root, undefined);
          const canExpand = isFolder(root) && !locked;
          const isExp = canExpand && expanded.has(root.id);
          out.push({
            kind: "atom",
            key: root.id,
            atom: root,
            parent: undefined,
            path: [root],
            level: 1,
            posInSet: i + 1,
            setSize,
            canExpand,
            expanded: isExp,
            isDraft: drafts.has(root.id),
          });
          if (isExp) {
            pushChildren(root, [root], 2);
          }
        }
      }
    }
    return { nodes: out, tooManyFolder: tooMany };
  }, [focused?.id, focusIdx, lv, mineOnlyMode, showSys, order, expanded, drafts, foldersVersion.value]);

  // Index of currently selected/focused atom in `nodes` (preferring chosen atom, then current place folder, then first atom).
  const placeEndId = path.at(-1)?.id ?? null;
  const activeIdx = useMemo(() => {
    if (activeId !== null) {
      const hit = nodes.findIndex(n => n.kind === "atom" && n.atom.id === activeId);
      if (hit >= 0) return hit;
    }
    if (placeEndId !== null) {
      const hit = nodes.findIndex(n => n.kind === "atom" && n.atom.id === placeEndId);
      if (hit >= 0) return hit;
    }
    return nodes.findIndex(n => n.kind === "atom");
  }, [nodes, activeId, placeEndId]);

  const activeNode = activeIdx >= 0 && nodes[activeIdx]?.kind === "atom" ? (nodes[activeIdx] as TreeAtomNode) : null;
  // UX10: when nothing is chosen (`chosen === null`), show the folder one stands in (`path.at(-1)`, matching Columns)
  // rather than the unselected first child row in `nodes`.
  const displayAtom = chosen ?? path.at(-1) ?? activeNode?.atom ?? null;
  const displayPath =
    activeNode !== null && displayAtom !== null && activeNode.atom.id === displayAtom.id
      ? activeNode.path
      : displayAtom !== null && path.at(-1)?.id === displayAtom.id
        ? path
        : displayAtom !== null
          ? [...path, displayAtom]
          : path;

  // Ensure content pane loads the chosen atom when entering Explorer or switching back to it.
  useEffect(() => {
    if (displayAtom !== null) {
      const cur = contentState.peek();
      if (cur.kind === "failed" && cur.atom.id === displayAtom.id) return;
      scheduleExplorerContent(displayAtom, false);
    }
  }, [displayAtom?.id]);

  // Sibling Previous/Next list: flat list of atoms visible in the tree; stepping preserves parentPath & crumbs.
  const atomEntries = useMemo(() => nodes.filter((n): n is TreeAtomNode => n.kind === "atom"), [nodes]);
  const { prev, next } = siblingNavOf(atomEntries.map(n => n.atom));
  const stepToTreeAtom = (target: AtomSeen) => {
    const wasInTree = treePaneRef.current?.contains(document.activeElement) === true;
    const hit = atomEntries.find(n => n.atom.id === target.id);
    if (hit !== undefined) {
      selectAtom(hit.atom, { immediate: true, parentPath: hit.path.slice(0, -1) });
    } else {
      selectAtom(target, { immediate: true });
    }
    if (wasInTree) {
      focusRow(treeScrollRef.current, "data-tree-id", target.id);
    }
  };

  // Clear pressed-row anchor once its toggle commit (and any initial load it triggered) settles.
  useEffect(() => {
    if (pressedFolderId === null) return;
    const entry = getFolderEntry(pressedFolderId);
    if (entry === undefined || (!entry.loading && !entry.loadingSort)) {
      setPressedFolderId(null);
    }
  }, [pressedFolderId, foldersVersion.value]);

  const rowHeight = finePointer.value ? 30 : 44;

  // Step up in Explorer: bring the newly active parent folder into view with the least movement (never on row selection).
  useEffect(() => {
    const prevIds = prevWayIdsRef.current;
    const curIds = path.map(a => a.id);
    prevWayIdsRef.current = curIds;
    if (chosenId.value !== null || curIds.length === 0 || curIds.length >= prevIds.length) return;
    const isStepUp = curIds.every((id, i) => prevIds[i] === id);
    if (!isStepUp) return;
    const targetId = curIds[curIds.length - 1]!;
    const idx = nodes.findIndex(n => n.kind === "atom" && n.atom.id === targetId);
    const scroller = treeScrollRef.current;
    if (idx === -1 || scroller === null) return;
    const top = idx * rowHeight;
    const bottom = top + rowHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
  }, [path, nodes, rowHeight]);

  // Reset scroll to the top when a new sort order is picked (including after a sorted load finishes).
  const orderSeq = orderChangeSeq.value;
  const resetOrderRef = useRef(orderSeq);
  useEffect(() => {
    if (orderSeq === resetOrderRef.current) return;
    resetOrderRef.current = orderSeq;
    if (treeScrollRef.current !== null) treeScrollRef.current.scrollTop = 0;
  }, [orderSeq]);

  const focusNodeIndex = (targetIdx: number, immediate: boolean) => {
    const node = nodes[targetIdx];
    if (node === undefined || node.kind !== "atom") return;
    const scrollEl = treeScrollRef.current;
    if (scrollEl !== null) {
      const top = targetIdx * rowHeight;
      const bottom = top + rowHeight;
      if (top < scrollEl.scrollTop) scrollEl.scrollTop = top;
      else if (bottom > scrollEl.scrollTop + scrollEl.clientHeight) scrollEl.scrollTop = bottom - scrollEl.clientHeight;
    }
    selectAtom(node.atom, { immediate, parentPath: node.path.slice(0, -1) });
    focusRow(treeScrollRef.current, "data-tree-id", node.atom.id);
  };

  const onTreeKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey) return;
    const target = event.target as HTMLElement | null;
    const item = target?.closest<HTMLElement>("[data-tree-id]");
    if (item === null || item === undefined) return;
    const id = item.dataset.treeId;
    const idx = nodes.findIndex(n => n.kind === "atom" && n.atom.id === id);
    if (idx === -1) return;
    const cur = nodes[idx] as TreeAtomNode;
    if (event.metaKey) {
      const orderedAtoms = atomEntries.map(n => n.atom);
      const pathFor = (a: AtomSeen) => atomEntries.find(n => n.atom.id === a.id)?.path ?? cur.path;
      const targets = targetsForAction(cur.atom, orderedAtoms, pathFor);
      handleAtomsActionKey(event, targets);
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const nextNode = nodes[idx + 1];
      if (nextNode !== undefined && (nextNode.kind === "more" || nextNode.kind === "loading")) {
        // Load the next page of this folder in place rather than jumping over unloaded files to the next sibling folder.
        const folderId = nextNode.kind === "more" ? nextNode.folderId : (cur.parent?.id ?? "");
        if (nextNode.kind === "more" && !nextNode.loadingMore) {
          void loadMoreFolder(nextNode.folderId);
        }
        if (folderId !== "") {
          pendingMoreAdvanceRef.current = { folderId, afterAtomId: cur.atom.id };
        }
        return;
      }
      pendingMoreAdvanceRef.current = null;
      for (let i = idx + 1; i < nodes.length; i++) {
        if (nodes[i]!.kind === "atom") {
          focusNodeIndex(i, false);
          return;
        }
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      for (let i = idx - 1; i >= 0; i--) {
        if (nodes[i]!.kind === "atom") {
          focusNodeIndex(i, false);
          return;
        }
      }
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = nodes.findIndex(n => n.kind === "atom");
      if (first >= 0) focusNodeIndex(first, false);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i]!.kind === "atom") {
          focusNodeIndex(i, false);
          return;
        }
      }
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (cur.canExpand) {
        if (!cur.expanded) {
          setPressedFolderId(cur.atom.id);
          toggleFolderExpanded(cur.atom.id, true);
        } else if (idx + 1 < nodes.length && nodes[idx + 1]!.kind === "atom" && (nodes[idx + 1] as TreeAtomNode).level > cur.level) {
          focusNodeIndex(idx + 1, false);
        }
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (cur.canExpand && cur.expanded) {
        setPressedFolderId(cur.atom.id);
        toggleFolderExpanded(cur.atom.id, false);
        return;
      }
      if (cur.parent !== undefined) {
        const parentIdx = nodes.findIndex(n => n.kind === "atom" && n.atom.id === cur.parent!.id);
        if (parentIdx >= 0) focusNodeIndex(parentIdx, false);
      }
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      selectAtom(cur.atom, { immediate: true, parentPath: cur.path.slice(0, -1) });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (cur.canExpand) {
        enterFolder(cur.atom, cur.path.slice(0, -1));
      } else if (!isProtectedFolder(cur.atom, cur.parent)) {
        openAtom(cur.atom, cur.path.slice(0, -1));
      }
      return;
    }
    const orderedAtoms = atomEntries.map(n => n.atom);
    const pathFor = (a: AtomSeen) => atomEntries.find(n => n.atom.id === a.id)?.path ?? cur.path;
    const targets = targetsForAction(cur.atom, orderedAtoms, pathFor);
    handleAtomsActionKey(event, targets);
  };

  const folderPath = activeFolderPath(path);
  const making = useNewFolder(folderPath);
  const lastProtectedApp = displayAtom !== null ? protectedAppOf(displayAtom, displayPath.at(-2)) : null;
  const protectedAction =
    lastProtectedApp !== null && canOpenProtectedApp(lastProtectedApp)
      ? { label: protectedOpenLabel(lastProtectedApp), onClick: () => openProtectedApp(lastProtectedApp, false) }
      : undefined;

  const rootFolder = focused ?? (mineOnlyMode && lv?.mine ? lv.mine : null);
  const rootEntry = rootFolder ? getFolderEntry(rootFolder.id) : undefined;
  const isEmptyRoot =
    rootFolder !== null &&
    rootEntry !== undefined &&
    !rootEntry.loading &&
    rootEntry.failed === null &&
    rootEntry.atoms.length === 0 &&
    rootEntry.next === null;

  // Complete pending ArrowDown across a mid-tree "more" row as soon as the new page arrives.
  useEffect(() => {
    const pending = pendingMoreAdvanceRef.current;
    if (pending === null) return;
    const afterIdx = nodes.findIndex(n => n.kind === "atom" && n.atom.id === pending.afterAtomId);
    if (afterIdx === -1) {
      pendingMoreAdvanceRef.current = null;
      return;
    }
    const nextNode = nodes[afterIdx + 1];
    if (nextNode === undefined) {
      pendingMoreAdvanceRef.current = null;
      return;
    }
    if (nextNode.kind === "more" || nextNode.kind === "loading") {
      return;
    }
    pendingMoreAdvanceRef.current = null;
    focusNodeIndex(afterIdx + 1, false);
  }, [nodes]);

  // Restore focus to the folder row after a successful tree "Try again" so focus never drops to body.
  useEffect(() => {
    const folderId = pendingRetryFocusRef.current;
    if (folderId === null) return;
    const entry = getFolderEntry(folderId);
    if (entry === undefined || entry.loading || entry.loadingSort) return;
    if (entry.failed !== null) {
      pendingRetryFocusRef.current = null;
      return;
    }
    pendingRetryFocusRef.current = null;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active !== document.documentElement) return;
      const el = treePaneRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(folderId)}"]`);
      el?.focus({ preventScroll: true });
    });
  }, [nodes, foldersVersion.value]);

  // Wait while any folder along `way` (or active root) needed to render the place/chosen row is still loading.
  const visiblePath = focusIdx >= 0 ? path.slice(focusIdx) : path;
  const pathLoading =
    (rootFolder !== null && (rootEntry === undefined || rootEntry.loading || rootEntry.loadingSort)) ||
    visiblePath.some((a, i) => {
      if (!isFolder(a) || isProtectedFolder(a, i > 0 ? visiblePath[i - 1] : undefined)) return false;
      const e = getFolderEntry(a.id);
      return e === undefined || e.loading || e.loadingSort;
    });

  useAtomsPlaceFocus({
    hidden: treeHidden,
    loading: pathLoading,
    containerRef: treePaneRef,
    scrollContainerRef: treeScrollRef,
    deps: [activeId, placeEndId, nodes.length, foldersVersion.value],
    resolveTarget: () => {
      const findAtomIdx = (id: string | null) => (id === null ? -1 : nodes.findIndex(n => n.kind === "atom" && n.atom.id === id));
      let targetIdx = findAtomIdx(activeId);
      if (targetIdx < 0) {
        // What is shown has no row in the tree (its folder is longer than what is loaded, or may not be listed): no other
        // row takes the focus, or a key such as the Bin's would act on an atom one is not looking at.
        targetIdx = findAtomIdx(displayAtom?.id ?? null);
        if (targetIdx < 0 && displayAtom !== null && displayAtom.id !== rootFolder?.id) {
          const title = findViewTitle();
          return title === null ? null : { el: title };
        }
      }
      if (targetIdx < 0) targetIdx = nodes.findIndex(n => n.kind === "atom");
      if (targetIdx < 0) return null;
      const node = nodes[targetIdx];
      if (node === undefined || node.kind !== "atom") return null;
      const scroller = treeScrollRef.current;
      const top = targetIdx * rowHeight;
      const bottom = top + rowHeight;
      const nextScrollTop =
        scroller !== null && (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight)
          ? Math.max(0, top - Math.floor(scroller.clientHeight / 3))
          : (scroller?.scrollTop ?? 0);
      return {
        scrollTop: nextScrollTop,
        query: () => treeScrollRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(node.atom.id)}"]`) ?? null,
      };
    },
  });

  // UX4: what is shown has its row in sight, also where the title and not the row has the focus (from Home or Search).
  // Once for each choice and each time the tree is shown again, so a tree scrolled by hand stays where it was put.
  const broughtRef = useRef<string | null>(null);
  const shownId = displayAtom?.id ?? null;
  useEffect(() => {
    if (treeHidden || shownId === null) {
      broughtRef.current = null;
      return;
    }
    const scroller = treeScrollRef.current;
    if (broughtRef.current === shownId || pathLoading || scroller === null) return;
    const idx = nodes.findIndex(n => n.kind === "atom" && n.atom.id === shownId);
    if (idx < 0) return;
    broughtRef.current = shownId;
    const top = idx * rowHeight;
    if (top + rowHeight <= scroller.scrollTop || top >= scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = Math.max(0, top - Math.floor((scroller.clientHeight - rowHeight) / 2));
    }
  }, [shownId, treeHidden, pathLoading, nodes.length, foldersVersion.value]);

  // Dismiss narrow overlay tree on Escape and restore focus to the tree toggle button.
  useEffect(() => {
    if (canSplit || !narrowTreeOpen) return;
    const onEsc = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setNarrowTreeOpen(false);
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>("[data-tree-toggle]")?.focus({ preventScroll: true });
      });
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [canSplit, narrowTreeOpen]);

  const handleToggleTree = () => {
    if (canSplit) treeFolded.value = !treeFolded.value;
    else setNarrowTreeOpen(v => !v);
  };

  const onTreeVisibleRangeChange = (start: number, end: number) => {
    for (let i = start; i <= end && i < nodes.length; i++) {
      const n = nodes[i];
      if (n?.kind === "more" && !n.loadingMore && getFolderEntry(n.folderId)?.moreError === null) {
        void loadMoreFolder(n.folderId);
      }
    }
  };

  const onTreeNearEnd = () => {
    const last = nodes.at(-1);
    if (last?.kind === "more" && !last.loadingMore && getFolderEntry(last.folderId)?.moreError === null) {
      void loadMoreFolder(last.folderId);
    }
  };

  const selCount = selectedIds.value.size;
  const orderedAtoms = useMemo(() => atomEntries.map(n => n.atom), [atomEntries]);
  const pathForTreeAtom = (a: AtomSeen): readonly AtomSeen[] => atomEntries.find(n => n.atom.id === a.id)?.path ?? [a];
  const selectedTargets = useMemo(() => {
    if (selCount < 2) return [];
    const set = selectedIds.value;
    return atomEntries.filter(n => set.has(n.atom.id)).map(n => ({ atom: n.atom, path: n.path }));
  }, [atomEntries, selCount, selectedIds.value]);

  useSelectionTargets(selCount >= 2 ? selectedTargets : null);

  const treeAside = !treeHidden ? (
    <aside
      id="explorer-tree-pane"
      ref={treePaneRef}
      tabIndex={-1}
      class={canSplit ? "explorer-tree-pane" : "explorer-tree-pane overlay"}
      aria-label="Folders and files"
      onFocusIn={noteAtomsContainerFocus}
      onPointerDown={noteAtomsRowPointerDown}
    >
            {lv === null || (rootEntry?.loading === true && nodes.length === 0) ? (
              <Waiting />
            ) : rootEntry?.failed != null && nodes.length === 0 ? (
              notice.value?.tone === "failure" ? null : rootEntry.failedRetryable ? (
                <Banner tone="failure" action={{ label: "Try again", onClick: () => void (rootFolder !== null ? ensureFolderLoaded(rootFolder.id, true) : again()) }}>
                  {rootEntry.failed}
                </Banner>
              ) : (
                <Empty>{rootEntry.failed}</Empty>
              )
            ) : isEmptyRoot ? (
              <EmptyOf atom={rootFolder} whole={false} make={making.may ? making.open : undefined} />
            ) : (
              <VirtualList
                items={nodes}
                keyOf={n => n.key}
                rowHeight={rowHeight}
                role="tree"
                ariaLabel="Atoms"
                className="explorer-tree"
                scrollRef={treeScrollRef}
                focusedIndex={activeIdx >= 0 ? activeIdx : undefined}
                anchorKey={pressedFolderId}
                resetScrollKey={orderSeq}
                onNearEnd={onTreeNearEnd}
                onVisibleRangeChange={onTreeVisibleRangeChange}
                onKeyDown={onTreeKeyDown}
                renderRow={(node, idx) => {
                  if (node.kind === "loading") {
                    return <DelayedTreeLoading level={node.level} />;
                  }
                  if (node.kind === "failed") {
                    const shortLabel =
                      node.status === 403 ? "You can’t see inside" : node.status === 404 ? "No longer here" : "Didn’t load";
                    return (
                      <div
                        class={node.retryable ? "tree-failed-row" : "tree-failed-row calm"}
                        role={node.retryable ? "alert" : undefined}
                        style={{ paddingInlineStart: `calc(var(--space-3) + ${node.level - 1} * var(--space-4))` }}
                      >
                        <span class="tree-failed-text" aria-hidden="true">
                          {shortLabel}
                        </span>
                        <span class="visually-hidden">{node.message}</span>
                        {node.retryable ? (
                          <Button
                            kind="quiet"
                            onClick={() => {
                              pendingRetryFocusRef.current = node.folderId;
                              void ensureFolderLoaded(node.folderId, true);
                            }}
                          >
                            Try again
                          </Button>
                        ) : null}
                      </div>
                    );
                  }
                  if (node.kind === "more") {
                    const moreErr = getFolderEntry(node.folderId)?.moreError ?? null;
                    if (moreErr !== null) {
                      return (
                        <div
                          class="tree-failed-row"
                          role="alert"
                          style={{ paddingInlineStart: `calc(var(--space-3) + ${node.level - 1} * var(--space-4))` }}
                        >
                          <span class="tree-failed-text" aria-hidden="true">
                            Didn’t load
                          </span>
                          <span class="visually-hidden">{moreErr}</span>
                          <Button kind="quiet" busy={node.loadingMore} onClick={() => void loadMoreFolder(node.folderId)}>
                            Try again
                          </Button>
                        </div>
                      );
                    }
                    return (
                      <div
                        class="tree-more-row"
                        style={{ paddingInlineStart: `calc(var(--space-3) + ${node.level - 1} * var(--space-4))` }}
                      >
                        <Button kind="quiet" busy={node.loadingMore} onClick={() => void loadMoreFolder(node.folderId)}>
                          Load more
                        </Button>
                      </div>
                    );
                  }
                  const multi = isMultiSelected(node.atom.id);
                  const selected = selCount > 0 ? multi : activeId === node.atom.id;
                  const menuOpen = isMenuOpenFor(node.atom.id);
                  const roving = idx === activeIdx || (activeIdx === -1 && idx === 0);
                  const underUserDirs = node.parent?.urn === "userdirs";
                  const openRowMenu = (anchor: { x: number; y: number } | { el: HTMLElement }, returnFocus: HTMLElement | null) => {
                    if (!multi) {
                      clearSelection();
                      selectAtom(node.atom, { parentPath: node.path.slice(0, -1) });
                    }
                    const targets = targetsForAction(node.atom, orderedAtoms, pathForTreeAtom);
                    openAtomMenu({ targets, anchor, returnFocus });
                  };
                  return (
                    <div
                      class={`tree-row${selected ? " selected" : ""}${menuOpen ? " menu-open" : ""}`}
                      role="treeitem"
                      tabIndex={roving ? 0 : -1}
                      aria-level={node.level}
                      aria-posinset={node.posInSet}
                      aria-setsize={node.setSize}
                      aria-expanded={node.canExpand ? (node.expanded ? "true" : "false") : undefined}
                      aria-selected={selected ? "true" : "false"}
                      data-tree-id={node.atom.id}
                      data-live-id={node.atom.id}
                      style={{ paddingInlineStart: `calc(var(--space-3) + ${node.level - 1} * var(--space-4))` }}
                      onClick={ev => {
                        if (consumeLongPress()) return;
                        if (ev.metaKey || ev.ctrlKey) {
                          ev.preventDefault();
                          const ancestors = new Set(node.path.slice(0, -1).map(a => a.id));
                          toggleMultiSelect(node.atom, chosenId.value, true, ancestors);
                          return;
                        }
                        if (ev.shiftKey) {
                          ev.preventDefault();
                          selectRange(orderedAtoms, node.atom);
                          return;
                        }
                        clearSelection();
                        selectAtom(node.atom, { immediate: true, parentPath: node.path.slice(0, -1) });
                        if (node.canExpand) {
                          setPressedFolderId(node.atom.id);
                          toggleFolderExpanded(node.atom.id);
                        }
                        if (!canSplit && !isFolder(node.atom)) setNarrowTreeOpen(false);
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
                        if (!node.canExpand && !isProtectedFolder(node.atom, node.parent)) {
                          openAtom(node.atom, node.path.slice(0, -1));
                        }
                      }}
                    >
                      {node.canExpand ? (
                        <span role="presentation" class={node.expanded ? "tree-twisty open" : "tree-twisty"} aria-hidden="true">
                          <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                          </svg>
                        </span>
                      ) : (
                        <span class="tree-twisty-spacer" aria-hidden="true" />
                      )}
                      <AtomKindIcon kind={iconKindOf(node.atom, node.parent)} />
                      <span class="tree-name">
                        <bdi dir="auto">{plainShown(nameOf(node.atom, underUserDirs))}</bdi>
                      </span>
                      {node.isDraft ? <span class="tree-draft">Draft</span> : null}
                      <MoreButton
                        variant="row"
                        label={`More actions for ${plainShown(nameOf(node.atom, underUserDirs))}`}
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
            {focused === null ? (
              <div class="tree-bin-foot">
                <hr class="bin-nav-sep" />
                <button type="button" class="tree-row tree-bin-row" data-bin-nav="" onClick={openBinPlace}>
                  <span class="tree-twisty-spacer" aria-hidden="true" />
                  <BinIcon />
                  <span class="tree-name">Bin</span>
                </button>
              </div>
            ) : null}
    </aside>
  ) : null;

  const bar = useContentBar(displayAtom);

  const folderContent =
    displayAtom !== null &&
    isFolder(displayAtom) &&
    !(isProtectedFolder(displayAtom, displayPath.at(-2)) && protectedAppOf(displayAtom, displayPath.at(-2)) === null) ? (
      <AtomsFolderRows
        folder={displayAtom}
        folderPath={displayPath}
        make={making.may ? making.open : undefined}
        onOpen={atom => {
          lateFocusOrigin.current = document.activeElement as HTMLElement | null;
          batch(() => {
            clearSelection();
            if (!expanded.has(displayAtom.id)) toggleFolderExpanded(displayAtom.id, true);
            if (isFolder(atom)) {
              setPressedFolderId(atom.id);
              toggleFolderExpanded(atom.id, true);
            }
            selectAtom(atom, { immediate: true, parentPath: displayPath, push: true });
            requestFocusChosen();
          });
        }}
      />
    ) : undefined;

  const contentEl = (
    <AtomsContent
      atom={displayAtom}
      atomPath={displayPath}
      prev={prev}
      next={next}
      onStep={stepToTreeAtom}
      openSurface={false}
      bar={bar}
      folderContent={folderContent}
    />
  );

  const treeToggleBtn = (
    <button
      type="button"
      class="atoms-tool-btn"
      data-tree-toggle=""
      aria-label={treeHidden ? "Show tree" : "Hide tree"}
      title={treeHidden ? "Show tree" : "Hide tree"}
      aria-expanded={!treeHidden ? "true" : "false"}
      onClick={handleToggleTree}
    >
      <TreeToggleIcon />
    </button>
  );

  const infoOpenNow = isInfoPanelOpen();
  const mainContent = (
    <Split
      name="info"
      side="end"
      own="var(--info-width)"
      min="var(--info-min)"
      restMin="var(--content-min)"
      label="Width of Info"
      controlsId="atoms-info-pane"
      print
      pane={infoOpenNow ? <AtomsInfoPanel hideOpen={displayAtom !== null && !isFolder(displayAtom)} /> : null}
    >
      {contentEl}
      <ActionsWaitingOverlay inline />
    </Split>
  );

  return (
    <>
      <AtomsBar
        path={folderPath}
        crumbsPath={displayPath}
        omitMoreWhenTight={displayAtom !== null && !isFolder(displayAtom)}
        leadControls={treeToggleBtn}
        meta={bar.meta}
        editAction={bar.editAction}
        canMake={making.may}
        newPending={making.pending}
        onMake={making.open}
        onMakeFile={making.openFile}
        protectedAction={protectedAction}
        binVisible={!treeHidden && focused === null}
      />
      <AtomsBanners waiting={false} />
      {tooManyFolder ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {making.sheet}
      <div class={canSplit ? "atoms-explorer" : "atoms-explorer narrow-split"}>
        {!treeHidden && !canSplit ? (
          <div class="explorer-tree-scrim" onClick={() => setNarrowTreeOpen(false)} aria-hidden="true" />
        ) : null}
        <Split
          name="tree"
          side="start"
          own="var(--tree-width)"
          min="var(--pane-min)"
          restMin={infoOpenNow ? "calc(var(--content-min) + var(--info-min))" : "var(--content-min)"}
          label="Width of the folders"
          controlsId="explorer-tree-pane"
          measureSelector=".tree-row"
          nameSelector=".tree-name"
          measureExtra={(row, rootPx, measureText) => {
            const draft = row.querySelector<HTMLElement>(".tree-draft");
            if (draft) {
              const cs = getComputedStyle(draft);
              const startMargin = parseFloat(cs.marginInlineStart || cs.marginLeft) || 0;
              const drawnW = draft.getBoundingClientRect().width;
              const wordW = measureText(draft);
              const marginDelta = Math.max(0, rootPx * 0.5 - startMargin);
              const wordDelta = Math.max(0, wordW - drawnW);
              return rootPx * 0.5 + marginDelta + wordDelta;
            }
            const over = row.querySelector<HTMLElement>(".row-dots-btn");
            return over ? over.offsetWidth : rootPx * 0.5;
          }}
          paneMode={canSplit ? "split" : "overlay"}
          pane={treeAside}
        >
          {mainContent}
        </Split>
      </div>
    </>
  );
}

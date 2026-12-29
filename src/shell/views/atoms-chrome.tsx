// UX1, UX9, UX11, UX22, MK3, FL2: shared desktop/tablet Atoms top bar (leading-edge crumbs,
// four-view switcher, Info toggle, options sheet, + New folder), banners, trailing Info
// panel, empty folder state, and FL4 protected-folder list helper.

import type { ComponentChildren } from "preact";
import { effect, untracked } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { again, go } from "../address";
import { onSignOutClean } from "../announce";
import {
  chosenSettled,
  contentState,
  infoChoice,
  getFolderEntry,
  infoOpen,
  loadMoreFolder,
  openAtom,
  pendingFocusChosen,
  pendingFocusViewBtn,
  searchingChosen,
  selectAtom,
  switchAtomsView,
  type FolderEntry,
} from "../atoms-store";
import {
  actionDialog,
  clearSelection,
  endSelection,
  executeDuplicate,
  executeMoveToBin,
  isMacPlatform,
  openBinPlace,
  resolveActionsForTargets,
  selectedIds,
  type ResolvedActionGroup,
} from "../atoms-actions";
import { changingActionsWaiting, makeableIn, marked, plainShown, selectionTargets, sheetOpen, focusRow, useHeld } from "../changing";
import { levels, mineOnly } from "../first-level";
import { focusOn, focusShown } from "../focus";
import { runFocusAction } from "../focus-load";
import { canFocusFolder, isFolder } from "../kinds";
import { lazyPart } from "../lazy-part";
import { canApplyLateFocus } from "../late-focus";
import { MY_ATOMS, nameOf } from "../names";
import { keyScrolledThisVisit } from "../panes";
import { atomsView, type AtomsViewMode } from "../prefs";
import {
  openProtectedApp,
  openProtectedItem,
  protectedEmptyText,
  protectedItemKind,
  protectedOpenLabel,
  type ProtectedListed,
} from "../protected";
import { asking, atomsOpen, chosenAtom, chosenId, findViewTitle, finding, me, notice, openFind, seeking, sheetOpener, way, type AtomSeen } from "../state";
import { AgentIcon } from "../ui/agent-icon";
import { Banner, Button, IconButton, InfoIcon, List, LiveBanner, Pane, TopBar, Waiting } from "../ui/components";
import { Row } from "../ui/row";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { Empty, EmptyView } from "../ui/empty-view";
import { SegmentedControl } from "../ui/segmented";
import {
  ColumnsViewIcon,
  DotsIcon,
  ExplorerViewIcon,
  ListViewIcon,
  PlusIcon,
  TilesViewIcon,
  VaultIcon,
} from "../ui/icons";
import { finePointer, listPanelDefault } from "../ui/atoms-layout";
import { atomsWide, columns } from "../ui/layout";
import { saidWhen } from "../when";
import { said } from "../words";
import { MovedBanner, NewFolderSheet } from "./changes";
import { Inspector } from "./inspector";

/** UX22, FL2: leading-edge crumbs for Atoms: My Atoms (when alone) or Atoms, then each folder on the way. */
export function crumbsOf(path: readonly AtomSeen[]): Crumb[] {
  const focusedId = focusShown.value ? focusOn.value?.id ?? null : null;
  if (focusedId !== null) {
    const focusIdx = path.findIndex(a => a.id === focusedId);
    if (focusIdx >= 0) {
      const inside = path.slice(focusIdx + 1);
      if (inside.length === 0) return [];
      // The folder in focus is the first step, the way back up to it; a file right in it needs none, its name says it all.
      const sub = inside.length === 1 && !isFolder(inside[0]!) ? inside : path.slice(focusIdx);
      return sub.map((atom, i) => {
        const text = plainShown(nameOf(atom));
        const isLast = i === sub.length - 1;
        const folder = isFolder(atom);
        return {
          key: atom.id,
          label: text,
          text,
          current: isLast,
          onClick: isLast && !folder
            ? undefined
            : () => {
                atomsOpen.value = false;
                go({ place: "atoms", id: atom.id }, { chosen: null, open: false });
              },
        };
      });
    }
  }
  const steps: Crumb[] = path.map((atom, i) => {
    const text = plainShown(nameOf(atom));
    const isLast = i === path.length - 1;
    const folder = isFolder(atom);
    return {
      key: atom.id,
      label: text,
      text,
      current: isLast,
      onClick: isLast && !folder
        ? undefined
        : () => {
            atomsOpen.value = false;
            go({ place: "atoms", id: atom.id }, { chosen: null, open: false });
          },
    };
  });
  const isMinePath =
    path.length > 0 && me.value?.directory !== null && me.value?.directory !== undefined && path[0]!.id === me.value.directory;
  return mineOnly.value && isMinePath
    ? steps
    : [
        {
          key: "atoms",
          label: "Atoms",
          current: steps.length === 0,
          onClick: () => {
            atomsOpen.value = false;
            go({ place: "atoms", id: null }, { chosen: null, open: false });
          },
        },
        ...steps,
      ];
}

/** Floating waiting sign shown while `changing-actions.ts` loads (>100 ms); `inline` centres inside `.split-rest`. */
export function ActionsWaitingOverlay({ inline = false }: { inline?: boolean } = {}) {
  if (!(changingActionsWaiting.value && actionDialog.value === null && sheetOpen.value === null)) return null;
  if (inline) {
    return (
      <div class="actions-waiting-overlay">
        <Waiting immediate />
      </div>
    );
  }
  return (
    <div class="actions-waiting-holder">
      <div class="actions-waiting-overlay">
        <Waiting immediate />
      </div>
    </div>
  );
}

/** SC2: route notice, moved banner, and live-paused banner shared across all Atoms views. */
export function AtomsBanners({ waiting = true }: { waiting?: boolean } = {}) {
  return (
    <>
      {notice.value !== null ? (
        <Banner
          tone={notice.value.tone}
          action={notice.value.action ?? (notice.value.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined)}
        >
          {notice.value.text}
        </Banner>
      ) : null}
      {waiting ? <ActionsWaitingOverlay /> : null}
      <MovedBanner />
      <LiveBanner />
    </>
  );
}

/**
 * Shared late-focus check for Atoms views (PA7, UX4): delegates to `canApplyLateFocus` with
 * Atoms' allowed resting controls (container, view switcher, back button, title, unconsented box).
 */
function canMovePlaceFocus(container: HTMLElement | null): boolean {
  return canApplyLateFocus({
    scrolledByKeys: keyScrolledThisVisit,
    allowed: active => {
      if (container !== null && active === container) return true;
      if (active.classList.contains("segmented-btn")) return true;
      if (active.classList.contains("explorer-back")) return true;
      if (active.classList.contains("top-bar-title")) return !keyScrolledThisVisit();
      if (active.classList.contains("focus-title") || active.classList.contains("focus-title-btn")) return !keyScrolledThisVisit();
      return active.closest(".explorer-unconsented") !== null;
    },
  });
}

export interface PlaceFocusSpec {
  /** True when this view's list surface is currently hidden (e.g. folded Explorer tree). */
  hidden?: boolean;
  /** True while the place, roots, or folder(s) holding the target row are still loading. */
  loading: boolean;
  /** Ref to the container hosting the view's list/tree/columns (focused directly when empty). */
  containerRef: { readonly current: HTMLElement | null };
  /** Optional ref to the scroll container adjusted before querying virtualized rows (defaults to `containerRef`). */
  scrollContainerRef?: { readonly current: HTMLElement | null };
  /**
   * Resolves the target row to focus once loaded:
   * - `{ el }` if already in the DOM,
   * - `{ scrollTop, query }` if virtualized so we scroll first and then query,
   * - `null` when the folder is empty (focuses `container` itself).
   */
  /** The row to focus: `chosen`'s own, null where it has none; the first row where nothing in the list is chosen. */
  resolveTarget: (chosen: string | null) => { el: HTMLElement } | { scrollTop: number; query: () => HTMLElement | null } | null;
  /** Reactive dependencies triggering re-evaluation while waiting for load or choice. */
  deps: readonly unknown[];
}

/**
 * UX4, UX1: single unified desktop/tablet place-focus rule across Explorer, List, Tiles, and Columns.
 * When Atoms draws a place (reload, enter folder, Back, or mouse/Space view switch), focus goes to:
 * - the chosen row,
 * - with no choice (or one that is gone after load): the place's own row in Explorer, or the first row in other views,
 * - in Explorer, where what is shown has no row in the tree: the title, never another row,
 * - in an empty folder: the list/tree/column container itself.
 * Waits while the folder holding the target is still loading, and never steals focus if the person
 * moved focus elsewhere in the meantime.
 */
export function useAtomsPlaceFocus(spec: PlaceFocusSpec): void {
  const wish = pendingFocusChosen.value;
  const askClosed = asking.value === null;
  const wide = atomsWide.value;
  const isSeeking = seeking.value;
  const isSearchingChosen = searchingChosen.value !== null;
  const awaitingChosen = chosenId.value !== null && chosenAtom.value?.id !== chosenId.value && chosenSettled.value !== chosenId.value;
  const hasLevels = levels.value !== null;
  const awaitingWay = way.value.length === 0 && typeof location !== "undefined" && location.pathname.startsWith("/atoms/");
  const specRef = useRef(spec);
  specRef.current = spec;
  const mountedRef = useRef(true);
  const activeWishRef = useRef(wish);
  if (wish) activeWishRef.current = wish;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    // A wish made since this was drawn is for what is drawn next: here it would give the focus to a title about to go.
    if (!wish || !wide || wish !== pendingFocusChosen.peek()) return;
    const { hidden, loading, containerRef, scrollContainerRef, resolveTarget } = specRef.current;
    if (hidden) {
      if (!canMovePlaceFocus(null)) {
        pendingFocusChosen.value = false;
        return;
      }
      if (isSeeking || isSearchingChosen || awaitingChosen || !hasLevels || awaitingWay || loading) return;
      const title = findViewTitle();
      if (title === null) return;
      pendingFocusChosen.value = false;
      title.focus({ preventScroll: true });
      return;
    }
    const container = containerRef.current;
    if (!canMovePlaceFocus(container)) {
      pendingFocusChosen.value = false;
      return;
    }
    if (isSeeking || isSearchingChosen || awaitingChosen || !hasLevels || awaitingWay || loading) return;
    if (container === null) return;

    // UX4: what is chosen here but has no row (one far down, not read yet) gives the focus to the view, never to the first row.
    const id = chosenId.value;
    const wished = id === null || way.value.some(a => a.id === id) ? null : id;
    const target = resolveTarget(wished);
    pendingFocusChosen.value = false;

    if (target === null) {
      container.focus({ preventScroll: true });
      return;
    }
    if ("el" in target) {
      target.el.focus({ preventScroll: true });
      if (chosenId.value !== null) {
        target.el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      return;
    }
    const scroller = scrollContainerRef?.current ?? container;
    scroller.scrollTop = target.scrollTop;
    const focusAfterScroll = () => {
      if (!mountedRef.current || activeWishRef.current !== wish || !canMovePlaceFocus(container)) return;
      const el = target.query();
      if (el !== null) el.focus({ preventScroll: true });
      else container.focus({ preventScroll: true });
    };
    const immediate = target.query();
    if (immediate !== null) {
      immediate.focus({ preventScroll: true });
    } else {
      requestAnimationFrame(() => {
        if (!mountedRef.current || activeWishRef.current !== wish || !canMovePlaceFocus(container)) return;
        const el = target.query();
        if (el !== null) el.focus({ preventScroll: true });
        else requestAnimationFrame(focusAfterScroll);
      });
    }
  }, [wish, askClosed, wide, isSeeking, isSearchingChosen, awaitingChosen, hasLevels, awaitingWay, spec.hidden, spec.loading, ...spec.deps]);
}

/**
 * MK11: where one folder fills the view (List, Tiles), what was selected in it is let go when
 * another folder is shown, however one comes to it: also by a way that takes the view away
 * while the place is looked for (Search, the side bar), so the view itself cannot remember it.
 */
let folderShown = activeFolderPath(way.peek()).at(-1)?.id ?? null;
effect(() => {
  const id = activeFolderPath(way.value).at(-1)?.id ?? null;
  if (id === folderShown) return;
  folderShown = id;
  untracked(() => {
    if (atomsWide.value && (atomsView.value === "list" || atomsView.value === "tiles")) clearSelection();
  });
});

/** MK11: a phone selects rows in a way of its own, so what is selected is let go when the window crosses a phone's width. */
let wideShown = atomsWide.peek();
effect(() => {
  if (atomsWide.value === wideShown) return;
  wideShown = atomsWide.value;
  untracked(clearSelection);
});

/** Per-folder cache of the last known `atom.create` answer so switching views never flickers `+ New` or shifts `ⓘ`. */
const canMakeCache = new Map<string, boolean>();
onSignOutClean(() => canMakeCache.clear());

/** MK1 to MK3: New file & New folder permission check and modal sheets for the active folder. */
export function useNewFolder(path: readonly AtomSeen[]) {
  const folder = path.at(-1);
  const makeable = makeableIn(path);
  const held = useHeld(makeable ? folder?.id : undefined, ["atom.create"]);
  if (folder !== undefined && held["atom.create"] !== undefined) {
    canMakeCache.set(folder.id, held["atom.create"]);
  }
  const open = folder !== undefined && sheetOpen.value?.sheet === "new" && sheetOpen.value.of === folder.id;
  const openEntry = open ? sheetOpen.value : null;
  const setOpen = (yes: boolean) => (sheetOpen.value = yes && folder !== undefined ? { sheet: "new", of: folder.id } : null);
  const resolved = held["atom.create"] ?? (folder !== undefined ? canMakeCache.get(folder.id) : undefined);
  const may = makeable && resolved === true;
  const pending = makeable && resolved === undefined;
  const openFile = () => {
    if (folder !== undefined) actionDialog.value = { kind: "new-file", folder, parentPath: path };
  };
  const sheet =
    open && folder !== undefined ? (
      <NewFolderSheet
        folder={folder}
        onClose={() => {
          if (sheetOpen.value === openEntry) sheetOpen.value = null;
        }}
        done={made => {
          selectAtom(made, { parentPath: path });
          marked.value = made.id;
          focusRow(made.id);
        }}
      />
    ) : null;
  return { may, pending, open: () => setOpen(true), openFile, sheet };
}

/** UX15: empty folder state (whole view or compact inline line). */
export function EmptyOf({ atom, whole, make }: { atom: AtomSeen | undefined; whole: boolean; make?: () => void }) {
  if (atom === undefined) {
    return (
      <EmptyView title="No atoms yet" sign="atoms">
        Atoms you keep will be here.
      </EmptyView>
    );
  }
  const mine = atom.id === me.value?.directory;
  if (!whole) return <Empty>{mine ? "Nothing is in My Atoms yet." : "This folder is empty."}</Empty>;
  const action = make === undefined ? undefined : { label: "New folder", onClick: make };
  return mine ? (
    <EmptyView title="My Atoms is empty" action={action}>
      What you and your apps keep in avioos will be here.
    </EmptyView>
  ) : (
    <EmptyView title="This folder is empty" action={action} />
  );
}

/** Shared pagination footer for folder lists: Retry Banner on failure, Load more otherwise (UX15). */
export function MoreFooter({ entry, folderId }: { entry: FolderEntry; folderId: string }) {
  return (
    <div class="atoms-more">
      {entry.moreError !== null ? (
        <Banner tone="failure" action={{ label: "Try again", busy: entry.loadingMore, onClick: () => void loadMoreFolder(folderId) }}>
          {entry.moreError}
        </Banner>
      ) : (
        <Button kind="plain" busy={entry.loadingMore} onClick={() => void loadMoreFolder(folderId)}>
          Load more
        </Button>
      )}
    </div>
  );
}

/** Shows the empty-more or retry state when a folder's pages so far hold nothing for the person. */
export function EmptyMore({ entry, folderId }: { entry: FolderEntry; folderId: string }) {
  useEffect(() => () => {
    const cur = getFolderEntry(folderId);
    if (cur && cur.atoms.length === 0 && cur.next === null && cur.moreError === null && cur.failed === null) {
      requestAnimationFrame(() => {
        const ae = document.activeElement;
        if (!ae || ae === document.body) document.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
      });
    }
  }, [folderId]);
  if (entry.moreError !== null) return <MoreFooter entry={entry} folderId={folderId} />;
  return (
    <EmptyView title="Nothing to show yet" action={{ label: "Load more", busy: entry.loadingMore, onClick: () => void loadMoreFolder(folderId) }}>
      There may be more in this folder.
    </EmptyView>
  );
}

const VIEW_MODES: ReadonlyArray<{ id: AtomsViewMode; label: string; icon: () => ComponentChildren }> = [
  { id: "columns", label: "Columns", icon: () => <ColumnsViewIcon /> },
  { id: "list", label: "List", icon: () => <ListViewIcon /> },
  { id: "tiles", label: "Tiles", icon: () => <TilesViewIcon /> },
  { id: "explorer", label: "Explorer", icon: () => <ExplorerViewIcon /> },
];

import type { AtomsOptionsSheetProps } from "./atoms-menu";

/** Lazy wrapper keeping `AtomsOptionsSheet` inside `atoms-menu` so the Atoms entry chunk stays within SH4, with retry on chunk failure. */
export const AtomsOptionsSheet = lazyPart<AtomsOptionsSheetProps>({
  load: () => import("./atoms-menu").then(m => m.AtomsOptionsSheet),
  waiting: null,
});

/**
 * UX1, UX22: Desktop & Tablet Atoms top bar.
 * Leading-edge breadcrumbs on the left; 4-view segmented switcher, Info toggle, Options, and + New on the right.
 * On Tablet (`!columns.value`), the view segments are icons.
 */
/** Computes whether the trailing Information panel is shown for List/Tiles/Explorer/Open. */
export function isInfoPanelOpen(): boolean {
  if (atomsView.value === "list" && !atomsOpen.value) {
    return infoChoice.value ?? listPanelDefault.value;
  }
  return infoOpen.value;
}

/** Toggles the trailing Information panel, remembering explicit close/open for List in this session. */
export function toggleInfoPanel(): void {
  if (atomsView.value === "list" && !atomsOpen.value) {
    const next = !(infoChoice.value ?? listPanelDefault.value);
    infoChoice.value = next;
    infoOpen.value = next;
  } else {
    infoOpen.value = !infoOpen.value;
  }
}

const LazyNewItemMenu = lazyPart<{
  anchorEl: HTMLElement | null;
  onNewFile: () => void;
  onNewFolder: () => void;
  onClose: () => void;
}>({
  load: () => import("./atoms-menu").then(m => m.NewItemMenu),
  waiting: null,
});

export interface AtomsBarEditAction {
  /** `"held"` keeps the button's place, unseen, while it is not known yet whether the file may be edited. */
  mode: "edit" | "done" | "held";
  label?: string;
  disabled?: boolean;
  onClick: () => void;
}

export interface AtomsBarMeta {
  when: string;
  by: string;
  byAgent?: boolean;
  byHiddenAgent?: boolean;
  byTitle?: string;
  label: string;
}

export function AtomsBar({
  path,
  crumbsPath,
  omitMoreWhenTight = false,
  leadControls,
  meta,
  editAction,
  canMake,
  newPending = false,
  onMake,
  onMakeFile,
  protectedAction,
  infoActive: infoActiveProp,
  onToggleInfo,
  binVisible = false,
  fallback = false,
}: {
  path: readonly AtomSeen[];
  crumbsPath?: readonly AtomSeen[];
  omitMoreWhenTight?: boolean;
  leadControls?: ComponentChildren;
  meta?: AtomsBarMeta | null;
  editAction?: AtomsBarEditAction | null;
  canMake: boolean;
  newPending?: boolean;
  onMake: () => void;
  onMakeFile?: () => void;
  protectedAction?: { label: string; onClick: () => void };
  infoActive?: boolean;
  onToggleInfo?: () => void;
  binVisible?: boolean;
  fallback?: boolean;
}) {
  const [optionsMenuEl, setOptionsMenuEl] = useState<HTMLElement | null>(null);
  const [newMenuEl, setNewMenuEl] = useState<HTMLElement | null>(null);
  const currentView = atomsView.value;
  const fullLabels = columns.value;
  const infoActive = infoActiveProp ?? isInfoPanelOpen();
  const toggleInfo = onToggleInfo ?? toggleInfoPanel;
  const inFocus = focusShown.value;
  const crumbs = crumbsOf(crumbsPath ?? path);
  const folderSet = activeFolderPath(path);
  const folder = folderSet.at(-1);
  const offerFocus = !inFocus && !protectedAction && folder !== undefined && canFocusFolder(folder, folderSet.at(-2));
  const handleNewFile =
    onMakeFile ??
    (() => {
      if (folder !== undefined) actionDialog.value = { kind: "new-file", folder, parentPath: folderSet };
    });

  // Keep keyboard focus on the activated view button when the newly mounted view's AtomsBar renders (radio-group feel).
  useEffect(() => {
    if (fallback) return;
    const targetView = pendingFocusViewBtn.value;
    if (targetView === null || targetView !== atomsView.value) return;
    pendingFocusViewBtn.value = null;
    const btn = document.querySelector<HTMLElement>(`.segmented-btn[data-view="${CSS.escape(targetView)}"]`);
    btn?.focus({ preventScroll: true });
  }, [fallback]);

  const showWhenRaw = Boolean(fullLabels && meta?.when);
  const showByRaw = Boolean(meta?.by);
  const leadRef = useRef<HTMLSpanElement>(null);
  const metaRef = useRef<HTMLSpanElement>(null);
  const whenRef = useRef<HTMLSpanElement>(null);
  const byRef = useRef<HTMLSpanElement>(null);
  const byTextRef = useRef<HTMLSpanElement>(null);
  const hideByBelowRef = useRef<number | null>(null);
  const hideWhenBelowRef = useRef<number | null>(null);
  const [byTooNarrow, setByTooNarrow] = useState(false);
  const [whenTooNarrow, setWhenTooNarrow] = useState(false);

  useEffect(() => {
    if (!showByRaw && !showWhenRaw) {
      hideByBelowRef.current = null;
      hideWhenBelowRef.current = null;
      setByTooNarrow(false);
      setWhenTooNarrow(false);
      return;
    }
    const lead = leadRef.current;
    if (lead === null || typeof ResizeObserver === "undefined") return;
    const check = () => {
      const leadW = lead.clientWidth;
      const metaEl = metaRef.current;
      const whenEl = whenRef.current;
      const byEl = byRef.current;
      const byTextEl = byTextRef.current;
      const whenClipped =
        whenEl !== null &&
        metaEl !== null &&
        (whenEl.scrollWidth > whenEl.clientWidth + 0.5 ||
          metaEl.scrollWidth > metaEl.clientWidth + 0.5 ||
          whenEl.getBoundingClientRect().right > metaEl.getBoundingClientRect().right + 0.5);
      const byClipped =
        byEl !== null &&
        byTextEl !== null &&
        byTextEl.scrollWidth > byTextEl.clientWidth + 0.5 &&
        byEl.getBoundingClientRect().width < 48;

      if (byEl !== null && (byClipped || whenClipped)) {
        hideByBelowRef.current = leadW + 8;
        setByTooNarrow(true);
        return;
      }
      if (byEl === null && whenEl !== null && whenClipped) {
        hideWhenBelowRef.current = leadW + 8;
        setWhenTooNarrow(true);
        return;
      }
      if (whenEl === null && hideWhenBelowRef.current !== null && leadW > hideWhenBelowRef.current) {
        hideWhenBelowRef.current = null;
        setWhenTooNarrow(false);
        return;
      }
      if (byEl === null && hideByBelowRef.current !== null && leadW > hideByBelowRef.current) {
        hideByBelowRef.current = null;
        setByTooNarrow(false);
      }
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(lead);
    return () => ro.disconnect();
  }, [showByRaw, showWhenRaw, meta?.by, meta?.when, meta?.byAgent, byTooNarrow, whenTooNarrow]);

  const showBy = showByRaw && !byTooNarrow;
  // The time alone means one's own change: where another person's name has no room, the time goes with it.
  const showWhen = showWhenRaw && !whenTooNarrow && (showBy || !showByRaw || meta?.byAgent === true);
  const showAgentSignOnly = Boolean(meta?.byAgent && !showBy && showWhen);
  const hasMeta = meta !== null && meta !== undefined && (showWhen || showBy);
  const leadNode =
    leadControls || crumbs.length > 0 || hasMeta || !inFocus ? (
      <span class="atoms-bar-lead" ref={leadRef}>
        {leadControls}
        {crumbs.length > 0 ? (
          <Crumbs items={crumbs} heading={!inFocus} omitMoreWhenTight={omitMoreWhenTight} />
        ) : !inFocus ? (
          <h1 class="top-bar-title visually-hidden" tabindex={-1}>
            Atoms
          </h1>
        ) : null}
        {hasMeta && meta ? (
          <span ref={metaRef} class={fullLabels ? "atoms-bar-meta" : "atoms-bar-meta narrow"} title={meta.label} aria-label={meta.label}>
            {showWhen ? (
              <span class="atoms-bar-when" ref={whenRef}>
                {meta.when}
              </span>
            ) : null}
            {showWhen && showBy ? <span class="atoms-bar-sep" aria-hidden="true">, </span> : null}
            {showBy ? (
              <span class="atoms-bar-by" ref={byRef}>
                {meta.byAgent ? (
                  <span class="by-agent" title={meta.byTitle}>
                    <AgentIcon small />
                    {meta.byHiddenAgent ? <span class="visually-hidden">agent </span> : null}
                    <span class="atoms-bar-by-text" ref={byTextRef}>
                      <bdi dir="auto">{meta.by}</bdi>
                    </span>
                  </span>
                ) : (
                  <span class="atoms-bar-by-text" ref={byTextRef}>
                    <bdi dir="auto">{meta.by}</bdi>
                  </span>
                )}
              </span>
            ) : showAgentSignOnly ? (
              <span class="atoms-bar-by atoms-bar-by-icon" title={meta.byTitle}>
                <AgentIcon small />
                <span class="visually-hidden">agent</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    ) : null;

  return (
    <>
      <TopBar
        lead
        ownHeading
        heading={false}
        title={leadNode}
        search={inFocus ? openFind : undefined}
        actions={
          <div class="atoms-bar-actions">
            {editAction?.mode === "held" ? (
              <span class="edit-place" aria-hidden="true">
                {editAction.label ?? "Edit"}
              </span>
            ) : editAction ? (
              <button
                type="button"
                class="button plain small explorer-action-btn"
                data-edit-action={editAction.mode}
                disabled={editAction.disabled}
                onClick={editAction.onClick}
              >
                {editAction.label ?? (editAction.mode === "edit" ? "Edit" : "Done")}
              </button>
            ) : null}
            <SegmentedControl
              mode="group"
              label="View"
              value={currentView}
              options={VIEW_MODES.map(mode => ({
                id: mode.id,
                label: mode.label,
                icon: mode.icon,
                showLabel: fullLabels,
                dataView: mode.id,
              }))}
              onChange={(next, fromKeyboard) => switchAtomsView(next, { focusViewBtn: fromKeyboard })}
            />
            {offerFocus ? (
              <Button
                kind="quiet"
                size="small"
                ariaKeyShortcuts={isMacPlatform() ? "Alt+F" : undefined}
                hint={isMacPlatform() ? ["Focus", "⌥F"] : undefined}
                onClick={() => void runFocusAction((m, guard) => m.enterFocus({ atom: folder!, path: folderSet }, guard))}
              >
                Focus
              </Button>
            ) : null}
            <button
              type="button"
              class={infoActive ? "atoms-tool-btn active" : "atoms-tool-btn"}
              aria-label="Info"
              title="Info"
              aria-pressed={infoActive ? "true" : "false"}
              onClick={toggleInfo}
            >
              <InfoIcon />
            </button>
            <button
              type="button"
              class="atoms-tool-btn"
              aria-label="More"
              title="More"
              aria-haspopup="menu"
              aria-expanded={optionsMenuEl !== null ? "true" : "false"}
              onClick={ev => setOptionsMenuEl(cur => (cur !== null ? null : (ev.currentTarget as HTMLElement)))}
            >
              <DotsIcon />
            </button>
            {protectedAction ? (
              <button type="button" class="button primary small atoms-new-btn" onClick={protectedAction.onClick}>
                {protectedAction.label}
              </button>
            ) : canMake ? (
              <button
                type="button"
                class="button primary small atoms-new-btn"
                aria-label="New"
                title="New"
                aria-haspopup="menu"
                aria-expanded={newMenuEl !== null ? "true" : "false"}
                onClick={ev => setNewMenuEl(cur => (cur !== null ? null : (ev.currentTarget as HTMLElement)))}
              >
                <PlusIcon />
                {fullLabels ? <span>New</span> : null}
              </button>
            ) : newPending ? (
              <span
                class="button primary small atoms-new-btn atoms-new-placeholder"
                aria-hidden="true"
              >
                <PlusIcon />
                {fullLabels ? <span>New</span> : null}
              </span>
            ) : null}
          </div>
        }
      />
      {optionsMenuEl !== null ? <AtomsOptionsSheet anchorEl={optionsMenuEl} onClose={() => setOptionsMenuEl(null)} onBin={inFocus || binVisible ? undefined : openBinPlace} /> : null}
      {newMenuEl !== null ? (
        <LazyNewItemMenu
          anchorEl={newMenuEl}
          onNewFile={handleNewFile}
          onNewFolder={onMake}
          onClose={() => setNewMenuEl(null)}
        />
      ) : null}
    </>
  );
}

/** Multi-select summary inside the open Info panel: shows count and actions that fit all chosen items. */
export function MultiSelectInfoPanel() {
  const published = selectionTargets.value;
  const targets = published ?? [];
  const [groups, setGroups] = useState<ResolvedActionGroup[]>([]);

  useEffect(() => {
    if (targets.length < 2) {
      setGroups([]);
      return;
    }
    let gone = false;
    void resolveActionsForTargets(targets, { showShortcuts: false }).then(g => {
      if (!gone) setGroups(g);
    });
    return () => {
      gone = true;
    };
  }, [published]);

  const actions = groups
    .flatMap(g => g.items)
    .filter(a => a.id === "duplicate" || a.id === "move" || a.id === "bin");
  const safeActions = actions.filter(a => !a.danger);
  const dangerActions = actions.filter(a => a.danger);

  return (
    <article class="inspector" aria-label={`${targets.length} selected`}>
      <header class="inspector-head">
        <h2 class="inspector-name">{`${targets.length} selected`}</h2>
      </header>
      <List label="Actions" inset>
        {safeActions.map(a => (
          <Row
            key={a.id}
            title={a.label}
            action="accent"
            onClick={() => {
              if (a.id === "duplicate") void executeDuplicate(targets);
              else if (a.id === "move") {
                sheetOpener.current = null;
                actionDialog.value = { kind: "batch-move", targets };
              }
            }}
          />
        ))}
        <Row title="Cancel" action="accent" onClick={endSelection} />
        {dangerActions.map(a => (
          <Row
            key={a.id}
            title={a.label}
            action="danger"
            onClick={() => {
              if (a.id === "bin") void executeMoveToBin(targets);
            }}
          />
        ))}
      </List>
    </article>
  );
}

/** Trailing Information panel (`Info`) for List, Tiles, Explorer, and Open views — same Open / Read in Explorer controls as Columns. */
export function AtomsInfoPanel({ hideOpen }: { hideOpen?: boolean } = {}) {
  if (!isInfoPanelOpen()) return null;
  if (selectedIds.value.size >= 2 && (selectionTargets.value?.length ?? 0) >= 2) {
    return (
      <Pane id="inspector" domId="atoms-info-pane" as="aside" label="Info" print class="atoms-info-pane">
        <MultiSelectInfoPanel />
      </Pane>
    );
  }
  const target = chosenAtom.value ?? way.value.at(-1) ?? null;
  const targetPath =
    target === null
      ? []
      : way.value.at(-1)?.id === target.id
        ? way.value
        : way.value.some(a => a.id === target.id)
          ? way.value.slice(0, way.value.findIndex(a => a.id === target.id) + 1)
          : [...way.value, target];
  const inExplorer =
    hideOpen === true ||
    atomsOpen.value ||
    (atomsView.value === "explorer" && target !== null && !isFolder(target));
  return (
    <Pane id="inspector" domId="atoms-info-pane" as="aside" label="Info" print class="atoms-info-pane">
      {target === null ? (
        <Empty>Choose an atom to see it here.</Empty>
      ) : (
        <Inspector
          key={target.id}
          atom={target}
          path={targetPath}
          hideOpen={inExplorer}
          hideAppsFailure={inExplorer && contentState.value.kind === "failed" && contentState.value.atom.id === target.id}
          preview={
            !inExplorer && !isFolder(target)
              ? {
                  parent: targetPath.at(-2),
                  showSpaceHint: finePointer.value,
                  onOpen: () => openAtom(target, targetPath.slice(0, -1)),
                  onReadInExplorer: () => {
                    selectAtom(target, { parentPath: targetPath.slice(0, -1) });
                    switchAtomsView("explorer");
                  },
                }
              : undefined
          }
        />
      )}
    </Pane>
  );
}

/** FL4, UX15: renders locked items for `system/vault`, `system/agents`, or `system/held`. */
export function ProtectedChildren({
  listed,
  label,
  whole,
  showHeaderOpen,
  tabIndexFor,
  onMore,
}: {
  listed: ProtectedListed;
  label: string;
  whole: boolean;
  showHeaderOpen: boolean;
  tabIndexFor?: (id: string) => number | undefined;
  onMore: () => void;
}) {
  if (listed === null) return <Waiting />;
  if ("denied" in listed) {
    return whole ? (
      <EmptyView sign="vault" title="Protected by avioos" />
    ) : (
      <div class="protected-empty" role="status">
        <VaultIcon plain />
        <span>Protected by avioos</span>
      </div>
    );
  }
  if ("failed" in listed) {
    if (notice.value?.tone === "failure") return null;
    return listed.retryable ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
        {listed.failed}
      </Banner>
    ) : (
      <Empty>{listed.failed}</Empty>
    );
  }
  const openApp = (empty = false) => openProtectedApp(listed.app, !columns.value, empty);
  if (listed.items.length === 0 && listed.next === null) {
    return whole ? (
      <EmptyView
        sign="vault"
        title={protectedEmptyText(listed.app)}
        action={{ label: protectedOpenLabel(listed.app), onClick: () => openApp(true) }}
      />
    ) : (
      <div class="protected-empty" role="status">
        <VaultIcon plain />
        <span>{protectedEmptyText(listed.app)}</span>
      </div>
    );
  }
  return (
    <>
      {showHeaderOpen ? (
        <div class="protected-head">
          <Button kind="plain" onClick={() => openApp(false)}>
            {protectedOpenLabel(listed.app)}
          </Button>
        </div>
      ) : null}
      {listed.items.length > 0 ? (
        <List label={label}>
          {listed.items.map(item => (
            <Row
              key={item.id}
              liveId={item.id}
              icon={<VaultIcon />}
              title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
              detail={`${protectedItemKind(item)} · ${saidWhen(item.updated_at)}`}
              chevron
              tabIndex={tabIndexFor?.(item.id)}
              onClick={() => openProtectedItem(listed.app, item, !columns.value)}
            />
          ))}
        </List>
      ) : null}
      {listed.next !== null ? (
        <div class="atoms-more">
          {listed.moreError ? <Banner tone="failure">{listed.moreError}</Banner> : null}
          <Button kind="plain" busy={listed.loadingMore} onClick={onMore}>
            Load more
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** Folder listing path for MK3 New folder: the chosen folder or parent folder of a chosen file. */
export function activeFolderPath(path: readonly AtomSeen[]): readonly AtomSeen[] {
  const last = path.at(-1);
  return last !== undefined && !isFolder(last) ? path.slice(0, -1) : path;
}

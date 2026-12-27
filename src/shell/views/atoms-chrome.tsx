// UX1, UX9, UX11, UX22, MK3, FL2: shared desktop/tablet Atoms top bar (leading-edge crumbs,
// four-view switcher, About toggle, options sheet, + New folder), banners, trailing About
// panel, empty folder state, and FL4 protected-folder list helper.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { again, go } from "../address";
import { onSignOutClean } from "../announce";
import {
  changeOrder,
  contentState,
  focusChosenSeq,
  infoChoice,
  infoOpen,
  openAtom,
  pendingFocusChosen,
  pendingFocusTarget,
  pendingFocusViewBtn,
  searchingChosen,
  selectAtom,
  switchAtomsView,
} from "../atoms-store";
import { actionDialog, isMacPlatform, openBinPlace } from "../atoms-actions";
import { changingActionsWaiting, makeableIn, marked, plainShown, sheetOpen, focusRow, useHeld } from "../changing";
import { levels, mineOnly } from "../first-level";
import { focusOn, focusShown } from "../focus";
import { runFocusAction } from "../focus-load";
import { canFocusFolder, isFolder } from "../kinds";
import { canApplyLateFocus } from "../late-focus";
import { MY_ATOMS, nameOf } from "../names";
import { keyScrolledThisVisit } from "../panes";
import { atomsOrder, atomsView, setShowSystemAtoms, showSystemAtoms, type AtomsOrder, type AtomsViewMode } from "../prefs";
import {
  openProtectedApp,
  openProtectedItem,
  protectedEmptyText,
  protectedItemKind,
  protectedOpenLabel,
  type ProtectedListed,
} from "../protected";
import { asking, atomsOpen, chosenAtom, chosenId, finding, me, notice, openFind, seeking, way, type AtomSeen } from "../state";
import { Banner, Button, IconButton, InfoIcon, List, LiveBanner, Pane, TopBar, Waiting } from "../ui/components";
import { Row } from "../ui/row";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { Empty, EmptyView } from "../ui/empty-view";
import {
  BinIcon,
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
import { Sheet } from "../ui/sheet";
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
      const sub = path.slice(focusIdx);
      if (sub.length <= 1) return [];
      return sub.map((atom, i) => ({
        key: atom.id,
        label: plainShown(nameOf(atom)),
        current: i === sub.length - 1,
        onClick: () => {
          atomsOpen.value = false;
          go({ place: "atoms", id: atom.id }, { chosen: null, open: false });
        },
      }));
    }
  }
  const steps: Crumb[] = path.map((atom, i) => ({
    key: atom.id,
    label: plainShown(nameOf(atom)),
    current: i === path.length - 1,
    onClick: () => {
      atomsOpen.value = false;
      go({ place: "atoms", id: atom.id }, { chosen: null, open: false });
    },
  }));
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
      if (active.classList.contains("view-switch-btn")) return true;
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
  resolveTarget: () => { el: HTMLElement } | { scrollTop: number; query: () => HTMLElement | null } | null;
  /** Reactive dependencies triggering re-evaluation while waiting for load or choice. */
  deps: readonly unknown[];
}

/**
 * UX4, UX1: single unified desktop/tablet place-focus rule across Explorer, List, Tiles, and Columns.
 * When Atoms draws a place (reload, enter folder, Back, or mouse/Space view switch), focus goes to:
 * - the chosen row,
 * - with no choice (or missing after load): the place's own row in Explorer, or the first row in other views,
 * - in an empty folder: the list/tree/column container itself.
 * Waits while the folder holding the target is still loading, and never steals focus if the person
 * moved focus elsewhere in the meantime.
 */
export function useAtomsPlaceFocus(spec: PlaceFocusSpec): void {
  const wantFocus = pendingFocusChosen.value;
  const focusSeq = focusChosenSeq.value;
  const targetWish = pendingFocusTarget.value;
  const currentWayId = way.value.at(-1)?.id ?? null;
  const currentFocusId = focusOn.value?.id ?? null;
  const isFocusShown = focusShown.value;
  const askClosed = asking.value === null;
  const wide = atomsWide.value;
  const isSeeking = seeking.value;
  const isSearchingChosen = searchingChosen.value !== null;
  const hasLevels = levels.value !== null;
  const awaitingWay = way.value.length === 0 && typeof location !== "undefined" && location.pathname.startsWith("/atoms/");
  const specRef = useRef(spec);
  specRef.current = spec;
  useEffect(() => {
    if (!wantFocus || !wide || !pendingFocusChosen.value) {
      if (!pendingFocusChosen.value && pendingFocusTarget.value !== null) {
        pendingFocusTarget.value = null;
      }
      return;
    }
    const expected = pendingFocusTarget.value;
    if (expected !== null) {
      if (typeof location !== "undefined" && expected.expectedPath !== location.pathname) {
        pendingFocusTarget.value = null;
      } else if (
        currentWayId !== expected.wayId ||
        currentFocusId !== expected.focusId ||
        (expected.focusId !== null && !isFocusShown)
      ) {
        // The drawn list is not the place gone to yet (e.g. a View Transition is about to swap it).
        return;
      }
    }
    const { hidden, loading, containerRef, scrollContainerRef, resolveTarget } = specRef.current;
    if (hidden) return;
    const container = containerRef.current;
    if (!canMovePlaceFocus(container)) {
      pendingFocusChosen.value = false;
      pendingFocusTarget.value = null;
      return;
    }
    if (isSeeking || isSearchingChosen || !hasLevels || awaitingWay || loading) return;
    if (container === null) return;

    const target = resolveTarget();
    pendingFocusChosen.value = false;
    pendingFocusTarget.value = null;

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
      if (!canMovePlaceFocus(container)) return;
      const el = target.query();
      if (el !== null) el.focus({ preventScroll: true });
      else container.focus({ preventScroll: true });
    };
    const immediate = target.query();
    if (immediate !== null) {
      immediate.focus({ preventScroll: true });
    } else {
      requestAnimationFrame(() => {
        if (!canMovePlaceFocus(container)) return;
        const el = target.query();
        if (el !== null) el.focus({ preventScroll: true });
        else requestAnimationFrame(focusAfterScroll);
      });
    }
  }, [wantFocus, focusSeq, targetWish, currentWayId, currentFocusId, isFocusShown, askClosed, wide, isSeeking, isSearchingChosen, hasLevels, awaitingWay, spec.hidden, spec.loading, ...spec.deps]);
}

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
  return { may, open: () => setOpen(true), openFile, sheet };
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

const VIEW_MODES: ReadonlyArray<{ id: AtomsViewMode; label: string; icon: () => ComponentChildren }> = [
  { id: "columns", label: "Columns", icon: () => <ColumnsViewIcon /> },
  { id: "list", label: "List", icon: () => <ListViewIcon /> },
  { id: "tiles", label: "Tiles", icon: () => <TilesViewIcon /> },
  { id: "explorer", label: "Explorer", icon: () => <ExplorerViewIcon /> },
];

/** Desktop & Tablet options sheet: ordering (Name / Changed / Kind) + Show/Hide system atoms. */
export function AtomsOptionsSheet({
  onClose,
  onAbout,
  showAbout,
  onSelect,
  onFocus,
  onLeaveFocus,
  onBin,
}: {
  onClose: () => void;
  onAbout?: () => void;
  showAbout?: boolean;
  onSelect?: () => void;
  onFocus?: () => void;
  onLeaveFocus?: () => void;
  onBin?: () => void;
}) {
  const order = atomsOrder.value;
  const shown = showSystemAtoms.value;
  const orderLabel = (by: AtomsOrder["by"], base: string) => {
    if (order.by !== by) return base;
    return `${base} (${order.dir === "asc" ? "A–Z" : "Z–A"})`;
  };
  const changedLabel =
    order.by === "changed" ? `Order by Last changed (${order.dir === "desc" ? "newest first" : "oldest first"})` : "Order by Last changed";
  return (
    <Sheet title="Options" titleHidden cancel="Cancel" onClose={onClose}>
      <List label="Order by" inset>
        <Row
          title={orderLabel("name", "Order by Name")}
          checked={order.by === "name"}
          onClick={() => {
            onClose();
            changeOrder("name");
          }}
        />
        <Row
          title={changedLabel}
          checked={order.by === "changed"}
          onClick={() => {
            onClose();
            changeOrder("changed");
          }}
        />
        <Row
          title={orderLabel("kind", "Order by Kind")}
          checked={order.by === "kind"}
          onClick={() => {
            onClose();
            changeOrder("kind");
          }}
        />
      </List>
      {onBin ? (
        <List label="Bin" inset>
          <Row
            title="Bin"
            icon={<BinIcon />}
            onClick={() => {
              onClose();
              onBin();
            }}
          />
        </List>
      ) : null}
      <List label="Atoms options" inset>
        {onFocus ? (
          <Row
            title="Focus"
            onClick={() => {
              onClose();
              onFocus();
            }}
          />
        ) : onLeaveFocus ? (
          <Row
            title="Leave Focus"
            onClick={() => {
              onClose();
              onLeaveFocus();
            }}
          />
        ) : null}
        {onSelect ? (
          <Row
            title="Select"
            onClick={() => {
              onClose();
              onSelect();
            }}
          />
        ) : null}
        {showAbout && onAbout ? (
          <Row
            title="About"
            onClick={() => {
              onAbout();
              onClose();
            }}
          />
        ) : null}
        <Row
          title={shown ? "Hide system atoms" : "Show system atoms"}
          onClick={() => {
            onClose();
            void setShowSystemAtoms(!shown);
          }}
        />
      </List>
    </Sheet>
  );
}

/**
 * UX1, UX22: Desktop & Tablet Atoms top bar.
 * Leading-edge breadcrumbs on the left; 4-view segmented switcher, About toggle, Options, and + New on the right.
 * On Tablet (`!columns.value`), inactive view segments collapse to icons while the active view keeps its label.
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

function LazyNewItemMenu(props: {
  anchorEl: HTMLElement | null;
  onNewFile: () => void;
  onNewFolder: () => void;
  onClose: () => void;
}) {
  const [Comp, setComp] = useState<typeof import("./atoms-menu").NewItemMenu | null>(null);
  useEffect(() => {
    let gone = false;
    void import("./atoms-menu").then(m => {
      if (!gone) setComp(() => m.NewItemMenu);
    });
    return () => {
      gone = true;
    };
  }, []);
  return Comp !== null ? <Comp {...props} /> : null;
}

export function AtomsBar({
  path,
  canMake,
  onMake,
  onMakeFile,
  protectedAction,
  infoActive: infoActiveProp,
  onToggleInfo,
}: {
  path: readonly AtomSeen[];
  canMake: boolean;
  onMake: () => void;
  onMakeFile?: () => void;
  protectedAction?: { label: string; onClick: () => void };
  infoActive?: boolean;
  onToggleInfo?: () => void;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [newMenuEl, setNewMenuEl] = useState<HTMLElement | null>(null);
  const currentView = atomsView.value;
  const fullLabels = columns.value;
  const infoActive = infoActiveProp ?? isInfoPanelOpen();
  const toggleInfo = onToggleInfo ?? toggleInfoPanel;
  const inFocus = focusShown.value;
  const crumbs = crumbsOf(path);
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
    const targetView = pendingFocusViewBtn.value;
    if (targetView === null || targetView !== atomsView.value) return;
    pendingFocusViewBtn.value = null;
    const btn = document.querySelector<HTMLElement>(`.view-switch-btn[data-view="${CSS.escape(targetView)}"]`);
    btn?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <TopBar
        lead
        heading={!inFocus}
        title={crumbs.length > 0 ? <Crumbs items={crumbs} /> : null}
        search={inFocus ? openFind : undefined}
        actions={
          <div class="atoms-bar-actions">
            <div class="view-switch" role="group" aria-label="View">
              {VIEW_MODES.map(mode => {
                const active = currentView === mode.id;
                const showLabel = fullLabels || active;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    class={active ? "view-switch-btn active" : "view-switch-btn"}
                    data-view={mode.id}
                    aria-label={mode.label}
                    title={mode.label}
                    aria-pressed={active ? "true" : "false"}
                    onClick={e => switchAtomsView(mode.id, { focusViewBtn: e.detail === 0 })}
                  >
                    {mode.icon()}
                    {showLabel ? <span class="view-switch-label">{mode.label}</span> : null}
                  </button>
                );
              })}
            </div>
            {offerFocus ? (
              <Button
                kind="quiet"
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
              aria-label="About"
              title="About"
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
              onClick={() => setOptionsOpen(true)}
            >
              <DotsIcon />
            </button>
            {protectedAction ? (
              <button type="button" class="atoms-new-btn" onClick={protectedAction.onClick}>
                {protectedAction.label}
              </button>
            ) : canMake ? (
              <button
                type="button"
                class={fullLabels ? "atoms-new-btn" : "atoms-tool-btn atoms-new-icon"}
                aria-label="New"
                title="New"
                aria-haspopup="menu"
                aria-expanded={newMenuEl !== null ? "true" : "false"}
                onClick={ev => setNewMenuEl(cur => (cur !== null ? null : (ev.currentTarget as HTMLElement)))}
              >
                <PlusIcon />
                {fullLabels ? <span>New</span> : null}
              </button>
            ) : null}
          </div>
        }
      />
      {optionsOpen ? <AtomsOptionsSheet onClose={() => setOptionsOpen(false)} onBin={inFocus ? undefined : openBinPlace} /> : null}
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

/** Trailing Information panel (`About`) for List, Tiles, Explorer, and Open views — same Open / Read in Explorer controls as Columns. */
export function AtomsInfoPanel({ hideOpen }: { hideOpen?: boolean } = {}) {
  if (!isInfoPanelOpen()) return null;
  const target = chosenAtom.value ?? way.value.at(-1) ?? null;
  const targetPath =
    target === null
      ? []
      : way.value.at(-1)?.id === target.id
        ? way.value
        : way.value.some(a => a.id === target.id)
          ? way.value.slice(0, way.value.findIndex(a => a.id === target.id) + 1)
          : [...way.value, target];
  const inExplorer = hideOpen === true || atomsView.value === "explorer" || atomsOpen.value;
  return (
    <Pane id="inspector" domId="atoms-info-pane" as="aside" label="About" print class="atoms-info-pane">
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
          {listed.items.length > 0 ? <p class="atoms-more-note">{listed.items.length} shown</p> : null}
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

// UX1, UX9, UX11, UX22, MK3, FL2: shared desktop/tablet Atoms top bar (leading-edge crumbs,
// four-view switcher, About toggle, options sheet, + New folder), banners, trailing About
// panel, empty folder state, and FL4 protected-folder list helper.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { again, go } from "../address";
import { onSignOutClean } from "../announce";
import {
  changeOrder,
  infoChoice,
  infoOpen,
  openAtom,
  pendingFocusViewBtn,
  selectAtom,
  switchAtomsView,
} from "../atoms-store";
import { makeableIn, marked, plainShown, sheetOpen, focusRow, useHeld } from "../changing";
import { mineOnly } from "../first-level";
import { isFolder } from "../kinds";
import { MY_ATOMS, nameOf } from "../names";
import { atomsOrder, atomsView, setShowSystemAtoms, showSystemAtoms, type AtomsOrder, type AtomsViewMode } from "../prefs";
import {
  openProtectedApp,
  openProtectedItem,
  protectedEmptyText,
  protectedItemKind,
  protectedOpenLabel,
  type ProtectedListed,
} from "../protected";
import { atomsOpen, chosenAtom, me, notice, way, type AtomSeen } from "../state";
import { Banner, Button, Empty, IconButton, InfoIcon, List, LiveBanner, Pane, Row, TopBar, Waiting } from "../ui/components";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { EmptyView } from "../ui/empty-view";
import {
  ColumnsViewIcon,
  DotsIcon,
  ExplorerViewIcon,
  ListViewIcon,
  PlusIcon,
  TilesViewIcon,
  VaultIcon,
} from "../ui/icons";
import { columns, finePointer, listPanelDefault } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { said } from "../words";
import { MovedBanner, NewFolderSheet } from "./changes";
import { Inspector } from "./inspector";

/** UX22, FL2: leading-edge crumbs for Atoms: My Atoms (when alone) or Atoms, then each folder on the way. */
export function crumbsOf(path: readonly AtomSeen[]): Crumb[] {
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

/** SC2: route notice, moved banner, and live-paused banner shared across all Atoms views. */
export function AtomsBanners() {
  return (
    <>
      {notice.value !== null ? (
        <Banner
          tone={notice.value.tone}
          action={notice.value.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined}
        >
          {notice.value.text}
        </Banner>
      ) : null}
      <MovedBanner />
      <LiveBanner />
    </>
  );
}

/** Per-folder cache of the last known `atom.create` answer so switching views never flickers `+ New` or shifts `ⓘ`. */
const canMakeCache = new Map<string, boolean>();
onSignOutClean(() => canMakeCache.clear());

/** MK1 to MK3: New folder permission check and modal sheet for the active folder. */
export function useNewFolder(path: readonly AtomSeen[]) {
  const folder = path.at(-1);
  const makeable = makeableIn(path);
  const held = useHeld(makeable ? folder?.id : undefined, ["atom.create"]);
  if (folder !== undefined && held["atom.create"] !== undefined) {
    canMakeCache.set(folder.id, held["atom.create"]);
  }
  const open = folder !== undefined && sheetOpen.value?.sheet === "new" && sheetOpen.value.of === folder.id;
  const setOpen = (yes: boolean) => (sheetOpen.value = yes && folder !== undefined ? { sheet: "new", of: folder.id } : null);
  const resolved = held["atom.create"] ?? (folder !== undefined ? canMakeCache.get(folder.id) : undefined);
  const may = makeable && resolved === true;
  const sheet =
    open && folder !== undefined ? (
      <NewFolderSheet
        folder={folder}
        onClose={() => setOpen(false)}
        done={made => {
          selectAtom(made, { parentPath: path });
          marked.value = made.id;
          focusRow(made.id);
        }}
      />
    ) : null;
  return { may, open: () => setOpen(true), sheet };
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
}: {
  onClose: () => void;
  onAbout?: () => void;
  showAbout?: boolean;
}) {
  const order = atomsOrder.value;
  const shown = showSystemAtoms.value;
  const orderLabel = (by: AtomsOrder["by"], base: string) => {
    if (order.by !== by) return base;
    return `${base} (${order.dir === "asc" ? "A–Z" : "Z–A"})`;
  };
  const changedLabel =
    order.by === "changed" ? `Changed (${order.dir === "desc" ? "newest first" : "oldest first"})` : "Changed";
  return (
    <Sheet title="Options" cancel="Cancel" onClose={onClose}>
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
      <List label="Atoms options" inset>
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
          action="accent"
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

export function AtomsBar({
  path,
  canMake,
  onMake,
  protectedAction,
  infoActive: infoActiveProp,
  onToggleInfo,
}: {
  path: readonly AtomSeen[];
  canMake: boolean;
  onMake: () => void;
  protectedAction?: { label: string; onClick: () => void };
  infoActive?: boolean;
  onToggleInfo?: () => void;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const currentView = atomsView.value;
  const fullLabels = columns.value;
  const infoActive = infoActiveProp ?? isInfoPanelOpen();
  const toggleInfo = onToggleInfo ?? toggleInfoPanel;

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
        title={<Crumbs items={crumbsOf(path)} />}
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
                aria-label="New folder"
                title="New folder"
                onClick={onMake}
              >
                <PlusIcon />
                {fullLabels ? <span>New</span> : null}
              </button>
            ) : null}
          </div>
        }
      />
      {optionsOpen ? <AtomsOptionsSheet onClose={() => setOptionsOpen(false)} /> : null}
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
    <Pane id="inspector" as="aside" label="About" print class="atoms-info-pane">
      {target === null ? (
        <Empty>Choose an atom to see it here.</Empty>
      ) : (
        <Inspector
          key={target.id}
          atom={target}
          path={targetPath}
          hideOpen={inExplorer}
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
    return listed.failed === said("network.failed") ? (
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

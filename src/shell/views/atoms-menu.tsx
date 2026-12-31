// MK3, MK7, MK8, MK11: unified Atoms action menu (desktop/tablet floating popover & phone bottom sheet),
// + New menu (New file / New folder), NewFileSheet, and BatchMoveSheet.

import { useEffect, useState } from "preact/hooks";
import { NewFileSheet as BaseNewFileSheet } from "./new-file-sheet";
import {
  actionDialog,
  appLabelOf,
  atomMenu,
  closeAtomMenu,
  executeBatchMove,
  executeOpenWith,
  resolveActionsForTargets,
  runAtomAction,
  shouldIgnoreMenuBackdropClick,
  type AtomActionTarget,
  type ResolvedActionGroup,
} from "../atoms-actions";
import { foldersVersion, getFolderEntry, openContentMode, selectAtom, changeOrder } from "../atoms-store";
import { announce, asShown, captureActionPress, focusRow, marked, plainShown, takeFocusWish, useHeld, type ActionDialogState } from "../changing";
import { levels, mineOnly } from "../first-level";
import { requestFocusEditFrame } from "../opening-load";
import { iconKindOf, isFolder, readable } from "../kinds";
import { changedByOf } from "../changed-by";
import { nameOf } from "../names";
import { atomsOrder, setShowSystemAtoms, showSystemAtoms, type AtomsOrder } from "../prefs";
import { asking, atomsOpen, finding, sheetOpener, stopAllOpen, way, type AtomSeen } from "../state";
import { ActionMenu, type ActionMenuGroup } from "../ui/action-menu";
import { AgentIcon } from "../ui/agent-icon";
import { Banner, Button, Chevron, List, Waiting } from "../ui/components";
import { FolderIcon } from "../ui/folder-icon";
import { useFolderPages } from "./move-folders";
import { Row } from "../ui/row";
import { AtomKindIcon, BinIcon } from "../ui/icons";
import { finePointer } from "../ui/atoms-layout";
import { atomsWide } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { DeleteSheet, MoveSheet, NewFolderSheet, RenameSheet } from "./changes";
import { api } from "../api";

/**
 * MK3, FL12: New file sheet inside Atoms — creates the file and immediately opens it in Edit mode.
 */
export function NewFileSheet({
  folder,
  parentPath,
  onClose,
}: {
  folder: AtomSeen;
  parentPath: readonly AtomSeen[];
  onClose: () => void;
}) {
  return (
    <BaseNewFileSheet
      folder={folder}
      onClose={onClose}
      onCreated={made => {
        selectAtom(made, { parentPath });
        atomsOpen.value = true;
        requestFocusEditFrame(made.id);
        void openContentMode(made, "edit");
      }}
    />
  );
}

/** Multi-select folder picker that moves each selected atom sequentially into the chosen destination. */
/** Submits a batch move sheet, calling `onClose` only if the press still belongs to this session. */
export async function submitBatchMove(
  targets: readonly AtomActionTarget[],
  dest: AtomSeen,
  onClose: () => void,
  setBusy: (b: boolean) => void,
  runner: typeof executeBatchMove = executeBatchMove,
): Promise<void> {
  const press = captureActionPress();
  setBusy(true);
  await runner(targets, dest, press);
  if (!press.still()) {
    setBusy(false);
    return;
  }
  setBusy(false);
  onClose();
}

function BatchMoveSheet({ targets, onClose }: { targets: readonly AtomActionTarget[]; onClose: () => void }) {
  const initialTrail = targets[0]?.path.slice(0, -1) ?? way.value;
  const [trail, setTrail] = useState<AtomSeen[]>(() => [...initialTrail]);
  const [busy, setBusy] = useState(false);

  const at = trail.at(-1) ?? null;
  const paged = useFolderPages(at?.id ?? null);
  const held = useHeld(at?.id, ["atom.create"]);
  const movingIds = new Set(targets.map(t => t.atom.id));
  const commonParent = targets[0]?.path.at(-2)?.id ?? null;
  const here = at !== null && commonParent !== null && at.id === commonParent;
  const inside = at !== null && (movingIds.has(at.id) || trail.some(each => movingIds.has(each.id)));
  const why =
    at === null
      ? null
      : here
        ? ""
        : inside
          ? "A folder can't go inside itself."
          : held["atom.create"] === undefined
            ? ""
            : held["atom.create"] === false
              ? `You can't add to “${asShown(nameOf(at))}”.`
              : null;

  const top =
    at === null
      ? [levels.value?.mine, ...(levels.value?.others ?? [])].filter((a): a is AtomSeen => a !== undefined && a !== null)
      : null;
  const folders = top ?? paged.folders;
  const moreFolders = at !== null && paged.hasMore;
  const folderError = at !== null ? paged.error : null;
  const heading = at === null ? "Atoms" : nameOf(at);
  const above = mineOnly.value && trail.length <= 1 ? null : trail.length > 1 ? nameOf(trail.at(-2)!) : at !== null ? "Atoms" : null;

  const moveAll = async () => {
    if (at === null) return;
    await submitBatchMove(targets, at, onClose, setBusy);
  };

  return (
    <Sheet
      title={`Move ${targets.length} items`}
      tall
      focus="cancel"
      head={
        <div class="move-place">
          {above !== null ? (
            <button
              type="button"
              class="move-up"
              aria-label={`Back to “${above === "Atoms" ? above : asShown(above)}”`}
              onClick={() => setTrail(trail.slice(0, -1))}
            >
              <Chevron left />
              <span>{above === "Atoms" ? above : asShown(above)}</span>
            </button>
          ) : null}
          <h3 class="move-heading" tabIndex={-1}>{at === null ? heading : asShown(heading)}</h3>
        </div>
      }
      note={
        at !== null ? (
          why === null ? (
            <p class="sheet-line">{`Who can see them may change to who can see “${asShown(nameOf(at))}”, unless shared on their own.`}</p>
          ) : why !== "" ? (
            <p class="sheet-line">{why}</p>
          ) : null
        ) : null
      }
      cancel="Cancel"
      primary={
        at === null
          ? undefined
          : {
              label: "Move here",
              name: `Move ${targets.length} items to “${asShown(nameOf(at))}”`,
              onClick: () => void moveAll(),
              busy,
              disabled: why !== null,
            }
      }
      onClose={onClose}
    >
      {folders === null ? (
        <Waiting />
      ) : (
        <>
          {folders.length === 0 ? (
            folderError !== null ? null : (
              <p class="move-none">
                {moreFolders ? `No folders found yet in “${asShown(heading)}”.` : `No folders in “${asShown(heading)}”.`}
              </p>
            )
          ) : (
            <List label={`Folders in ${at === null ? heading : asShown(heading)}`} inset>
              {folders.map(folder =>
                movingIds.has(folder.id) ? (
                  <Row key={folder.id} title={asShown(nameOf(folder))} detail="Selected to move" icon={<FolderIcon />} disabled onClick={() => {}} />
                ) : (
                  <Row key={folder.id} title={asShown(nameOf(folder))} icon={<FolderIcon />} chevron onClick={() => setTrail([...trail, folder])} />
                ),
              )}
            </List>
          )}
          {folderError !== null ? (
            <div class="atoms-more">
              <Banner
                tone="failure"
                action={paged.retryable ? { label: "Try again", busy: paged.loadingMore, onClick: paged.retry } : undefined}
              >
                <span key={paged.tries}>{folderError}</span>
              </Banner>
            </div>
          ) : moreFolders ? (
            <div class="atoms-more">
              <Button kind="plain" busy={paged.loadingMore} onClick={paged.loadMore}>
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

/**
 * Popover menu for `+ New` (desktop & tablet) or bottom sheet (phone): offers `New file` and `New folder`.
 */
export function NewItemMenu({
  anchorEl,
  onNewFile,
  onNewFolder,
  onClose,
}: {
  anchorEl: HTMLElement | null;
  onNewFile: () => void;
  onNewFolder: () => void;
  onClose: () => void;
}) {
  const wide = atomsWide.value;
  if (wide && anchorEl === null) return null;
  return (
    <ActionMenu
      label="New"
      anchor={wide ? { el: anchorEl! } : "phone"}
      phoneHeader={{ title: "New" }}
      onClose={(restore, reason) => {
        onClose();
        if (restore && wide && anchorEl?.isConnected) anchorEl.focus({ preventScroll: true });
        else if (reason === "anchor-gone") focusRow(null);
      }}
      groups={[
        {
          id: "new",
          items: [
            {
              id: "new-file",
              label: "New file",
              onSelect: () => {
                sheetOpener.current = anchorEl ?? document.querySelector<HTMLElement>('.top-bar button[aria-label="New"]');
                onNewFile();
              },
            },
            {
              id: "new-folder",
              label: "New folder",
              onSelect: () => {
                sheetOpener.current = anchorEl ?? document.querySelector<HTMLElement>('.top-bar button[aria-label="New"]');
                onNewFolder();
              },
            },
          ],
        },
      ]}
    />
  );
}

function toMenuGroups(
  targets: readonly AtomActionTarget[],
  groups: readonly ResolvedActionGroup[],
  onAbout?: (target: AtomActionTarget) => void,
  opener?: HTMLElement | null,
  inFolderPane?: boolean,
): ActionMenuGroup[] {
  return groups.map(group => ({
    id: group.id,
    items: group.items.map(item => ({
      id: item.id,
      label: item.label,
      hint: item.shortcut,
      danger: item.danger,
      dataAction: item.id,
      onSelect: () => {
        void runAtomAction(item.id, targets, {
          onAbout,
          fromInspector: opener?.dataset.liveId === "inspector:actions",
          inFolderPane,
          opener: opener ?? null,
        });
      },
      ...(item.openWith !== undefined && item.openWith.length >= 2
        ? {
            sub: {
              label: "Open with",
              items: item.openWith.map(entry => ({
                key: entry.app.id,
                label: appLabelOf(entry.app),
                hint: entry.usual ? "usual" : undefined,
                dataAction: "open-with",
                onSelect: () => {
                  void executeOpenWith(targets[0]!, entry.app);
                },
              })),
            },
          }
        : {}),
    })),
  }));
}

/**
 * MK8: Desktop/Tablet floating popover menu rendered from the single resolved action list.
 */
function DesktopAtomMenu({
  targets,
  anchor,
  groups,
  onAbout,
}: {
  targets: readonly AtomActionTarget[];
  anchor: { x: number; y: number } | { el: HTMLElement };
  groups: readonly ResolvedActionGroup[];
  onAbout?: (target: AtomActionTarget) => void;
}) {
  return (
    <ActionMenu
      label={targets.length === 1 ? `Actions for ${plainShown(nameOf(targets[0]!.atom))}` : `Actions for ${targets.length} items`}
      anchor={anchor}
      groups={toMenuGroups(targets, groups, onAbout, atomMenu.value?.returnFocus ?? null, atomMenu.value?.inFolderPane)}
      onClose={(restore, reason) => closeAtomMenu(restore, reason === "anchor-gone")}
      ignoreBackdropClick={shouldIgnoreMenuBackdropClick}
    />
  );
}

/**
 * MK8: Phone bottom action sheet rendered from the exact same resolved action list.
 */
function PhoneAtomMenu({
  targets,
  groups,
  onAbout,
}: {
  targets: readonly AtomActionTarget[];
  groups: readonly ResolvedActionGroup[];
  onAbout?: (target: AtomActionTarget) => void;
}) {
  const first = targets[0]!;
  const single = targets.length === 1;
  const title = single ? plainShown(nameOf(first.atom)) : `${targets.length} items selected`;
  const when = single && first.atom.updated_at ? saidWhen(first.atom.updated_at) : "";
  const rawBy = single ? changedByOf(first.atom.updated_by, first.atom.updated_via) : null;
  const by = rawBy !== null && !rawBy.isYou ? plainShown(rawBy.short) : "";
  const sub =
    when && by ? (
      rawBy?.isAgent ? (
        <>
          {when}
          {", "}
          <span class="by-agent" title={rawBy.byTitle}>
            <AgentIcon small />
            {rawBy.hiddenAgent ? <span class="visually-hidden">agent </span> : null}
            <span class="by-agent-name">
              <bdi dir="auto">{by}</bdi>
            </span>
          </span>
        </>
      ) : (
        `${when}, ${by}`
      )
    ) : (
      when
    );

  return (
    <ActionMenu
      label={title}
      anchor="phone"
      phoneHeader={{
        icon: single ? <AtomKindIcon kind={iconKindOf(first.atom, first.path.at(-2))} /> : null,
        title,
        subtitle: sub || undefined,
      }}
      groups={toMenuGroups(targets, groups, onAbout, atomMenu.value?.returnFocus ?? null, atomMenu.value?.inFolderPane)}
      onClose={(restore, reason) => closeAtomMenu(restore, reason === "anchor-gone")}
      ignoreBackdropClick={shouldIgnoreMenuBackdropClick}
    />
  );
}

function focusPhoneRowDots(id: string): void {
  const wish = takeFocusWish();
  let tries = 0;
  const look = () => {
    const verdict = wish.check();
    if (verdict === "stop") return;
    if (verdict === "wait") {
      if (++tries < 20) setTimeout(look, 25);
      else wish.done();
      return;
    }
    const row = document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(id)}"]`);
    const dots = row?.closest(".phone-row-wrap")?.querySelector<HTMLElement>(".phone-row-dots");
    if (dots) {
      wish.done();
      dots.focus({ preventScroll: false });
      return;
    }
    if (row) {
      wish.done();
      row.focus({ preventScroll: false });
      return;
    }
    if (++tries < 20) setTimeout(look, 25);
    else {
      wish.done();
      document.querySelector<HTMLElement>(".main .top-bar-title, .main .home-title")?.focus({ preventScroll: true });
    }
  };
  setTimeout(look);
}

/**
 * Single host mounted once inside `<Atoms />` that renders the active menu (desktop popover or phone sheet)
 * and the active modal dialog (New folder / New file / Rename / Move / Batch Move / Permanent Delete).
 */
/** Closes `actionDialog` only when it still holds `own` (never clearing a newer dialog). */
export function closeOwnActionDialog(own: ActionDialogState): () => void {
  return () => {
    if (actionDialog.value === own) actionDialog.value = null;
  };
}

export function AtomMenuHost({ onAbout }: { onAbout?: (target: AtomActionTarget) => void }) {
  const menu = atomMenu.value;
  const dlg = actionDialog.value;
  const wide = atomsWide.value;
  const showShortcuts = wide && finePointer.value;
  const [groups, setGroups] = useState<ResolvedActionGroup[] | null>(null);

  const menuKey = menu === null ? "" : menu.targets.map(t => t.atom.id).join(",");
  const fv = foldersVersion.value;
  const lv = levels.value;
  const blockedByOverlay = asking.value !== null || finding.value || stopAllOpen.value;

  useEffect(() => {
    if (menu !== null && blockedByOverlay) {
      closeAtomMenu(false);
    }
  }, [menu !== null, blockedByOverlay]);

  useEffect(() => {
    if (menu === null) {
      setGroups(null);
      return;
    }
    if (blockedByOverlay || document.querySelector("dialog[open]") !== null) {
      closeAtomMenu(false);
      return;
    }
    let gone = false;
    void resolveActionsForTargets(menu.targets, { showShortcuts, hideInfo: menu.hideInfo }).then(resolved => {
      if (!gone) {
        if (
          resolved.length === 0 ||
          document.querySelector("dialog[open]") !== null ||
          asking.value !== null ||
          finding.value ||
          stopAllOpen.value
        ) {
          closeAtomMenu(resolved.length === 0);
        } else {
          setGroups(resolved);
        }
      }
    });
    return () => {
      gone = true;
    };
  }, [menuKey, menu !== null, menu?.hideInfo, showShortcuts]);

  // Close menus when a parent folder disappears (403/404) or a target is missing from a fully loaded list.
  useEffect(() => {
    if (menu === null) return;
    for (const target of menu.targets) {
      const parentId = target.path.at(-2)?.id ?? null;
      if (parentId !== null) {
        const entry = getFolderEntry(parentId);
        if (entry === undefined || entry.loading || entry.loadingSort) continue;
        if (entry.failed !== null) {
          if (entry.failedStatus === 403 || entry.failedStatus === 404) {
            closeAtomMenu(false, true);
            return;
          }
          continue;
        }
        if (entry.next !== null) continue;
        if (!entry.atoms.some(a => a.id === target.atom.id)) {
          closeAtomMenu(false, true);
          return;
        }
      } else if (lv !== null && !lv.moreRoots) {
        const roots = [lv.mine, ...lv.others, ...lv.system].filter((a): a is AtomSeen => a !== null);
        if (!roots.some(a => a.id === target.atom.id)) {
          closeAtomMenu(false, true);
          return;
        }
      }
    }
  }, [menu, fv, lv]);

  const closeOwn = closeOwnActionDialog;

  return (
    <>
      {menu !== null && groups !== null && groups.length > 0 ? (
        !wide || menu.anchor === "phone" ? (
          <PhoneAtomMenu targets={menu.targets} groups={groups} onAbout={onAbout} />
        ) : (
          <DesktopAtomMenu targets={menu.targets} anchor={menu.anchor} groups={groups} onAbout={onAbout} />
        )
      ) : null}

      {dlg?.kind === "rename" ? (
        <RenameSheet
          atom={dlg.target.atom}
          path={dlg.target.path}
          onClose={closeOwn(dlg)}
          afterRename={dlg.fromCommand ? () => {} : dlg.fromInspector ? undefined : id => (atomsWide.value ? focusRow(id) : focusPhoneRowDots(id))}
        />
      ) : null}
      {dlg?.kind === "move" ? (
        <MoveSheet atom={dlg.target.atom} path={dlg.target.path} onClose={closeOwn(dlg)} />
      ) : null}
      {dlg?.kind === "batch-move" ? (
        <BatchMoveSheet targets={dlg.targets} onClose={closeOwn(dlg)} />
      ) : null}
      {dlg?.kind === "delete" ? (
        <DeleteSheet
          atom={dlg.target.atom}
          path={dlg.target.path}
          reason={dlg.reason}
          inFolderPane={dlg.inFolderPane}
          onClose={closeOwn(dlg)}
        />
      ) : null}
      {dlg?.kind === "new-folder" ? (
        <NewFolderSheet
          folder={dlg.folder}
          onClose={closeOwn(dlg)}
          done={made => {
            selectAtom(made, { parentPath: dlg.parentPath });
            marked.value = made.id;
            if (!dlg.fromCommand) focusRow(made.id);
          }}
        />
      ) : null}
      {dlg?.kind === "new-file" ? (
        <NewFileSheet
          folder={dlg.folder}
          parentPath={dlg.parentPath}
          onClose={closeOwn(dlg)}
        />
      ) : null}
    </>
  );
}

export interface AtomsOptionsSheetProps {
  anchorEl?: HTMLElement | null;
  onClose: () => void;
  onAbout?: () => void;
  showAbout?: boolean;
  onSelect?: () => void;
  onFocus?: () => void;
  onLeaveFocus?: () => void;
  onBin?: () => void;
}

/** Desktop & Tablet anchored ActionMenu, Phone bottom action sheet: ordering (Name / Changed / Kind), Bin, and options. */
export function AtomsOptionsSheet({
  anchorEl = null,
  onClose,
  onAbout,
  showAbout,
  onSelect,
  onFocus,
  onLeaveFocus,
  onBin,
}: AtomsOptionsSheetProps) {
  const wide = atomsWide.value;
  if (wide && anchorEl === null) return null;
  const order = atomsOrder.value;
  const shown = showSystemAtoms.value;
  const orderLabel = (by: AtomsOrder["by"], base: string) => {
    if (order.by !== by) return base;
    return `${base} (${order.dir === "asc" ? "A–Z" : "Z–A"})`;
  };
  const changedLabel =
    order.by === "changed" ? `Last changed (${order.dir === "desc" ? "newest first" : "oldest first"})` : "Last changed";
  const optionItems: ActionMenuGroup["items"] = [
    ...(onFocus
      ? [{ id: "focus", label: "Focus", onSelect: onFocus }]
      : onLeaveFocus
        ? [{ id: "leave-focus", label: "Leave Focus", onSelect: onLeaveFocus }]
        : []),
    ...(onSelect ? [{ id: "select", label: "Select", onSelect }] : []),
    ...(showAbout && onAbout ? [{ id: "info", label: "Info", onSelect: onAbout }] : []),
    {
      id: "system",
      label: shown ? "Hide system atoms" : "Show system atoms",
      onSelect: () => {
        void setShowSystemAtoms(!shown);
      },
    },
  ];
  const groups: ActionMenuGroup[] = [
    {
      id: "order",
      heading: "Order by",
      items: [
        { id: "order-name", label: orderLabel("name", "Name"), radio: true, checked: order.by === "name", onSelect: () => changeOrder("name") },
        { id: "order-changed", label: changedLabel, radio: true, checked: order.by === "changed", onSelect: () => changeOrder("changed") },
        { id: "order-kind", label: orderLabel("kind", "Kind"), radio: true, checked: order.by === "kind", onSelect: () => changeOrder("kind") },
      ],
    },
    ...(onBin ? [{ id: "bin", items: [{ id: "open-bin", label: "Bin", icon: wide ? <BinIcon /> : undefined, onSelect: onBin }] }] : []),
    { id: "options", items: optionItems },
  ];
  return (
    <ActionMenu
      label="More"
      anchor={wide ? { el: anchorEl! } : "phone"}
      phoneHeader={{ title: "More" }}
      groups={groups}
      onClose={(restore, reason) => {
        onClose();
        if (restore) {
          const focusBack = () => {
            const target = anchorEl?.isConnected
              ? anchorEl
              : !wide
                ? document.querySelector<HTMLElement>('.top-bar button[aria-label="More"]')
                : null;
            target?.focus({ preventScroll: true });
          };
          if (wide) focusBack();
          else setTimeout(focusBack);
        } else if (reason === "anchor-gone") {
          focusRow(null);
        }
      }}
    />
  );
}

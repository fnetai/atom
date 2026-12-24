// MK3, MK7, MK8, MK11: unified Atoms action menu (desktop/tablet floating popover & phone bottom sheet),
// + New menu (New file / New folder), NewFileSheet, BatchMoveSheet, and Bin Undo toast.

import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { inferredFileKindWords } from "../../shared/file-type";
import {
  actionDialog,
  appLabelOf,
  atomMenu,
  closeAtomMenu,
  executeBatchMove,
  executeOpenWith,
  executeUndoBin,
  pauseBinToast,
  phoneSelectMode,
  resolveActionsForTargets,
  runAtomAction,
  selectedIds,
  shouldIgnoreMenuBackdropClick,
  type AtomActionTarget,
  type ResolvedActionGroup,
} from "../atoms-actions";
import { openContentMode, selectAtom } from "../atoms-store";
import { announce, asShown, binToast, focusRow, makeFile, marked, nameWrong, plainShown, tell, useHeld } from "../changing";
import { levels, mineOnly } from "../first-level";
import { requestFocusEditFrame } from "../frame-host";
import { iconKindOf, isFolder, readable } from "../kinds";
import { nameOf, rowByOf } from "../names";
import { atomsOpen, way, type AtomSeen } from "../state";
import { Chevron, List, Row, Waiting } from "../ui/components";
import { Field } from "../ui/field";
import { AtomKindIcon, CloseIcon } from "../ui/icons";
import { atomsWide, finePointer } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { DeleteSheet, MoveSheet, NewFolderSheet, RenameSheet } from "./changes";
import { api } from "../api";

/**
 * MK3, FL12: New file sheet — filled with "Untitled.md" with "Untitled" selected, live kind sentence
 * driven by `inferredFileKindWords` (same function MCP file tools use), and opens in Edit on create.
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
  const [name, setName] = useState("Untitled.md");
  const [wrong, setWrong] = useState<string | undefined>();
  const [retry, setRetry] = useState(false);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const input = document.querySelector<HTMLInputElement>("dialog[open] input");
    if (input !== null) {
      input.focus();
      const dot = input.value.lastIndexOf(".");
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    }
  }, []);

  const kindLabel = inferredFileKindWords(name);

  const create = async () => {
    const problem = nameWrong(name);
    if (problem !== null) {
      setWrong(problem);
      setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
      return;
    }
    setBusy(true);
    const made = await makeFile(folder, name);
    setBusy(false);
    setRetry("failed" in made && made.failed.retry === true);
    if ("failed" in made) {
      setWrong(made.failed.text);
      setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
      return;
    }
    tell({ kind: "made", atom: made.atom, parent: folder.id });
    announce(`“${asShown(nameOf(made.atom))}” was created.`);
    onClose();
    selectAtom(made.atom, { parentPath });
    atomsOpen.value = true;
    requestFocusEditFrame(made.atom.id);
    void openContentMode(made.atom, "edit");
  };

  return (
    <Sheet
      title="New file"
      shown
      under={`In “${asShown(nameOf(folder))}”`}
      cancel="Cancel"
      focus="field"
      primary={{ label: retry ? "Try again" : "Create", onClick: () => void create(), busy }}
      onClose={onClose}
    >
      <Field
        label="Name"
        value={name}
        error={wrong}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellcheck={false}
        enterKeyHint="done"
        onInput={ev => {
          setName((ev.target as HTMLInputElement).value);
          setWrong(undefined);
        }}
      />
      <p class="new-file-kind" role="status" aria-live="polite">
        {`${kindLabel} file`}
      </p>
    </Sheet>
  );
}

/** Multi-select folder picker that moves each selected atom sequentially into the chosen destination. */
function BatchMoveSheet({ targets, onClose }: { targets: readonly AtomActionTarget[]; onClose: () => void }) {
  const initialTrail = targets[0]?.path.slice(0, -1) ?? way.value;
  const [trail, setTrail] = useState<AtomSeen[]>(() => [...initialTrail]);
  const [page, setPage] = useState<{ of: string | null; atoms: AtomSeen[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const at = trail.at(-1) ?? null;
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

  useEffect(() => {
    setPage(null);
    if (at === null) return;
    let gone = false;
    void api<{ atoms: AtomSeen[] }>(`/api/v1/atoms/${encodeURIComponent(at.id)}/children?fields=light`).then(ans => {
      if (!gone) setPage({ of: at.id, atoms: ans.ok && ans.data !== null ? ans.data.atoms : [] });
    });
    return () => {
      gone = true;
    };
  }, [at?.id]);

  const top =
    at === null
      ? [levels.value?.mine, ...(levels.value?.others ?? [])].filter((a): a is AtomSeen => a !== undefined && a !== null)
      : null;
  const folders = top ?? (page !== null && page.of === at?.id ? page.atoms.filter(a => isFolder(a) && readable(a)) : null);
  const heading = at === null ? "Atoms" : nameOf(at);
  const above = mineOnly.value && trail.length <= 1 ? null : trail.length > 1 ? nameOf(trail.at(-2)!) : at !== null ? "Atoms" : null;

  const moveAll = async () => {
    if (at === null) return;
    setBusy(true);
    await executeBatchMove(targets, at);
    setBusy(false);
    onClose();
  };

  return (
    <Sheet
      title={`Move ${targets.length} items`}
      shown
      tall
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
          <h3 class="move-heading">{at === null ? heading : asShown(heading)}</h3>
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
      ) : folders.length === 0 ? (
        <p class="move-none">{`No folders in “${asShown(heading)}”.`}</p>
      ) : (
        <List label={`Folders in ${at === null ? heading : asShown(heading)}`} inset>
          {folders.map(folder =>
            movingIds.has(folder.id) ? (
              <Row key={folder.id} title={asShown(nameOf(folder))} detail="Selected to move" kind="folder" disabled onClick={() => {}} />
            ) : (
              <Row key={folder.id} title={asShown(nameOf(folder))} kind="folder" chevron onClick={() => setTrail([...trail, folder])} />
            ),
          )}
        </List>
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
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!wide) {
      const dlg = dialogRef.current;
      if (dlg !== null && !dlg.open) dlg.showModal();
      return;
    }
    const menu = menuRef.current;
    if (menu === null || anchorEl === null) return;
    const rect = anchorEl.getBoundingClientRect();
    const mw = menu.offsetWidth || 200;
    const mh = menu.offsetHeight || 88;
    const left = Math.max(12, Math.min(rect.right - mw, window.innerWidth - mw - 12));
    const top = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - mh - 12));
    setPos({ left, top });
    menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [wide, anchorEl]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
        anchorEl?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, anchorEl]);

  if (!wide) {
    return (
      <dialog
        ref={dialogRef}
        class="atom-phone-sheet"
        aria-label="New"
        onCancel={ev => {
          ev.preventDefault();
          onClose();
        }}
        onClick={ev => {
          if (ev.target === dialogRef.current) onClose();
        }}
      >
        <div class="atom-phone-sheet-head">
          <div class="atom-phone-sheet-meta">
            <h2 class="atom-phone-sheet-title">New</h2>
          </div>
          <button type="button" class="atom-phone-sheet-close" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div class="atom-phone-sheet-group">
          <button
            type="button"
            class="atom-phone-sheet-row"
            onClick={() => {
              onClose();
              onNewFile();
            }}
          >
            New file
          </button>
          <button
            type="button"
            class="atom-phone-sheet-row"
            onClick={() => {
              onClose();
              onNewFolder();
            }}
          >
            New folder
          </button>
        </div>
      </dialog>
    );
  }

  return (
    <>
      <div class="atom-menu-backdrop" onClick={onClose} onContextMenu={ev => { ev.preventDefault(); onClose(); }} />
      <div
        ref={menuRef}
        class="atom-menu"
        role="menu"
        aria-label="New"
        style={pos !== null ? { left: `${pos.left}px`, top: `${pos.top}px` } : { visibility: "hidden" }}
        onKeyDown={ev => {
          const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
          const cur = items.indexOf(document.activeElement as HTMLButtonElement);
          if (ev.key === "ArrowDown") {
            ev.preventDefault();
            items[(cur + 1) % items.length]?.focus();
          } else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            items[(cur - 1 + items.length) % items.length]?.focus();
          }
        }}
      >
        <button
          type="button"
          class="atom-menu-item"
          role="menuitem"
          onClick={() => {
            onClose();
            onNewFile();
          }}
        >
          <span class="atom-menu-label">New file</span>
        </button>
        <button
          type="button"
          class="atom-menu-item"
          role="menuitem"
          onClick={() => {
            onClose();
            onNewFolder();
          }}
        >
          <span class="atom-menu-label">New folder</span>
        </button>
      </div>
    </>
  );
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
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (menu === null) return;
    const mw = menu.offsetWidth || 224;
    const mh = menu.offsetHeight || 240;
    let x: number;
    let y: number;
    if ("el" in anchor) {
      const rect = anchor.el.getBoundingClientRect();
      x = rect.right - mw;
      y = rect.bottom + 4;
      if (x < 12) x = rect.left;
    } else {
      x = anchor.x;
      y = anchor.y;
    }
    const left = Math.max(12, Math.min(x, window.innerWidth - mw - 12));
    const top = Math.max(12, Math.min(y, window.innerHeight - mh - 12));
    setPos({ left, top });
    menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [anchor, groups.length]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeAtomMenu(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onMenuKeyDown = (ev: KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      items[(cur + 1) % items.length]?.focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      items[(cur - 1 + items.length) % items.length]?.focus();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      items[0]?.focus();
    } else if (ev.key === "End") {
      ev.preventDefault();
      items.at(-1)?.focus();
    } else if (ev.key === "Tab") {
      closeAtomMenu(true);
    }
  };

  return (
    <>
      <div
        class="atom-menu-backdrop"
        onClick={() => {
          if (shouldIgnoreMenuBackdropClick()) return;
          closeAtomMenu(true);
        }}
        onContextMenu={ev => {
          ev.preventDefault();
          if (shouldIgnoreMenuBackdropClick()) return;
          closeAtomMenu(true);
        }}
      />
      <div
        ref={menuRef}
        class="atom-menu"
        role="menu"
        aria-label={targets.length === 1 ? `Actions for ${plainShown(nameOf(targets[0]!.atom))}` : `Actions for ${targets.length} items`}
        style={pos !== null ? { left: `${pos.left}px`, top: `${pos.top}px` } : { visibility: "hidden" }}
        onKeyDown={onMenuKeyDown}
      >
        {groups.map((group, gIdx) => (
          <div key={group.id} role="none">
            {gIdx > 0 ? <hr class="atom-menu-sep" role="separator" /> : null}
            {group.items.map(item => (
              <div key={item.id} role="none">
                <button
                  type="button"
                  role="menuitem"
                  class={item.danger ? "atom-menu-item danger" : "atom-menu-item"}
                  data-action={item.id}
                  onClick={() => {
                    closeAtomMenu(false);
                    void runAtomAction(item.id, targets, { onAbout });
                  }}
                >
                  <span class="atom-menu-label">{item.label}</span>
                  {item.shortcut ? <span class="atom-menu-hint">{item.shortcut}</span> : null}
                </button>
                {item.openWith !== undefined && item.openWith.length >= 2 ? (
                  <>
                    <div class="atom-menu-heading" aria-hidden="true">
                      Open with
                    </div>
                    {item.openWith.map(entry => (
                      <button
                        key={entry.app.id}
                        type="button"
                        role="menuitem"
                        class="atom-menu-item sub"
                        data-action="open-with"
                        onClick={() => {
                          closeAtomMenu(false);
                          void executeOpenWith(targets[0]!, entry.app);
                        }}
                      >
                        <span class="atom-menu-label">{appLabelOf(entry.app)}</span>
                        {entry.usual ? <span class="atom-menu-hint">usual</span> : null}
                      </button>
                    ))}
                  </>
                ) : null}
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [openWithExpanded, setOpenWithExpanded] = useState(false);

  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (dlg !== null && !dlg.open) dlg.showModal();
  }, []);

  const first = targets[0]!;
  const single = targets.length === 1;
  const title = single ? plainShown(nameOf(first.atom)) : `${targets.length} items selected`;
  const when = single && first.atom.updated_at ? saidWhen(first.atom.updated_at) : "";
  const by = single ? plainShown(rowByOf(first.atom.updated_by, first.atom.updated_via)) : "";
  const sub = when && by ? `${when}, ${by}` : when;

  return (
    <dialog
      ref={dialogRef}
      class="atom-phone-sheet"
      aria-label={title}
      onCancel={ev => {
        ev.preventDefault();
        closeAtomMenu(true);
      }}
      onClick={ev => {
        if (ev.target === dialogRef.current && !shouldIgnoreMenuBackdropClick()) closeAtomMenu(true);
      }}
    >
      <div class="atom-phone-sheet-head">
        {single ? <AtomKindIcon kind={iconKindOf(first.atom, first.path.at(-2))} /> : null}
        <div class="atom-phone-sheet-meta">
          <h2 class="atom-phone-sheet-title">
            <bdi dir="auto">{title}</bdi>
          </h2>
          {sub ? <p class="atom-phone-sheet-sub">{sub}</p> : null}
        </div>
        <button type="button" class="atom-phone-sheet-close" aria-label="Close" onClick={() => closeAtomMenu(true)}>
          <CloseIcon />
        </button>
      </div>
      {groups.map(group => (
        <div key={group.id} class="atom-phone-sheet-group">
          {group.items.map(item => (
            <Fragment key={item.id}>
              <button
                type="button"
                class={item.danger ? "atom-phone-sheet-row danger" : "atom-phone-sheet-row"}
                data-action={item.id}
                onClick={() => {
                  closeAtomMenu(false);
                  void runAtomAction(item.id, targets, { onAbout });
                }}
              >
                <span>{item.label}</span>
              </button>
              {item.openWith !== undefined && item.openWith.length >= 2 ? (
                <>
                  <button
                    type="button"
                    class="atom-phone-sheet-row"
                    aria-expanded={openWithExpanded ? "true" : "false"}
                    onClick={() => setOpenWithExpanded(v => !v)}
                  >
                    <span>Open with</span>
                    <Chevron />
                  </button>
                  {openWithExpanded
                    ? item.openWith.map(entry => (
                        <button
                          key={entry.app.id}
                          type="button"
                          class="atom-phone-sheet-row sub"
                          data-action="open-with"
                          onClick={() => {
                            closeAtomMenu(false);
                            void executeOpenWith(first, entry.app);
                          }}
                        >
                          <span>{appLabelOf(entry.app)}</span>
                          {entry.usual ? <span class="atom-menu-hint">usual</span> : null}
                        </button>
                      ))
                    : null}
                </>
              ) : null}
            </Fragment>
          ))}
        </div>
      ))}
    </dialog>
  );
}

/**
 * MK7, MK11: Dark floating Undo toast shown immediately after Move to Bin succeeds.
 * Stacks cleanly above the floating multi-select bar whenever both are shown simultaneously.
 */
export function BinUndoToast() {
  const toast = binToast.value;
  if (toast === null) return null;
  const wide = atomsWide.value;
  const selectionBarVisible = (!wide && phoneSelectMode.value) || selectedIds.value.size >= 2;
  const cls = `bin-toast${wide ? "" : " phone"}${selectionBarVisible ? " stacked" : ""}`;
  return (
    <div
      class={cls}
      role="status"
      aria-live="polite"
      onMouseEnter={() => pauseBinToast(true)}
      onMouseLeave={() => pauseBinToast(false)}
      onFocusIn={() => pauseBinToast(true)}
      onFocusOut={() => pauseBinToast(false)}
    >
      <span class="bin-toast-text">
        <bdi dir="auto">{toast.text}</bdi>
      </span>
      <button type="button" class="bin-toast-undo" onClick={() => void executeUndoBin()}>
        Undo
      </button>
    </div>
  );
}

/**
 * Single host mounted once inside `<Atoms />` that renders the active menu (desktop popover or phone sheet),
 * the active modal dialog (New folder / New file / Rename / Move / Batch Move / Permanent Delete), and the Undo toast.
 */
export function AtomMenuHost({ onAbout }: { onAbout?: (target: AtomActionTarget) => void }) {
  const menu = atomMenu.value;
  const dlg = actionDialog.value;
  const wide = atomsWide.value;
  const showShortcuts = wide && finePointer.value;
  const [groups, setGroups] = useState<ResolvedActionGroup[] | null>(null);

  const menuKey = menu === null ? "" : menu.targets.map(t => t.atom.id).join(",");
  useEffect(() => {
    if (menu === null) {
      setGroups(null);
      return;
    }
    let gone = false;
    void resolveActionsForTargets(menu.targets, { showShortcuts }).then(resolved => {
      if (!gone) {
        if (resolved.length === 0) closeAtomMenu(true);
        else setGroups(resolved);
      }
    });
    return () => {
      gone = true;
    };
  }, [menuKey, menu !== null, showShortcuts]);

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
        <RenameSheet atom={dlg.target.atom} path={dlg.target.path} onClose={() => (actionDialog.value = null)} />
      ) : null}
      {dlg?.kind === "move" ? (
        <MoveSheet atom={dlg.target.atom} path={dlg.target.path} onClose={() => (actionDialog.value = null)} />
      ) : null}
      {dlg?.kind === "batch-move" ? (
        <BatchMoveSheet targets={dlg.targets} onClose={() => (actionDialog.value = null)} />
      ) : null}
      {dlg?.kind === "delete" ? (
        <DeleteSheet
          atom={dlg.target.atom}
          path={dlg.target.path}
          reason={dlg.reason}
          onClose={() => (actionDialog.value = null)}
        />
      ) : null}
      {dlg?.kind === "new-folder" ? (
        <NewFolderSheet
          folder={dlg.folder}
          onClose={() => (actionDialog.value = null)}
          done={made => {
            selectAtom(made, { parentPath: dlg.parentPath });
            marked.value = made.id;
            focusRow(made.id);
          }}
        />
      ) : null}
      {dlg?.kind === "new-file" ? (
        <NewFileSheet
          folder={dlg.folder}
          parentPath={dlg.parentPath}
          onClose={() => (actionDialog.value = null)}
        />
      ) : null}

      <BinUndoToast />
    </>
  );
}

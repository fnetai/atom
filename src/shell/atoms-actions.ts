// MK1, MK2, MK7, MK8, MK11: single shared actions module for Atoms.
// One list of actions, one permission resolver, one multi-select store, one menu/dialog controller,
// and one Bin/Undo executor — used by all three doors (right click, touch long press, "…"),
// keyboard shortcuts (F2, ⌘⌫ on Mac / Delete elsewhere with 500 ms focus-return guard), and the Information panel.

import { signal } from "@preact/signals";
import { addressOf, currentVisit, go } from "./address";
import { announce, asShown, binToast, onSignOutClean, plainShown } from "./announce";
import { columnsInfoOpen, ensureFolderLoaded, getFolderEntry, infoChoice, infoOpen, openAtom, openContentMode, registerSelectionRecoveryHook, selectAtom, sortAtoms, switchAtomsView } from "./atoms-store";
export { switchAtomsView };
import {
  actionDialog,
  atomMenu,
  can,
  captureActionPress,
  changeable,
  focusRow,
  listedOf,
  loadChangingActions,
  selectionTargets,
  takeFocusWish,
  tell,
  type ActionDialogState,
  type ActionPress,
  type AtomActionTarget,
  type AtomMenuState,
  type ChangingActionsModule,
} from "./changing";
export { actionDialog, atomMenu, type ActionDialogState, type AtomActionTarget, type AtomMenuState };
import { focusOn } from "./focus";
import { runFocusAction } from "./focus-load";
import { canFocusFolder, isFolder, isProtectedFolder, readable } from "./kinds";
import { canApplyLateFocus } from "./late-focus";
import { nextSurvivingId } from "./coalesce";
import { nameOf } from "./names";
import { openIn, resolveAppsForAtom } from "./opening-load";
import { asking, atomsBin, atomsOpen, chosenAtom, chosenId, finding, findViewTitle, me, notice, pendingFocusChosen, pendingOpenMode, place, sheetOpener, stopAllOpen, way, type App, type AtomSeen } from "./state";
import { atomsOrder, atomsView } from "./prefs";
import { atomsWide } from "./ui/layout";
import { listPanelDefault } from "./ui/atoms-layout";
import { arrowTakesFocus } from "./ui/row-focus";
import { asWords } from "./wording";

export type AtomActionId = "open" | "focus" | "leave-focus" | "rename" | "duplicate" | "move" | "copy-link" | "about" | "bin";

export interface ResolvedAction {
  id: AtomActionId;
  label: string;
  shortcut?: string;
  danger?: boolean;
  /** Non-empty only for single readable files opened by 2+ apps (shown under "Open with"). */
  openWith?: ReadonlyArray<{ app: App; usual: boolean }>;
}

export interface ResolvedActionGroup {
  id: "open" | "change" | "info" | "danger";
  items: ResolvedAction[];
}

// ---- Multi-select state ----

/** IDs currently selected in multi-select mode (empty when single-choice mode is active). */
export const selectedIds = signal<Set<string>>(new Set());

registerSelectionRecoveryHook((prevOrdered, nextOrdered) => {
  const sel = selectedIds.value;
  if (sel.size === 0) return null;
  const prevIds = new Set(prevOrdered.map(a => a.id));
  const nextIds = new Set(nextOrdered.map(a => a.id));
  let changed = false;
  const kept = new Set<string>();
  for (const id of sel) {
    if (prevIds.has(id) && !nextIds.has(id)) changed = true;
    else kept.add(id);
  }
  if (changed) selectedIds.value = kept;
  if (kept.size === 0) return null;
  for (const a of nextOrdered) {
    if (kept.has(a.id)) return a.id;
  }
  return null;
});
/** Anchor atom ID for Shift+Click range selection. */
export const selectionAnchorId = signal<string | null>(null);
/** Phone explicit selection mode (entered via folder "…" -> "Select"). */
export const phoneSelectMode = signal(false);

// ---- Platform shortcut helpers & focus-return guard (MK11) ----

/** True on Apple platforms where Move to Bin uses ⌘⌫ instead of Delete. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

/** Machine-appropriate shortcut hint for Move to Bin in menus. */
export function binShortcutLabel(): string {
  return isMacPlatform() ? "⌘⌫" : "Delete";
}

/** Apple-only shortcut hint for Focus / Leave Focus in menus (undefined on non-Apple platforms). */
export function focusShortcutLabel(): string | undefined {
  return isMacPlatform() ? "⌥F" : undefined;
}

const BACKSPACE_GUARD_MS = 500;
const ROW_POINTER_WINDOW_MS = 100;
let lastContainerFocusAt = 0;
let lastRowPointerDownAt = 0;

/** MK11: a person's own pointerdown on an Atoms row ends the post-focus `⌘⌫` safety guard immediately. */
export function noteAtomsRowPointerDown(ev: PointerEvent): void {
  const target = ev.target as HTMLElement | null;
  if (target?.closest('[role="treeitem"], [role="option"], [role="row"], .col-row, .atoms-list-row, .tile-card, .tree-row')) {
    lastRowPointerDownAt = Date.now();
    lastContainerFocusAt = 0;
  }
}

/** Records when keyboard focus enters an Atoms list/tree/columns/tiles container from outside (skipping row clicks, and an arrow whose last row was taken out of the page). */
export function noteAtomsContainerFocus(ev: FocusEvent): void {
  const container = ev.currentTarget as HTMLElement | null;
  const from = ev.relatedTarget as Node | null;
  if (container !== null && from !== null && container.contains(from)) return;
  if (from === null && arrowTakesFocus()) return;
  if (Date.now() - lastRowPointerDownAt < ROW_POINTER_WINDOW_MS) return;
  lastContainerFocusAt = Date.now();
}

/** True during the 500 ms safety window after focus returns to the tree/list. */
export function isBackspaceGuarded(): boolean {
  return Date.now() - lastContainerFocusAt < BACKSPACE_GUARD_MS;
}

/** Clears multi-selection (and exits Phone select mode). */
export function clearSelection(): void {
  if (selectedIds.value.size > 0) selectedIds.value = new Set();
  selectionAnchorId.value = null;
  phoneSelectMode.value = false;
  selectionTargets.value = null;
}

/** Whether the middle of `el` is what one sees there: not scrolled away, and not under a list's header or a toast. */
function inSight(el: HTMLElement): boolean {
  const { left, top, width, height } = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

/**
 * MK11: ends a selection by hand (Escape, Cancel, its last row pressed again). The chosen row is
 * then the one drawn as selected again, so the focus goes there too where it is in sight. Else it
 * stays on the row the person is at: ending a selection never scrolls. From a button that goes
 * away with the selection it goes to the title.
 */
export function endSelection(): void {
  clearSelection();
  const id = chosenId.value;
  if (!atomsWide.value) return;
  const at = document.activeElement?.closest<HTMLElement>(".main :is([data-live-id], [data-list-id])") ?? null;
  const chosen = id === null ? null : document.querySelector<HTMLElement>(`.main [data-live-id="${CSS.escape(id)}"]`);
  if (chosen !== null && inSight(chosen)) chosen.focus({ preventScroll: true });
  else if (at === null) findViewTitle()?.focus({ preventScroll: true });
}

/** Toggles `atom.id` in multi-select (`seedChosen=true` for Cmd/Ctrl+Click, `false` for phone select-mode ticks). */
export function toggleMultiSelect(
  atom: AtomSeen,
  currentChosenId?: string | null,
  seedChosen = true,
  excludeSeedIds?: ReadonlySet<string>,
): void {
  const next = new Set(selectedIds.value);
  const current = chosenId.value ?? currentChosenId;
  if (
    seedChosen &&
    next.size === 0 &&
    current &&
    current !== atom.id &&
    !excludeSeedIds?.has(current)
  ) {
    next.add(current);
  }
  if (next.has(atom.id)) {
    next.delete(atom.id);
  } else {
    next.add(atom.id);
    selectionAnchorId.value = atom.id;
  }
  selectedIds.value = next;
  if (next.size === 0 && atomsWide.value) endSelection();
}

/** Selects contiguous range between anchor (or chosenId) and `atom.id` inside `ordered` (Shift+Click). */
export function selectRange(ordered: readonly AtomSeen[], atom: AtomSeen): void {
  const anchor = selectionAnchorId.value ?? chosenId.value;
  if (anchor === null) {
    selectedIds.value = new Set([atom.id]);
    selectionAnchorId.value = atom.id;
    return;
  }
  const aIdx = ordered.findIndex(a => a.id === anchor);
  const bIdx = ordered.findIndex(a => a.id === atom.id);
  if (aIdx === -1 || bIdx === -1) {
    selectedIds.value = new Set([atom.id]);
    selectionAnchorId.value = atom.id;
    return;
  }
  const lo = Math.min(aIdx, bIdx);
  const hi = Math.max(aIdx, bIdx);
  const next = new Set<string>();
  for (let i = lo; i <= hi; i++) next.add(ordered[i]!.id);
  selectedIds.value = next;
}

/** Returns whether `id` is currently marked as part of multi-selection. */
export function isMultiSelected(id: string): boolean {
  return selectedIds.value.has(id);
}

// ---- Menu lifecycle ----

export function openAtomMenu(state: AtomMenuState): void {
  if (document.querySelector("dialog[open]") !== null || asking.value !== null || finding.value || stopAllOpen.value) return;
  const anchorEl = typeof state.anchor === "object" && "el" in state.anchor ? state.anchor.el : null;
  const columnEl = state.columnEl ?? state.returnFocus?.closest?.<HTMLElement>(".column") ?? anchorEl?.closest?.<HTMLElement>(".column") ?? null;
  atomMenu.value = { ...state, columnEl };
}

export function closeAtomMenu(restoreFocus = false, recoverFocus = false): void {
  const prev = atomMenu.value;
  atomMenu.value = null;
  if (restoreFocus && prev?.returnFocus && prev.returnFocus.isConnected) {
    const target = prev.returnFocus;
    const focusNow = () => {
      if (target.isConnected && document.querySelector("dialog[open]") === null) {
        target.focus({ preventScroll: true });
      }
    };
    if (document.querySelector("dialog[open]") !== null) {
      setTimeout(focusNow);
    } else {
      focusNow();
    }
    return;
  }
  if (recoverFocus) {
    let target: HTMLElement | null = null;
    if (prev?.columnEl && prev.columnEl.isConnected) {
      target = prev.columnEl.querySelector<HTMLElement>('.col-row[tabindex="0"], .col-row');
    }
    if (target === null && document.querySelector(".atoms-columns") !== null) {
      const cols = [...document.querySelectorAll<HTMLElement>(".atoms-columns .column")];
      for (let i = cols.length - 1; i >= 0; i--) {
        target = cols[i]!.querySelector<HTMLElement>('.col-row[tabindex="0"], .col-row');
        if (target !== null) break;
      }
    }
    if (target === null) {
      target = document.querySelector<HTMLElement>('.atoms-list-row[tabindex="0"], .tree-row[tabindex="0"], .atom-tile[tabindex="0"]');
    }
    if (target !== null) target.focus({ preventScroll: true });
    else focusRow(null);
  }
}

/** True when the floating action menu is currently open for `id`. */
export function isMenuOpenFor(id: string): boolean {
  const m = atomMenu.value;
  return m !== null && m.targets.some(t => t.atom.id === id);
}

// ---- Undo toast timer (cleaned up on sign-out, DI14) ----

const BIN_TOAST_MS = 10_000;
let binToastSeq = 0;
let binToastTimer: ReturnType<typeof setTimeout> | null = null;
let binToastPaused = false;

export function clearBinToastTimer(): void {
  if (binToastTimer !== null) {
    clearTimeout(binToastTimer);
    binToastTimer = null;
  }
}

function scheduleBinToastDismiss(): void {
  clearBinToastTimer();
  if (binToastPaused || binToast.value === null) return;
  binToastTimer = setTimeout(() => {
    binToastTimer = null;
    binToast.value = null;
  }, BIN_TOAST_MS);
}

export function pauseBinToast(paused: boolean): void {
  binToastPaused = paused;
  if (paused) clearBinToastTimer();
  else scheduleBinToastDismiss();
}

export function dismissBinToast(): void {
  clearBinToastTimer();
  binToast.value = null;
}

function shortenToastName(name: string, max = 32): string {
  const chars = [...name];
  if (chars.length <= max) return name;
  return `${chars.slice(0, max - 13).join("")}…${chars.slice(-12).join("")}`;
}

function showBinToast(entries: ReadonlyArray<{ binId: string; name: string; parentId: string | null; inFolderPane?: boolean }>): void {
  if (entries.length === 0) return;
  const text =
    entries.length === 1
      ? `${asShown(shortenToastName(entries[0]!.name))} moved to the Bin.`
      : `${entries.length} items moved to the Bin.`;
  const spoken =
    entries.length === 1
      ? `${asShown(entries[0]!.name)} moved to the Bin.`
      : text;
  binToast.value = { text, spoken, entries, seq: ++binToastSeq };
  announce(spoken);
  scheduleBinToastDismiss();
}

// ---- Single shared action & permission resolver (MK2, MK8) ----

interface TargetCaps {
  canOpen: boolean;
  canRename: boolean;
  canDuplicate: boolean;
  canMove: boolean;
  canBin: boolean;
  openWithApps: App[];
}

async function resolveCaps(target: AtomActionTarget, wantApps: boolean): Promise<TargetCaps> {
  const { atom, path } = target;
  const parent = path.at(-2);
  const protectedDir = isProtectedFolder(atom, parent);
  const canRead = readable(atom);
  const changeOk = !protectedDir && changeable(path);
  const parentId = parent?.id ?? atom.parent_id ?? null;

  const [editOk, deleteOk, shareOk, parentCreateOk, appsResult] = await Promise.all([
    changeOk ? can(atom.id, "atom.edit") : Promise.resolve(false),
    changeOk ? can(atom.id, "atom.delete") : Promise.resolve(false),
    changeOk ? can(atom.id, "atom.share") : Promise.resolve(false),
    changeOk && parentId !== null ? can(parentId, "atom.create") : Promise.resolve(false),
    wantApps && canRead && !isFolder(atom) && !protectedDir ? resolveAppsForAtom(atom) : Promise.resolve([] as App[]),
  ]);
  const appsList = Array.isArray(appsResult) ? appsResult : [];

  return {
    canOpen: canRead && !protectedDir,
    canRename: changeOk && editOk,
    canDuplicate: changeOk && canRead && parentCreateOk && !atom.system,
    // MK2: Move and Move to Bin both require atom.delete and atom.share so a shared collaborator cannot pull items out of the owner's place.
    canMove: changeOk && deleteOk && shareOk,
    canBin: changeOk && deleteOk && shareOk,
    openWithApps: appsList,
  };
}

/**
 * MK2, MK8: computes the exact menu groups for 1 or N targets.
 * - What may not be done is NOT drawn (no disabled placeholders).
 * - Multi-select includes only actions permitted for EVERY target.
 * - Sharing is intentionally omitted from this epic.
 */
export async function resolveActionsForTargets(
  targets: readonly AtomActionTarget[],
  opts?: { showShortcuts?: boolean; hideInfo?: boolean },
): Promise<ResolvedActionGroup[]> {
  if (targets.length === 0) return [];
  const shortcuts = opts?.showShortcuts === true;
  const single = targets.length === 1;
  const capsList = await Promise.all(targets.map(t => resolveCaps(t, single)));

  const groups: ResolvedActionGroup[] = [];

  if (single) {
    const caps = capsList[0]!;
    const singleTarget = targets[0]!;
    const openItems: ResolvedAction[] = [];
    if (caps.canOpen) {
      openItems.push({
        id: "open",
        label: "Open",
        shortcut: shortcuts ? "↵" : undefined,
        openWith:
          caps.openWithApps.length >= 2
            ? caps.openWithApps.map((app, i) => ({ app, usual: i === 0 }))
            : undefined,
      });
    }
    if (!atomsBin.value && canFocusFolder(singleTarget.atom, singleTarget.path.at(-2))) {
      const leaving = focusOn.value?.id === singleTarget.atom.id;
      openItems.push({
        id: leaving ? "leave-focus" : "focus",
        label: leaving ? "Leave Focus" : "Focus",
        shortcut: shortcuts ? focusShortcutLabel() : undefined,
      });
    }
    if (openItems.length > 0) groups.push({ id: "open", items: openItems });

    const changeItems: ResolvedAction[] = [];
    if (caps.canRename) changeItems.push({ id: "rename", label: "Rename", shortcut: shortcuts ? "F2" : undefined });
    if (caps.canDuplicate) changeItems.push({ id: "duplicate", label: "Duplicate" });
    if (caps.canMove) changeItems.push({ id: "move", label: "Move to…" });
    if (changeItems.length > 0) groups.push({ id: "change", items: changeItems });

    const infoItems: ResolvedAction[] = [{ id: "copy-link", label: "Copy link" }];
    if (!opts?.hideInfo) infoItems.push({ id: "about", label: "Info" });
    groups.push({ id: "info", items: infoItems });

    if (caps.canBin) {
      groups.push({
        id: "danger",
        items: [{ id: "bin", label: "Move to Bin", shortcut: shortcuts ? binShortcutLabel() : undefined, danger: true }],
      });
    }
    return groups;
  }

  // Multi-select: only actions that fit ALL selected atoms.
  const allDuplicate = capsList.every(c => c.canDuplicate);
  const allMove = capsList.every(c => c.canMove);
  const allBin = capsList.every(c => c.canBin);

  const changeItems: ResolvedAction[] = [];
  if (allDuplicate) changeItems.push({ id: "duplicate", label: "Duplicate" });
  if (allMove) changeItems.push({ id: "move", label: "Move to…" });
  if (changeItems.length > 0) groups.push({ id: "change", items: changeItems });

  if (allBin) {
    groups.push({
      id: "danger",
      items: [{ id: "bin", label: "Move to Bin", shortcut: shortcuts ? binShortcutLabel() : undefined, danger: true }],
    });
  }
  return groups;
}

// ---- Shared action executors ----

/** Copies the canonical `/atoms/<id>` URL to the clipboard. */
export async function executeCopyLink(atom: AtomSeen): Promise<void> {
  const url = `${location.origin}${addressOf({ place: "atoms", id: atom.id })}`;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    announce("Link copied.");
    notice.value = { text: "Link copied.", tone: "info" };
  } catch {
    notice.value = { text: "Could not copy link.", tone: "failure" };
  }
}

/** Opens a single file with an explicit app (from "Open with"). */
export async function executeOpenWith(target: AtomActionTarget, app: App): Promise<void> {
  const parentPath = target.path.slice(0, -1);
  if (atomsWide.value) {
    if (atomsView.value === "explorer" && !atomsOpen.value) {
      pendingOpenMode.value = { id: target.atom.id, mode: "read", app };
      selectAtom(target.atom, { parentPath, immediate: true });
      return;
    }
    if (atomsOpen.value && chosenId.value === target.atom.id) {
      const err = await openContentMode(target.atom, "read", app);
      if (err) notice.value = { text: err, tone: "failure" };
      return;
    }
    // List, Tiles, Columns, or switching atoms from Open: push a real history step so Back returns to the list one came from.
    if (parentPath.length > 0 && way.value.at(-1)?.id !== parentPath.at(-1)?.id) {
      selectAtom(target.atom, { parentPath });
    }
    pendingOpenMode.value = { id: target.atom.id, mode: "read", app };
    openAtom(target.atom, parentPath);
  } else {
    const res = await openIn(app, target.atom, undefined, "read");
    if (res.kind === "failed") notice.value = { text: res.message, tone: "failure" };
  }
}

const inFlightActions = new Set<string>();

async function withChangingActions<T>(
  key: string,
  run: (actions: ChangingActionsModule, press: ActionPress) => Promise<T>,
  fallback: T,
  errorPrefix: string,
  press: ActionPress = captureActionPress(),
): Promise<T> {
  if (!press.still() || inFlightActions.has(key)) return fallback;
  inFlightActions.add(key);
  try {
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) return fallback;
    if ("failed" in loaded) {
      notice.value = { text: `${errorPrefix}${loaded.failed.text}`, tone: "failure" };
      return fallback;
    }
    return await run(loaded, press);
  } finally {
    if (press.still()) inFlightActions.delete(key);
  }
}

/** Duplicates 1 or N atoms sequentially, reporting any per-item failures clearly. */
export async function executeDuplicate(
  targets: readonly AtomActionTarget[],
  press: ActionPress = captureActionPress(),
): Promise<void> {
  const key = `duplicate:${targets.map(t => t.atom.id).join(",")}`;
  await withChangingActions(
    key,
    async ({ duplicateAtom }, active) => {
      const failures: string[] = [];
      let lastMade: { atom: AtomSeen; parentPath: readonly AtomSeen[] } | null = null;
      let okCount = 0;

      for (const target of targets) {
        if (!active.still()) return;
        const parentId = target.path.at(-2)?.id ?? target.atom.parent_id;
        if (!parentId) {
          failures.push(`${plainShown(nameOf(target.atom))}: no parent folder`);
          continue;
        }
        const res = await duplicateAtom(target.atom, parentId);
        if (!active.still()) return;
        if ("failed" in res) {
          failures.push(`${plainShown(nameOf(target.atom))}: ${res.failed.text}`);
        } else {
          okCount++;
          tell({ kind: "made", atom: res.atom, parent: parentId });
          lastMade = { atom: res.atom, parentPath: target.path.slice(0, -1) };
        }
      }

      if (!active.still()) return;
      clearSelection();
      if (targets.length === 1 && lastMade !== null) {
        selectAtom(lastMade.atom, { parentPath: lastMade.parentPath });
        announce(`Duplicated as “${asShown(nameOf(lastMade.atom))}”.`);
      } else if (okCount > 0 && failures.length === 0) {
        announce(`Duplicated ${okCount} items.`);
      }
      if (failures.length > 0) {
        const prefix = okCount > 0 ? `Duplicated ${okCount}; could not duplicate: ` : "Could not duplicate: ";
        notice.value = { text: `${prefix}${failures.join(" · ")}`, tone: "failure" };
      }
    },
    undefined,
    "Could not duplicate: ",
    press,
  );
}

/** Moves 1 or N atoms sequentially into `destFolder`, reporting which failed. */
export async function executeBatchMove(
  targets: readonly AtomActionTarget[],
  destFolder: AtomSeen,
  press: ActionPress = captureActionPress(),
): Promise<{ succeeded: number; failures: Array<{ name: string; text: string }> }> {
  const key = `move:${destFolder.id}:${targets.map(t => t.atom.id).join(",")}`;
  return withChangingActions(
    key,
    async ({ moveInto }, active) => {
      const failures: Array<{ name: string; text: string }> = [];
      let succeeded = 0;
      for (const target of targets) {
        if (!active.still()) return { succeeded, failures };
        const fromId = target.path.at(-2)?.id ?? target.atom.parent_id ?? "";
        const res = await moveInto(target.atom, destFolder, active);
        if (!active.still()) return { succeeded, failures };
        if ("failed" in res) {
          failures.push({ name: plainShown(nameOf(target.atom)), text: res.failed.text });
        } else {
          succeeded++;
          tell({ kind: "moved", atom: res.atom, from: fromId, to: destFolder.id });
        }
      }
      if (!active.still()) return { succeeded, failures };
      clearSelection();
      if (succeeded > 0 && failures.length === 0) {
        const msg =
          succeeded === 1
            ? `Moved to “${asShown(nameOf(destFolder))}”.`
            : `Moved ${succeeded} items to “${asShown(nameOf(destFolder))}”.`;
        announce(msg);
        notice.value = { text: msg, tone: "info" };
      } else if (failures.length > 0) {
        const detail = failures.map(f => `${f.name}: ${f.text}`).join(" · ");
        const msg = succeeded > 0 ? `Moved ${succeeded}; failed: ${detail}` : `Could not move: ${detail}`;
        notice.value = { text: msg, tone: "failure" };
      }
      return { succeeded, failures };
    },
    { succeeded: 0, failures: [] },
    "Could not move: ",
    press,
  );
}

/**
 * MK7, MK11: Moves 1 or N atoms to the Bin via `DELETE /api/v1/atoms/:id?bin=required`.
 * - Single item refused by Bin (`bin.not_allowed`, `bin.full`, `bin.too_large`) falls back cleanly
 *   to the permanent Delete confirmation sheet.
 * - Succeeded items emit `tell({ kind: "deleted" })` and display the Undo toast.
 */
function focusFolderPaneTarget(targetId: string | null): void {
  const wish = takeFocusWish();
  let tries = 0;
  const look = () => {
    const verdict = wish.check();
    if (verdict === "stop") return;
    if (verdict === "wait") {
      if (++tries < 20) requestAnimationFrame(look);
      else wish.done();
      return;
    }
    const pane = document.querySelector<HTMLElement>(".explorer-folder-pane");
    if (pane === null) {
      wish.done();
      return;
    }
    if (targetId !== null) {
      const row = pane.querySelector<HTMLElement>(`[data-list-id="${CSS.escape(targetId)}"]`);
      if (row !== null) {
        wish.done();
        row.focus({ preventScroll: true });
        return;
      }
      if (++tries < 20) {
        requestAnimationFrame(look);
        return;
      }
    }
    wish.done();
    pane.focus({ preventScroll: true });
  };
  requestAnimationFrame(look);
}

export async function executeMoveToBin(
  targets: readonly AtomActionTarget[],
  press: ActionPress = captureActionPress(),
  opts?: { inFolderPane?: boolean; opener?: HTMLElement | null },
): Promise<void> {
  if (targets.length === 0 || !press.still()) return;
  const key = `bin:${targets.map(t => t.atom.id).join(",")}`;
  await withChangingActions(
    key,
    async ({ moveToBin }, active) => {
      const binned: Array<{ binId: string; name: string; parentId: string | null; inFolderPane?: boolean }> = [];
      const failures: string[] = [];
      let steppedUpTarget: AtomActionTarget | null = null;
      const firstParentId = targets[0]?.path.at(-2)?.id ?? targets[0]?.atom.parent_id ?? null;
      const firstEntry = firstParentId !== null ? getFolderEntry(firstParentId) : undefined;
      const firstParentAtom = targets[0]?.path.at(-2);
      const beforeIds =
        firstEntry !== undefined
          ? sortAtoms(firstEntry.atoms, atomsOrder.value, firstEntry.tooManyForSort, firstParentAtom).map(a => a.id)
          : firstParentId !== null
            ? (listedOf.get(firstParentId) ?? []).map(a => a.id)
            : [];
      const removedIds = new Set<string>();

      for (const target of targets) {
        if (!active.still()) return;
        const parentId = target.path.at(-2)?.id ?? target.atom.parent_id ?? null;
        const res = await moveToBin(target.atom);
        if (!active.still()) return;
        if ("bin" in res) {
          binned.push({
            binId: res.bin,
            name: nameOf(target.atom),
            parentId,
            ...(opts?.inFolderPane ? { inFolderPane: true } : {}),
          });
          removedIds.add(target.atom.id);
          tell({ kind: "deleted", id: target.atom.id, from: parentId ?? "" });
          if (targets.length === 1 && location.pathname === addressOf({ place: "atoms", id: target.atom.id })) {
            steppedUpTarget = target;
          }
        } else if ("fallbackPermanent" in res) {
          if (targets.length === 1) {
            clearSelection();
            if (opts?.opener !== undefined) sheetOpener.current = opts.opener;
            actionDialog.value = {
              kind: "delete",
              target,
              reason: res.text,
              ...(opts?.inFolderPane ? { inFolderPane: true } : {}),
            };
            return;
          }
          failures.push(`${plainShown(nameOf(target.atom))}: ${res.text}`);
        } else {
          failures.push(`${plainShown(nameOf(target.atom))}: ${res.failed.text}`);
        }
      }

      if (!active.still()) return;
      clearSelection();
      if (steppedUpTarget !== null) {
        const parent = steppedUpTarget.path.at(-2) ?? null;
        const parentTarget = { place: "atoms" as const, id: parent?.id ?? null };
        const { stepUpFromGone } = await import("./address-routes");
        if (!active.still()) return;
        stepUpFromGone(
          parentTarget,
          addressOf({ place: "atoms", id: steppedUpTarget.atom.id }),
          `${asShown(nameOf(steppedUpTarget.atom))} moved to the Bin.`,
          steppedUpTarget.path.slice(0, -1) as AtomSeen[],
        );
        pendingFocusChosen.value = false;
        focusRow(null, ".explorer-folder-pane, .explorer-tree-pane, [data-main], .main .top-bar-title");
      } else if (binned.length > 0) {
        // MK9, PA7: keep keyboard focus on the surviving neighbour (phone "…" button, desktop row), or pane/title when empty.
        const survivingId = (() => {
          if (firstParentId === null || beforeIds.length === 0) return null;
          const firstRemoved = targets.find(
            t => removedIds.has(t.atom.id) && (t.path.at(-2)?.id ?? t.atom.parent_id ?? null) === firstParentId,
          );
          if (firstRemoved === undefined) return null;
          const remaining = beforeIds.filter(id => !removedIds.has(id));
          return nextSurvivingId(firstRemoved.atom.id, beforeIds, remaining);
        })();
        const phoneTitleFallback = () =>
          document.querySelector(".main .top-bar-title") !== null ? ".main .top-bar-title" : "[data-main]";
        if (!atomsWide.value && survivingId !== null) {
          const targetId = survivingId;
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
            const row = document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(targetId)}"]`);
            const dots = row?.closest(".phone-row-wrap")?.querySelector<HTMLElement>(".phone-row-dots");
            wish.done();
            if (dots) dots.focus({ preventScroll: false });
            else if (row) row.focus({ preventScroll: false });
            else document.querySelector<HTMLElement>(phoneTitleFallback())?.focus({ preventScroll: true });
          };
          setTimeout(look);
        } else if (!atomsWide.value) {
          focusRow(null, phoneTitleFallback());
        } else if (opts?.inFolderPane) {
          focusFolderPaneTarget(survivingId);
        } else {
          const removedAncestors = new Set<string>();
          for (const target of targets) {
            if (!removedIds.has(target.atom.id)) continue;
            for (const anc of target.path.slice(0, -1)) removedAncestors.add(anc.id);
          }
          const safeTarget =
            survivingId ??
            (chosenId.value !== null && !removedAncestors.has(chosenId.value) && !removedIds.has(chosenId.value)
              ? chosenId.value
              : null);
          focusRow(safeTarget, ".explorer-tree-pane, [data-main], .main .top-bar-title");
        }
      }
      if (binned.length > 0) {
        showBinToast(binned);
      }
      if (failures.length > 0) {
        const prefix = binned.length > 0 ? `Moved ${binned.length} to the Bin; could not move: ` : "Could not move to the Bin: ";
        notice.value = { text: `${prefix}${failures.join(" · ")}`, tone: "failure" };
      }
    },
    undefined,
    "Could not move to the Bin: ",
    press,
  );
}

let undoFocusCleanup: (() => void) | null = null;
onSignOutClean(() => {
  undoFocusCleanup?.();
  undoFocusCleanup = null;
});

/**
 * MK7, MK9: arms an Undo focus wish at the moment Undo is pressed (before the server answers).
 * Each press takes the single deferred focus wish, superseding any earlier pending Move-to-Bin
 * focus timer (`focusRow`, folder-pane focus, or phone timer). A pointer press, a non-modifier
 * key press (bare modifier keys are ignored for VoiceOver), moving focus away from the
 * toast/start element, a newer focus wish, leaving the visit, or signing out cancels it.
 * Once the refreshed folder arrives, the restored row is looked up once: if found and the wish
 * still holds, focus moves to it; otherwise focus is left alone unless it was already lost to
 * the page or the vanished toast, in which case focus falls back to the pane or view title.
 */
function beginUndoFocusWish(startVisit: number, startEl: Element | null) {
  undoFocusCleanup?.();
  const wish = takeFocusWish();
  let cancelled = false;
  let applied = false;
  const cancel = () => {
    cancelled = true;
    cleanup();
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Control" || ev.key === "Alt" || ev.key === "Shift" || ev.key === "Meta") return;
    cancel();
  };
  const onFocusIn = (ev: FocusEvent) => {
    const t = ev.target;
    if (t instanceof Element && t !== startEl && t.closest(".bin-toast") === null) cancel();
  };
  const cleanup = () => {
    wish.done();
    window.removeEventListener("pointerdown", cancel, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("focusin", onFocusIn, true);
    if (undoFocusCleanup === cleanup) undoFocusCleanup = null;
  };
  undoFocusCleanup = cleanup;
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("focusin", onFocusIn, true);

  return {
    isCancelled: () => cancelled,
    finish: () => {
      if (applied) return;
      cancel();
    },
    apply: (targetId: string, wasFolderPane: boolean, refreshes: Promise<unknown>) => {
      applied = true;
      void refreshes.catch(() => undefined).then(() => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const valid =
              !cancelled &&
              wish.still() &&
              currentVisit() === startVisit &&
              me.value !== null;
            const stillOwned = wish.still();
            cleanup();
            if (currentVisit() !== startVisit || me.value === null) return;
            const cur = document.activeElement;
            const focusLost =
              cur === null ||
              cur === document.body ||
              cur === document.documentElement ||
              !cur.isConnected ||
              cur.closest(".bin-toast") !== null;
            if (
              valid &&
              canApplyLateFocus({
                fromStart: false,
                allowed: active =>
                  (startEl !== null && active === startEl) ||
                  active.closest(".bin-toast") !== null,
              })
            ) {
              const row = wasFolderPane
                ? document.querySelector<HTMLElement>(`.explorer-folder-pane [data-list-id="${CSS.escape(targetId)}"]`)
                : document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(targetId)}"], [data-tree-id="${CSS.escape(targetId)}"]`);
              if (row !== null) {
                row.focus({ preventScroll: false });
                return;
              }
            }
            if (focusLost && stillOwned) {
              if (wasFolderPane) focusFolderPaneTarget(null);
              else focusRow(null, ".explorer-tree-pane, [data-main], .main .top-bar-title");
            }
          });
        });
      });
    },
  };
}

/** Undoes the active Bin toast entries sequentially via `POST /api/v1/bin/:id/undo`. */
export async function executeUndoBin(press: ActionPress = captureActionPress()): Promise<void> {
  const toast = binToast.value;
  if (toast === null || toast.entries.length === 0 || !press.still()) return;
  const startVisit = currentVisit();
  const startEl = typeof document !== "undefined" ? document.activeElement : null;
  const wish = beginUndoFocusWish(startVisit, startEl);
  const key = `undo:${toast.entries.map(e => e.binId).join(",")}`;
  try {
    await withChangingActions(
      key,
      async ({ undoBin }, active) => {
        dismissBinToast();

        const failures: string[] = [];
        let restoredCount = 0;
        let lastAtom: AtomSeen | null = null;
        const parentsToRefresh = new Set<string>();

        for (const entry of toast.entries) {
          if (!active.still()) return;
          const res = await undoBin(entry.binId);
          if (!active.still()) return;
          if ("failed" in res) {
            failures.push(`${plainShown(entry.name)}: ${res.failed.text}`);
          } else {
            restoredCount++;
            lastAtom = res.atom;
            const parentId = res.atom.parent_id ?? entry.parentId;
            if (parentId) {
              tell({ kind: "made", atom: res.atom, parent: parentId });
              parentsToRefresh.add(parentId);
            }
          }
        }

        if (!active.still()) return;
        const refreshes = Promise.all([...parentsToRefresh].map(pid => ensureFolderLoaded(pid, true, true)));

        if (restoredCount > 0 && failures.length === 0) {
          const msg =
            restoredCount === 1 && lastAtom !== null
              ? `Restored “${asShown(nameOf(lastAtom))}”.`
              : `Restored ${restoredCount} items.`;
          announce(msg);
          if (lastAtom !== null) {
            const restoredParentId = lastAtom.parent_id ?? toast.entries[toast.entries.length - 1]?.parentId ?? null;
            const openFolderId =
              chosenAtom.value !== null && isFolder(chosenAtom.value) ? chosenAtom.value.id : (way.value.at(-1)?.id ?? null);
            const wasFolderPane =
              toast.entries.some(e => e.inFolderPane === true) &&
              restoredParentId !== null &&
              openFolderId === restoredParentId &&
              document.querySelector(".explorer-folder-pane") !== null;
            if (!wasFolderPane && !wish.isCancelled()) {
              chosenId.value = lastAtom.id;
              chosenAtom.value = lastAtom;
            }
            wish.apply(lastAtom.id, wasFolderPane, refreshes);
          }
        } else if (failures.length > 0) {
          notice.value = { text: `Could not undo: ${failures.join(" · ")}`, tone: "failure" };
        }
      },
      undefined,
      "Could not undo: ",
      press,
    );
  } finally {
    wish.finish();
  }
}

/** SC7: reads whether the Atoms Info panel is open for the current view. */
export function isAtomsInfoOpen(mode: string, isOpen: boolean): boolean {
  if (mode === "columns" && !isOpen) return columnsInfoOpen.value;
  if (mode === "list" && !isOpen) return infoChoice.value ?? listPanelDefault.value;
  return infoOpen.value;
}

/** SC7: sets the Atoms Info panel explicitly to `next` for the current view. */
export function setAtomsInfo(next: boolean, isOpen: boolean): void {
  const mode = atomsView.value;
  if (!isOpen && mode === "columns") columnsInfoOpen.value = next;
  else {
    if (!isOpen && mode === "list") infoChoice.value = next;
    infoOpen.value = next;
  }
}

/** SC7: leaves Focus using the same lazy controller as the Focus button and ⌥F. */
export function leaveFocusNow(): void {
  void runFocusAction(m => m.leaveFocus());
}

/** Dispatches an action selected from the desktop menu, phone sheet, or keyboard shortcut. */
export async function runAtomAction(
  id: AtomActionId,
  targets: readonly AtomActionTarget[],
  opts?: { onAbout?: (target: AtomActionTarget) => void; fromInspector?: boolean; fromCommand?: boolean; inFolderPane?: boolean; opener?: HTMLElement | null },
  press: ActionPress = captureActionPress(),
): Promise<void> {
  if (targets.length === 0 || !press.still()) return;
  const first = targets[0]!;
  switch (id) {
    case "open":
      clearSelection();
      openAtom(first.atom, first.path.slice(0, -1));
      return;
    case "focus":
      void runFocusAction((m, guard) => m.enterFocus(first, guard));
      return;
    case "leave-focus":
      void runFocusAction(m => m.leaveFocus());
      return;
    case "rename":
      if (opts?.opener !== undefined) sheetOpener.current = opts.opener;
      actionDialog.value = { kind: "rename", target: first, fromInspector: opts?.fromInspector, fromCommand: opts?.fromCommand };
      return;
    case "duplicate":
      await executeDuplicate(targets, press);
      return;
    case "move":
      if (opts?.opener !== undefined) sheetOpener.current = opts.opener;
      if (targets.length === 1) {
        actionDialog.value = { kind: "move", target: first };
      } else {
        actionDialog.value = { kind: "batch-move", targets };
      }
      return;
    case "copy-link":
      await executeCopyLink(first.atom);
      return;
    case "about":
      if (opts?.onAbout) {
        opts.onAbout(first);
      } else if (!atomsWide.value) {
        go({ place: "atoms", id: first.atom.id }, { about: true }, true, "down");
      }
      return;
    case "bin":
      await executeMoveToBin(targets, press, { inFolderPane: opts?.inFolderPane, opener: opts?.opener });
      return;
  }
}

/**
 * The element whose focus was drawn before the key that is being pressed. A key without `⌘` or
 * `Ctrl`, as `Delete` is, makes the browser draw the focus before the page hears of the key, so
 * `:focus-visible` asked then is true for a row nobody saw marked. It is asked when the focus
 * moves and when a key is let go; the next of these replaces it.
 */
let drawnFocus: Element | null = null;

function noteDrawnFocus(): void {
  const at = document.activeElement;
  drawnFocus = at?.matches(":focus-visible") ? at : null;
}

if (typeof document !== "undefined") {
  document.addEventListener("focusin", noteDrawnFocus, true);
  document.addEventListener("keyup", noteDrawnFocus, true);
}

/**
 * MK11: with nothing selected, whether the focused row is drawn as the one a key takes: it is
 * the chosen row, or its focus is drawn in sight and no other row of its list is drawn as chosen.
 */
function isDrawnAsTaken(row: HTMLElement): boolean {
  if (row.getAttribute("aria-selected") === "true") return true;
  if (row !== drawnFocus || !inSight(row)) return false;
  const list = row.closest('.column, [role="tree"], [role="grid"], [role="listbox"]');
  return list === null || list.querySelector('[role="row"][aria-selected="true"], [data-live-id][aria-selected="true"]') === null;
}

/**
 * Keyboard handler for `F2` (Rename) and Move to Bin (`⌘⌫` on Apple platforms, `Delete` elsewhere,
 * guarded 500 ms after focus return; plain `Backspace` does nothing; key repeat is ignored).
 * Returns true if the shortcut was consumed.
 */
export function handleAtomsActionKey(
  ev: KeyboardEvent,
  targets: readonly AtomActionTarget[],
  opts?: { inFolderPane?: boolean },
): boolean {
  if (ev.defaultPrevented || ev.repeat) return false;
  if (targets.length === 0) return false;
  const el = ev.target as HTMLElement | null;
  if (el !== null && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return false;
  if (document.querySelector("dialog[open]") !== null) return false;

  const noMods = !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
  const press = captureActionPress();

  if (noMods && ev.key === "F2" && targets.length === 1) {
    const t = targets[0]!;
    if (!changeable(t.path) || isProtectedFolder(t.atom, t.path.at(-2))) return false;
    ev.preventDefault();
    void can(t.atom.id, "atom.edit").then(ok => {
      if (ok && press.still()) {
        sheetOpener.current = null;
        actionDialog.value = { kind: "rename", target: t };
      }
    });
    return true;
  }

  const isBinKey = isMacPlatform()
    ? ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && ev.key === "Backspace"
    : noMods && ev.key === "Delete";

  if (isBinKey) {
    if (isBackspaceGuarded()) return false;
    // A row of a folder shown in Explorer carries `data-list-id` alone: it is never drawn as chosen or selected.
    const row = el?.closest<HTMLElement>("[data-live-id], [data-list-id]") ?? null;
    if (selectedIds.value.size > 0) {
      // With rows selected, one or more, the Bin key acts only when the focused row is one of them.
      if (row === null || !selectedIds.value.has(row.dataset.liveId ?? "")) return false;
    } else if (row !== null && !isDrawnAsTaken(row)) return false;
    const eligible = targets.filter(t => changeable(t.path) && !isProtectedFolder(t.atom, t.path.at(-2)));
    if (eligible.length !== targets.length) return false;
    ev.preventDefault();
    void Promise.all(
      targets.map(async t => (await can(t.atom.id, "atom.delete")) && (await can(t.atom.id, "atom.share"))),
    ).then(okList => {
      if (okList.every(Boolean) && press.still()) void executeMoveToBin(targets, press, { inFolderPane: opts?.inFolderPane });
    });
    return true;
  }

  if (noMods && ev.key === "Escape" && selectedIds.value.size > 0) {
    ev.preventDefault();
    endSelection();
    return true;
  }

  return false;
}

/** Formats app name for Open with menu items. */
export function appLabelOf(app: App): string {
  return plainShown(asWords(app.name));
}

/** Opens the folder target path for the current view or item. */
export function resolveTargetPath(atom: AtomSeen, parentPath: readonly AtomSeen[]): readonly AtomSeen[] {
  if (parentPath.at(-1)?.id === atom.id) return parentPath;
  return [...parentPath, atom];
}

// ---- Touch long-press tracker (MK8: hook-free for 1,000-row virtual lists, ~500 ms, cancels on movement) ----

let lpTimer: ReturnType<typeof setTimeout> | null = null;
let lpStart: { x: number; y: number } | null = null;
let lpFired = false;
let lpOpenedAt = 0;

const LP_BACKDROP_GUARD_MS = 650;

export function cancelLongPress(): void {
  if (lpTimer !== null) {
    clearTimeout(lpTimer);
    lpTimer = null;
  }
  lpStart = null;
}

export function startLongPress(ev: TouchEvent, onFire: (x: number, y: number) => void): void {
  if (ev.touches.length !== 1) return;
  const touch = ev.touches[0]!;
  cancelLongPress();
  lpFired = false;
  lpStart = { x: touch.clientX, y: touch.clientY };
  const x = touch.clientX;
  const y = touch.clientY;
  lpTimer = setTimeout(() => {
    lpTimer = null;
    lpFired = true;
    lpOpenedAt = Date.now();
    onFire(x, y);
  }, 500);
}

export function moveLongPress(ev: TouchEvent): void {
  if (lpStart === null || ev.touches.length !== 1) return;
  const touch = ev.touches[0]!;
  if (Math.abs(touch.clientX - lpStart.x) > 10 || Math.abs(touch.clientY - lpStart.y) > 10) {
    cancelLongPress();
  }
}

export function endLongPress(ev?: TouchEvent): void {
  cancelLongPress();
  // Prevent the browser from generating a trailing synthetic click on finger lift after long press opened the menu.
  if (lpFired && ev !== undefined && ev.cancelable) {
    ev.preventDefault();
  }
}

export function consumeLongPress(): boolean {
  if (!lpFired) return false;
  lpFired = false;
  return true;
}

/** True briefly after a touch long press opened a menu so lifting the finger never dismisses it via backdrop click. */
export function shouldIgnoreMenuBackdropClick(): boolean {
  return Date.now() - lpOpenedAt < LP_BACKDROP_GUARD_MS;
}

// Clear all action/menu/selection state cleanly on sign-out (SC3, DI14).
onSignOutClean(() => {
  inFlightActions.clear();
  clearBinToastTimer();
  binToastPaused = false;
  lastContainerFocusAt = 0;
  lastRowPointerDownAt = 0;
  cancelLongPress();
  lpFired = false;
  lpOpenedAt = 0;
  selectedIds.value = new Set();
  selectionAnchorId.value = null;
  phoneSelectMode.value = false;
  atomMenu.value = null;
  actionDialog.value = null;
});

/** Helper for resolving targets matching current multi-selection (or falling back to a single item). */
export function targetsForAction(
  item: AtomSeen,
  ordered: readonly AtomSeen[],
  pathFor: (a: AtomSeen) => readonly AtomSeen[],
): AtomActionTarget[] {
  const sel = selectedIds.value;
  if (sel.size > 1 && sel.has(item.id)) {
    const out: AtomActionTarget[] = [];
    for (const a of ordered) {
      if (sel.has(a.id)) out.push({ atom: a, path: pathFor(a) });
    }
    if (out.length > 0) return out;
  }
  return [{ atom: item, path: pathFor(item) }];
}

/** Helper for current view's selected targets (multi-selection if active, else current chosen atom). */
export function currentSelectionTargets(
  ordered: readonly AtomSeen[],
  pathFor: (a: AtomSeen) => readonly AtomSeen[],
): AtomActionTarget[] {
  const sel = selectedIds.value;
  if (sel.size > 1) {
    const out: AtomActionTarget[] = [];
    for (const a of ordered) {
      if (sel.has(a.id)) out.push({ atom: a, path: pathFor(a) });
    }
    if (out.length > 0) return out;
  }
  const chosen = chosenAtom.value;
  if (chosen !== null) {
    const hit = ordered.find(a => a.id === chosen.id);
    if (hit !== undefined) return [{ atom: hit, path: pathFor(hit) }];
  }
  const last = way.value.at(-1);
  if (last !== undefined) return [{ atom: last, path: way.value }];
  return [];
}

/** Convenience helper to navigate directly to the Bin place (`/atoms/bin`). */
export function openBinPlace(): void {
  clearSelection();
  closeAtomMenu();
  go({ place: "atoms", id: null, bin: true }, {}, true, atomsWide.value ? null : "down");
}

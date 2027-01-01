// MK1, MK2, MK9 (the-shell-changes-atoms.md): lightweight permission checks, change listeners,
// and shared list state used during Atoms' first drawing. The mutation requests and failure copy
// live in `changing-actions.ts`, prefetched on idle after the first drawing (SH4).

import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { compareCodePoints, sortKey } from "../shared/sort-key";
import { announce, announced, asShown, binToast, movedBanner, onSignOutClean, plainShown, sheetOpen } from "./announce";
import { api } from "./api";
export { announce, announced, asShown, binToast, movedBanner, plainShown, sheetOpen };
import { DIRECTORY, SEED_ROOTS, isFolder, readable } from "./kinds";
import { onLiveNotice } from "./live";
import { classifyChunkFailure, updateReloadNeeded } from "./stale-build";
const ACTIONS_FAILED_MESSAGE = "Something didn’t load. Try again.";
import { isEditableTarget, overlayOverPage } from "./late-focus";
import { currentVisit, me, type AtomSeen } from "./state";
import { said } from "./words";

// MK1: what the shell offers to change.

const inOwn = (path: readonly AtomSeen[]): boolean => {
  const own = me.value?.directory;
  return Boolean(own && path.some(e => e.id === own));
};

/**
 * Whether the shell offers to rename, move or delete the atom at the end of `path` (its way from
 * Atoms' first level, or from one's own directory): below one's own directory; else not at or
 * below the seed's roots; never a directory, nor an atom listed and not got (W7).
 */
export function changeable(path: readonly AtomSeen[]): boolean {
  const atom = path.at(-1);
  if (atom === undefined || !readable(atom) || atom.type === DIRECTORY) return false;
  if (inOwn(path)) return atom.id !== me.value?.directory;
  return !seedRoot(path[0]!);
}

/** Whether a folder is made in the folder at the end of `path` (MK1, MK3): one's own directory, and any folder the shell changes. */
export function makeableIn(path: readonly AtomSeen[]): boolean {
  const folder = path.at(-1);
  if (folder === undefined || !readable(folder) || !isFolder(folder)) return false;
  if (inOwn(path)) return true;
  return folder.type !== DIRECTORY && !seedRoot(path[0]!);
}

/** One of the roots the seed makes: their urns are UX9's five. */
const seedRoot = (root: AtomSeen): boolean => root.urn !== undefined && root.urn !== null && SEED_ROOTS.includes(root.urn);

// MK2: what is drawn is what is held.

/** Three-state answer from `/can/`: true (held), false (refused), null (network/5xx unavailable). */
export type CanAnswer = boolean | null;

const asked = new Map<string, Promise<CanAnswer>>();
const knownHeld = new Map<string, boolean>();
// What was held may not be held after a change of anyone's: asked again then.
onLiveNotice(() => askAgain());

/** Whether the one who signed in holds `permission` on the atom (`can`), returning null on network/5xx failure. */
export function askCan(id: string, permission: string): Promise<CanAnswer> {
  const key = `${id} ${permission}`;
  const enc = encodeURIComponent;
  let held = asked.get(key);
  if (!held) {
    asked.set(
      key,
      (held = api<{ held: boolean }>(`/api/v1/atoms/${enc(id)}/can/${enc(permission)}`).then(a => {
        const s: CanAnswer = a.ok ? a.data?.held === true : a.status === 0 || a.status > 499 ? null : false;
        // An answer to what was forgotten since (a sign-out, a change) is not kept (SC3).
        if (asked.get(key) === held) s ? knownHeld.set(key, true) : (knownHeld.delete(key), asked.delete(key));
        return s;
      })),
    );
  }
  return held;
}

/** Whether the one who signed in holds `permission` on the atom (`can`); false where it cannot be told. */
export const can = (id: string, permission: string): Promise<boolean> => askCan(id, permission).then(Boolean);

function cachedHeld(id: string | undefined, permissions: readonly string[]): Record<string, boolean> {
  if (id === undefined || permissions.length === 0) return {};
  const out: Record<string, boolean> = {};
  for (const permission of permissions) {
    if (knownHeld.get(`${id} ${permission}`) === true) out[permission] = true;
  }
  return out;
}

/** The permissions held on an atom, as they come: one not yet known is not held (MK2). */
export function useHeld(id: string | undefined, permissions: readonly string[]): Record<string, boolean> {
  const [held, setHeld] = useState<{ of: string | undefined; held: Record<string, boolean> }>(() => ({
    of: id,
    held: cachedHeld(id, permissions),
  }));
  const key = permissions.join(" ");
  useEffect(() => {
    setHeld({ of: id, held: cachedHeld(id, permissions) });
    if (id === undefined || permissions.length === 0) return;
    let gone = false;
    void Promise.all(permissions.map(permission => can(id, permission))).then(answers => {
      if (!gone) setHeld({ of: id, held: Object.fromEntries(permissions.map((permission, i) => [permission, answers[i]!])) });
    });
    return () => {
      gone = true;
    };
  }, [id, key]);
  // Never another atom's answers, not even for the one drawing before its own are asked.
  return held.of === id ? held.held : cachedHeld(id, permissions);
}

/** Forgets what was asked: after a change the shell made itself. */
export const askAgain = (): void => {
  asked.clear();
  knownHeld.clear();
};

// Shared mutation types (implemented in lazy `changing-actions.ts`).

export type Action = "make" | "rename" | "move" | "copy" | "delete";

/** What a sheet says of a failure, and whether the atom it acts on is gone (its only way on is OK). */
export interface Failure {
  text: string;
  gone?: boolean;
  /** Atom could not be reached: the sheet's action becomes Try again (UX5). */
  retry?: boolean;
  /** Pressing again cannot change it: the sheet's action goes, and its way out says OK. */
  final?: boolean;
  /** Target name is already taken in this folder (`atom.name_taken`). */
  taken?: boolean;
}

export type Done = { atom: AtomSeen } | { failed: Failure };

export type MoveToBinResult =
  | { removed: number; bin: string }
  | { fallbackPermanent: true; reason: "bin.not_allowed" | "bin.full" | "bin.too_large"; text: string }
  | { failed: Failure };

export type ChangingActionsModule = typeof import("./changing-actions");

export type ChangingActionsLoadResult =
  | ChangingActionsModule
  | { failed: Failure }
  | { updated: true }
  | { signedOut: true };

/** True while a user-initiated action waits more than 100 ms for `changing-actions.ts` to load. */
export const changingActionsWaiting = signal(false);

export interface AtomActionTarget {
  atom: AtomSeen;
  path: readonly AtomSeen[];
}

export interface AtomMenuState {
  targets: readonly AtomActionTarget[];
  /** Screen coordinates for pointer right-click/long-press, an anchor element for "…", or "phone" for the bottom sheet. */
  anchor: { x: number; y: number } | { el: HTMLElement } | "phone";
  returnFocus?: HTMLElement | null;
  columnEl?: HTMLElement | null;
  hideInfo?: boolean;
  inFolderPane?: boolean;
}

export type ActionDialogState =
  | { kind: "rename"; target: AtomActionTarget; fromInspector?: boolean; fromCommand?: boolean }
  | { kind: "move"; target: AtomActionTarget }
  | { kind: "batch-move"; targets: readonly AtomActionTarget[] }
  | { kind: "delete"; target: AtomActionTarget; reason?: string; inFolderPane?: boolean }
  | { kind: "new-folder"; folder: AtomSeen; parentPath: readonly AtomSeen[]; fromCommand?: boolean }
  | { kind: "new-file"; folder: AtomSeen; parentPath: readonly AtomSeen[] };

/** Active floating menu (desktop/tablet) or action sheet (phone). */
export const atomMenu = signal<AtomMenuState | null>(null);
/** Active modal sheet triggered by any action door. */
export const actionDialog = signal<ActionDialogState | null>(null);

let actionsLoaded: ChangingActionsModule | null = null;
let actionsPromise: Promise<ChangingActionsModule> | null = null;
let prefetchScheduled = false;
let activeWaiters = 0;
let signOutGen = 0;

/** Captured person and sign-out generation bound to a single action press. */
export interface ActionPress {
  readonly who: string | null;
  readonly gen: number;
  still(): boolean;
}

/** Captures the signed-in person and sign-out generation at the moment an action is pressed. */
export function captureActionPress(): ActionPress {
  const who = me.value?.id ?? null;
  const gen = signOutGen;
  return {
    who,
    gen,
    still: () => who !== null && gen === signOutGen && (me.value?.id ?? null) === who,
  };
}

/** Monotonic counter incremented on every sign-out / user switch. */
export function changingSignOutGen(): number {
  return signOutGen;
}

function ensureActionsPromise(
  loader: () => Promise<ChangingActionsModule> = () => import("./changing-actions"),
): { promise: Promise<ChangingActionsModule>; joined: boolean } {
  if (actionsLoaded !== null) return { promise: Promise.resolve(actionsLoaded), joined: false };
  if (actionsPromise !== null) return { promise: actionsPromise, joined: true };
  const created = loader().then(
    mod => {
      actionsLoaded = mod;
      return mod;
    },
    err => {
      if (actionsPromise === created) actionsPromise = null;
      throw err;
    },
  );
  actionsPromise = created;
  return { promise: created, joined: false };
}

/** Loads `changing-actions.ts`, showing the waiting sign after 100 ms for user actions and classifying failures via SH22. */
export async function loadChangingActions(opts?: {
  silent?: boolean;
  who?: string | null;
  signOutGen?: number;
  press?: ActionPress;
  loader?: () => Promise<ChangingActionsModule>;
  classify?: typeof classifyChunkFailure;
}): Promise<ChangingActionsLoadResult> {
  const press = opts?.press;
  const pressWho = press !== undefined ? press.who : opts?.who !== undefined ? opts.who : (me.value?.id ?? null);
  const pressGen = press !== undefined ? press.gen : opts?.signOutGen !== undefined ? opts.signOutGen : signOutGen;
  const stillSame = (): boolean =>
    press !== undefined ? press.still() : pressGen === signOutGen && (me.value?.id ?? null) === pressWho;
  if (!stillSame()) return { signedOut: true };
  if (actionsLoaded !== null) return actionsLoaded;
  const silent = opts?.silent === true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let counted = false;
  if (!silent) {
    activeWaiters++;
    counted = true;
    timer = setTimeout(() => {
      timer = null;
      if (activeWaiters > 0 && pressGen === signOutGen) changingActionsWaiting.value = true;
    }, 100);
  }
  const runAttempt = async (allowRetry: boolean): Promise<ChangingActionsLoadResult> => {
    const { promise, joined } = ensureActionsPromise(opts?.loader);
    try {
      const mod = await promise;
      return stillSame() ? mod : { signedOut: true };
    } catch {
      if (!stillSame()) return { signedOut: true };
      // A non-silent press that joined an attempt started before it retries once on its own so a dying
      // prefetch or earlier failure never swallows the user's press. No loop: only that attempt reports.
      if (!silent && joined && allowRetry) {
        return runAttempt(false);
      }
      if (silent) return { failed: { text: ACTIONS_FAILED_MESSAGE, retry: true } };
      const kind = await (opts?.classify ?? classifyChunkFailure)();
      if (!stillSame()) return { signedOut: true };
      if (kind === "updated") {
        updateReloadNeeded.value = true;
        return { updated: true };
      }
      if (kind === "signed_out") return { signedOut: true };
      if (kind === "offline") return { failed: { text: said("network.failed"), retry: true } };
      return { failed: { text: ACTIONS_FAILED_MESSAGE, retry: true } };
    }
  };
  try {
    return await runAttempt(true);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (counted && pressGen === signOutGen) {
      activeWaiters = Math.max(0, activeWaiters - 1);
      if (activeWaiters === 0) changingActionsWaiting.value = false;
    }
  }
}

/** Prefetches `changing-actions.ts` when the browser is idle after Atoms draws so the first action is instant. */
export function prefetchChangingActions(): void {
  if (actionsLoaded !== null || prefetchScheduled || typeof window === "undefined") return;
  prefetchScheduled = true;
  const run = () => {
    void loadChangingActions({ silent: true });
  };
  if ("requestIdleCallback" in window && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 2_000 });
  } else {
    setTimeout(run, 150);
  }
}

// MK9: a change the shell made, told to its views at once.

export type Change =
  | { kind: "made"; atom: AtomSeen; parent: string }
  | { kind: "renamed"; atom: AtomSeen }
  | { kind: "moved"; atom: AtomSeen; from: string; to: string }
  | { kind: "deleted"; id: string; from: string };

const told = new Set<(change: Change) => void>();

/** Listens for the changes the shell makes itself. */
export function onChange(listener: (change: Change) => void): () => void {
  told.add(listener);
  return () => told.delete(listener);
}

/** Tells every view of a change the shell made, from the API's answer. */
export function tell(change: Change): void {
  askAgain();
  // MK6: a move's Banner goes with the next change.
  movedBanner.value = null;
  for (const listener of [...told]) listener(change);
}

/** The atoms of a list with a change of the shell's made in them, in the API's order (H14: natural, case- and accent-folded). */
export function changedList(parent: string, atoms: readonly AtomSeen[], change: Change): AtomSeen[] | null {
  const without = (id: string) => atoms.filter(each => each.id !== id);
  switch (change.kind) {
    case "made":
      return change.parent === parent ? inOrder([...without(change.atom.id), change.atom]) : null;
    case "renamed":
      return atoms.some(each => each.id === change.atom.id) ? inOrder(atoms.map(each => (each.id === change.atom.id ? change.atom : each))) : null;
    case "moved":
      if (change.from === parent) return without(change.atom.id);
      return change.to === parent ? inOrder([...without(change.atom.id), change.atom]) : null;
    case "deleted":
      return change.from === parent ? without(change.id) : null;
  }
}

/** By natural, case- and accent-folded name order with UTF-8 byte tie-breaker (H14), computing each key once. */
function inOrder(atoms: AtomSeen[]): AtomSeen[] {
  return atoms
    .map(atom => ({ atom, key: sortKey(atom.name) }))
    .sort((x, y) => compareCodePoints(x.key, y.key) || compareCodePoints(x.atom.name, y.atom.name))
    .map(e => e.atom);
}

// MK9: what is said to a reader of the screen, and where the focus goes.
// One deferred focus wish holds at a time; starting a newer wish supersedes any older one.
export type FocusWishVerdict = "go" | "wait" | "stop";
export interface FocusWish {
  still(): boolean;
  check(): FocusWishVerdict;
  done(): void;
}

let focusWishGen = 0;
let focusWishCleanup: (() => void) | null = null;

function clearFocusWish(): void {
  focusWishCleanup?.();
  focusWishCleanup = null;
}

/**
 * Starts a new deferred focus wish (superseding any earlier pending focus wish) with the single
 * shared late-focus rule:
 * - gives up if superseded, signed out, navigation moved on, or Find/Consent/sheet/editable is active;
 * - waits while the dialog that was open at wish creation closes (without user action);
 * - gives up if the person acted (pointer or non-modifier key) AND focus rests on a real element != startEl,
 *   or if focus moved into an app's frame (an `IFRAME` != startEl, whose events never reach this window);
 * - applies when focus rests on nothing (body/document/disconnected), even after a key press.
 */
export function takeFocusWish(): FocusWish {
  clearFocusWish();
  const mine = ++focusWishGen;
  const startVisit = currentVisit();
  const startEl = typeof document !== "undefined" ? document.activeElement : null;
  const startDialog = typeof document !== "undefined" ? document.querySelector("dialog[open]") : null;
  let userActed = false;
  let closed = false;
  const onPointerDown = () => {
    userActed = true;
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Control" || ev.key === "Alt" || ev.key === "Shift" || ev.key === "Meta") return;
    userActed = true;
  };
  const done = () => {
    if (closed) return;
    closed = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    }
    if (focusWishCleanup === done) focusWishCleanup = null;
  };
  if (typeof window !== "undefined") {
    focusWishCleanup = done;
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
  }
  const still = () => focusWishGen === mine && me.value !== null && currentVisit() === startVisit;
  const check = (): FocusWishVerdict => {
    if (!still() || typeof document === "undefined") {
      done();
      return "stop";
    }
    const overlay = overlayOverPage();
    if (overlay === true) {
      done();
      return "stop";
    }
    if (overlay !== false) {
      if (overlay === startDialog && !userActed) return "wait";
      done();
      return "stop";
    }
    const active = document.activeElement;
    const onNothing =
      active === null || active === document.body || active === document.documentElement || !active.isConnected;
    if (onNothing) return "go";
    if (isEditableTarget(active)) {
      done();
      return "stop";
    }
    if (active.tagName === "IFRAME" && active !== startEl) {
      done();
      return "stop";
    }
    if (userActed && active !== startEl) {
      done();
      return "stop";
    }
    return "go";
  };
  return { still, check, done };
}

/** Puts the focus on a row by its atom's id, once it is drawn; else on what `fallback` names. */
export function focusRow(id: string | null, fallback = ".main .top-bar-title, .main .home-title"): void {
  const wish = takeFocusWish();
  let tries = 0;
  const look = () => {
    const verdict = wish.check();
    if (verdict === "stop") return;
    if (verdict === "wait") {
      if (++tries < 20) return void setTimeout(look, 25);
      wish.done();
      return;
    }
    if (id !== null) {
      const row = document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(id)}"]`);
      if (row !== null) {
        wish.done();
        row.focus({ preventScroll: false });
        return;
      }
      if (++tries < 20) return void setTimeout(look, 25);
    }
    wish.done();
    document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true });
  };
  setTimeout(look);
}

/** What each list the shell shows holds, as last drawn: for the row that takes a deleted one's place (MK9). */
export const listedOf = new Map<string, AtomSeen[]>();

/** Active multi-selection targets for Atoms' lazy stacking Foot (keeps `atoms.tsx` free of `atoms-actions.ts`, SH4). */
export const selectionTargets = signal<readonly AtomActionTarget[] | null>(null);

/** MK3: a folder made in a stack's list, marked until the next press. */
export const marked = signal<string | null>(null);

/** Forgets all of the changes asked and made for who was signed in: nothing of one user is drawn for the next (SC3). */
export function forgetChanges(): void {
  signOutGen++;
  focusWishGen++;
  clearFocusWish();
  if (actionsLoaded === null) actionsPromise = null;
  askAgain();
  listedOf.clear();
  movedBanner.value = null;
  announced.value = null;
  sheetOpen.value = null;
  marked.value = null;
  atomMenu.value = null;
  actionDialog.value = null;
  selectionTargets.value = null;
  activeWaiters = 0;
  changingActionsWaiting.value = false;
}

/** Resets cached lazy mutation module state for deterministic unit tests. */
export function resetChangingActionsForTest(): void {
  signOutGen++;
  focusWishGen++;
  clearFocusWish();
  actionsLoaded = null;
  actionsPromise = null;
  prefetchScheduled = false;
  activeWaiters = 0;
  changingActionsWaiting.value = false;
}

onSignOutClean(forgetChanges);

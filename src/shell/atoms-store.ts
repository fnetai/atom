// UX1, UX4, UX10, SC1, FL15, LV6: single shared state module for Atoms.
// Holds place (`way`), choice (`chosenId`/`chosenAtom`), sort order, expanded tree folders,
// light-list folder caches (`?fields=light`), draft marks (`GET /api/v1/me/drafts`), info panel
// toggle, Explorer's 60 ms debounced opener, and live-watch synchronization that never disturbs
// the user's choice or scroll (moving choice to its neighbour if the chosen atom disappears).

import { batch, computed, effect, signal, untracked } from "@preact/signals";
import { compareCodePoints, compareNames, sortKey } from "../shared/sort-key";
import { addressOf, clearPendingFocus, closeStep, currentVisit, go, here, replacePath, replaceStepState, syncDocumentTitle } from "./address";
import { announce, asShown, onSignOutClean } from "./announce";
import { api, isRetryableStatus } from "./api";
import { changedList, listedOf, marked, onChange } from "./changing";
import { levels, mineOnly } from "./first-level";
import { focusedAtomOn, focusShown } from "./focus";
import { isFolder, isProtectedFolder, kindLabelOf, readable } from "./kinds";
import { computeWatch, focusViewTitle, onLiveNotice, scheduleRefresh, sentWatchedAtoms } from "./live";
import { nameOf } from "./names";
import {
  cancelOpenings,
  chooseOpeningAtom,
  closeOpened,
  notifyOpeningFrameInteracted,
  registerOpeningStoreHooks,
  requestExplicitOpening,
  requestFocusEditFrame,
  requestLiveReloadOpening,
  requestWalkOpening,
  RETIRE_MS,
  setOpeningView,
  showNonFileOpening,
} from "./opening-load";
import { scrolled } from "./panes";
import { releaseHeldFootRoom } from "./ui/foot-room";
import { atomsOrder, atomsView, setAtomsOrder, setAtomsView, showSystemAtoms, type AtomsOrder, type AtomsViewMode } from "./prefs";
import {
  atomsBin,
  atomsOpen,
  atomsStoreHooks,
  changedWhileReading,
  chosenAtom,
  chosenId,
  deletedWhileEditing,
  lateFocusOrigin,
  markFrameInteracted,
  me,
  notice,
  opened,
  pendingFocusChosen,
  pendingFocusViewBtn,
  pendingOpenMode,
  place,
  seeking,
  tries,
  wasFrameInteracted,
  watchedFolderIds,
  way,
  type App,
  type AtomSeen,
  type OpenMode,
} from "./state";
import { VIEW_GONE } from "./common-words";
import { atomsWide } from "./ui/layout";
import { TOO_MANY_SORT_SENTENCE, movedElsewhere, said } from "./words";

/** Rest delay before Explorer asks the server for a frame while walking. */
export const WALK_REST_MS = 60;

/** Hook registered by `atoms-actions.ts` so remote-removal recovery prefers surviving multi-selected rows without circular imports. */
let selectionRecoveryHook: ((prevOrdered: readonly AtomSeen[], nextOrdered: readonly AtomSeen[]) => string | null) | null = null;
export function registerSelectionRecoveryHook(
  fn: (prevOrdered: readonly AtomSeen[], nextOrdered: readonly AtomSeen[]) => string | null,
): void {
  selectionRecoveryHook = fn;
}
/** Client-side sort cap (10 pages of 100 light items). */
export const SORT_CAP_ATOMS = 1_000;
const SORT_MAX_PAGES = 10;
const LIVE_REFRESH_MAX_PAGES = 5;
const FOLDER_CACHE_MAX = 64;
/** Live auto-reload limits for a reading frame: at most once per 2 s, and only within 10 s if uninteracted. */
const READ_RELOAD_MIN_GAP_MS = 2_000;
const READ_AUTO_RELOAD_WINDOW_MS = 10_000;

export { TOO_MANY_SORT_SENTENCE };

export interface FolderEntry {
  atoms: AtomSeen[];
  next: string | null;
  loading: boolean;
  loadingSort: boolean;
  loadingMore: boolean;
  moreError: string | null;
  failed: string | null;
  failedRetryable: boolean;
  failedStatus: number;
  tooManyForSort: boolean;
  pagesLoaded: number;
  /** Whether all pages up to SORT_CAP_ATOMS have been checked for non-name sorting. */
  sortLoaded: boolean;
  /** `watchSeq` snapshot when the current successful read started, or `-1` if started unwatched / never settled. */
  readAt: number;
}

export type ExplorerContentState =
  | { kind: "idle" }
  | { kind: "waiting"; atomId: string }
  | { kind: "app"; atomId: string; app: App }
  | { kind: "folder"; atom: AtomSeen }
  | { kind: "no-app"; atom: AtomSeen }
  | { kind: "unconsented"; atom: AtomSeen; app: App }
  | { kind: "failed"; atom: AtomSeen; message: string; mode?: OpenMode; caret?: "end"; app?: App };

/** Reactive version counter bumped whenever any entry in `folderMap` changes. */
export const foldersVersion = signal(0);
/** Set of folder IDs currently expanded in the Explorer tree. */
export const expandedIds = signal<Set<string>>(new Set());
/** Whether the Explorer tree pane is manually folded away (independent of narrow auto-fold). */
export const treeFolded = signal(false);
/** Whether the trailing Information panel (`Info`) was explicitly toggled by the user (`null` = auto: open by default in List when pane >= 68.75 rem / 1,100 px). */
export const infoChoice = signal<boolean | null>(null);
/** Whether the trailing Information panel (`Info`) is explicitly open (non-List views or user override). */
export const infoOpen = signal(false);
/** Whether the trailing preview/info panel is open in Columns view (open by default, toggled by ⓘ). */
export const columnsInfoOpen = signal(true);
/** Set of atom IDs for which the signed-in user currently holds an unsaved draft. */
export const draftIds = signal<Set<string>>(new Set());
/** Current right-pane state for Explorer / Open / PhoneRead. */
export const contentState = signal<ExplorerContentState>({ kind: "idle" });
/** Chosen atom ID currently being located across light pages (up to 10 pages on reload / direct link). */
export const searchingChosen = signal<string | null>(null);
/** Chosen atom ID whose lookup ended (found, missing, or failed) so place-focus never stalls forever. */
export const chosenSettled = signal<string | null>(null);
/** Incremented whenever the user picks a new sort order so views reset scroll to the top. */
export const orderChangeSeq = signal(0);
/** Moves the focus to the chosen row of a wide view, also where the view stands already. */
export function requestFocusChosenRow(): void {
  if (!atomsWide.value || atomsOpen.value || atomsBin.value) return;
  clearPendingFocus();
  requestFocusChosen();
}
/** Folder IDs currently running a stale-listing refresh (so a slow deleted choice shows Waiting instead of a red flash). */
export const staleRefreshingIds = signal<ReadonlySet<string>>(new Set());
/** Atom ID that was deleted remotely while the user is actively editing it (keep frame open so text can be copied). */
export { changedWhileReading, deletedWhileEditing, pendingFocusChosen, pendingFocusViewBtn };

/** Requests the mounted Atoms view to move keyboard focus to the chosen row once rendered. */
export function requestFocusChosen(): void {
  pendingFocusChosen.value = {};
}

/** Explicitly opens the trailing Information panel (used by the "Info" menu item). */
export function openInfoPanel(): void {
  if (atomsView.value === "columns" && !atomsOpen.value) {
    columnsInfoOpen.value = true;
  } else if (atomsView.value === "list" && !atomsOpen.value) {
    infoChoice.value = true;
    infoOpen.value = true;
  } else {
    infoOpen.value = true;
  }
}

/** True whenever the requested sort order is anything other than the store's native Name ascending order. */
export function needsClientSort(order: AtomsOrder): boolean {
  return !(order.by === "name" && order.dir === "asc");
}

/** True when a folder hit the 1,000-item client-sort ceiling AND the user's requested order is not Name ascending. */
export function showTooManySortNotice(entry: FolderEntry | null | undefined, order: AtomsOrder = atomsOrder.value): boolean {
  return Boolean(entry?.tooManyForSort && needsClientSort(order));
}

const folderMap = new Map<string, FolderEntry>();
const folderGen = new Map<string, number>();
const folderLoadPromises = new Map<string, { promise: Promise<void>; startedAt: number }>();
const folderMorePromises = new Map<string, Promise<void>>();
const pendingLiveRefresh = new Set<string>();
const leftWatchAt = new Map<string, number>();
const unwatchedRead = new Set<string>();
let watchSeq = 0;
let prevWatchedAtoms = new Set<string>();
let prevShownFolders = new Set<string>();
let prevInAtoms = false;
let leftAtoms = false;
let staleFlushQueued = false;
let storeGen = 0;
let draftsLoaded = false;
let draftsTimer: ReturnType<typeof setTimeout> | null = null;
let readReloadTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReadReloadAtom: AtomSeen | null = null;
let lastReadSwap: { atomId: string; at: number } | null = null;
let lastOpenedEditAtomId: string | null = null;

function bumpFolders(): void {
  foldersVersion.value++;
}

function isFrameFocused(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  return active !== null && active.tagName === "IFRAME" && active.classList.contains("app-frame");
}

/** Tracks when a person clicks or tabs into the embedded reading iframe (suppresses auto-reload swap). */
let blurWired = false;
function wireFrameInteractionListener(): void {
  if (blurWired || typeof window === "undefined") return;
  blurWired = true;
  const check = () => {
    if (isFrameFocused() && opened.value?.embedded === true && opened.value.mode === "read") {
      markFrameInteracted(true);
      notifyOpeningFrameInteracted();
    }
  };
  window.addEventListener("blur", () => {
    check();
    // Chromium may update `document.activeElement` to an OOPIF right after dispatching window blur.
    setTimeout(check, 0);
  });
  document.addEventListener("focusin", check);
}

function clearReadReloadTimer(): void {
  if (readReloadTimer !== null) {
    clearTimeout(readReloadTimer);
    readReloadTimer = null;
  }
  pendingReadReloadAtom = null;
}

/** Clears pending reading-reload timer (DI14: called on Atoms unmount). */
export function clearWalkTimers(): void {
  clearReadReloadTimer();
}

/** Prunes oldest inactive entries from `folderMap` beyond `FOLDER_CACHE_MAX`, preserving active `way` and `expandedIds`. */
function pruneFolderCache(): void {
  if (folderMap.size <= FOLDER_CACHE_MAX) return;
  const active = new Set<string>(expandedIds.value);
  for (const a of way.value) active.add(a.id);
  for (const key of folderMap.keys()) {
    if (folderMap.size <= FOLDER_CACHE_MAX) break;
    if (active.has(key)) continue;
    folderMap.delete(key);
    folderGen.delete(key);
    listedOf.delete(key);
    leftWatchAt.delete(key);
  }
}

function putFolderEntry(folderId: string, entry: FolderEntry): void {
  // Refresh Map insertion order for LRU eviction.
  folderMap.delete(folderId);
  folderMap.set(folderId, entry);
  pruneFolderCache();
  bumpFolders();
}

export function resetAtomsStore(): void {
  storeGen++;
  clearWalkTimers();
  lastReadSwap = null;
  if (draftsTimer !== null) {
    clearTimeout(draftsTimer);
    draftsTimer = null;
  }
  folderMap.clear();
  folderGen.clear();
  folderLoadPromises.clear();
  folderMorePromises.clear();
  pendingLiveRefresh.clear();
  leftWatchAt.clear();
  unwatchedRead.clear();
  watchSeq = 0;
  staleRefreshingIds.value = new Set();
  prevWatchedAtoms = new Set();
  prevShownFolders = new Set();
  prevInAtoms = isInAtomsView();
  leftAtoms = false;
  staleFlushQueued = false;
  locateTargetKey = null;
  expandedIds.value = new Set();
  watchedFolderIds.value = [];
  treeFolded.value = false;
  infoChoice.value = null;
  infoOpen.value = false;
  columnsInfoOpen.value = true;
  draftIds.value = new Set();
  draftsLoaded = false;
  lastOpenedEditAtomId = null;
  reopenNoticeText = null;
  reopenFailed = null;
  deletedWhileEditing.value = null;
  changedWhileReading.value = null;
  pendingFocusChosen.value = false;
  pendingFocusViewBtn.value = null;
  searchingChosen.value = null;
  chosenSettled.value = null;
  contentState.value = { kind: "idle" };
  cancelOpenings();
  bumpFolders();
}

onSignOutClean(resetAtomsStore);

/** H14: natural, case- and accent-folded name order (tie-breaking by raw name and id by code point) matching the store. */
export function compareByCodePoint(a: AtomSeen, b: AtomSeen): number {
  return compareNames(a.name, b.name) || compareCodePoints(a.id, b.id);
}

/** Sorts light rows in the shell by Name, Changed, or Kind (W7 listed-not-got always last on Changed), computing each sort key once. */
export function sortAtoms(
  atoms: readonly AtomSeen[],
  order: AtomsOrder,
  tooManyForSort: boolean,
  parent?: AtomSeen,
): AtomSeen[] {
  const keyed = atoms.map(atom => ({ atom, key: sortKey(atom.name), kind: order.by === "kind" ? kindLabelOf(atom, parent) : "" }));
  const cmpName = (x: (typeof keyed)[number], y: (typeof keyed)[number]) =>
    compareCodePoints(x.key, y.key) || compareCodePoints(x.atom.name, y.atom.name) || compareCodePoints(x.atom.id, y.atom.id);
  if (tooManyForSort || (order.by === "name" && order.dir === "asc")) {
    return keyed.sort(cmpName).map(e => e.atom);
  }
  const sign = order.dir === "desc" ? -1 : 1;
  if (order.by === "name") {
    return keyed.sort((x, y) => sign * cmpName(x, y)).map(e => e.atom);
  }
  if (order.by === "changed") {
    return keyed
      .sort((x, y) => {
        const aTime = x.atom.updated_at;
        const bTime = y.atom.updated_at;
        const aMissing = aTime === undefined;
        const bMissing = bTime === undefined;
        // W7: an atom that a person may list and not read has no time and always goes last.
        if (aMissing && bMissing) return cmpName(x, y);
        if (aMissing) return 1;
        if (bMissing) return -1;
        if (aTime !== bTime) return aTime < bTime ? -1 * sign : 1 * sign;
        return cmpName(x, y);
      })
      .map(e => e.atom);
  }
  return keyed
    .sort((x, y) => {
      if (x.kind !== y.kind) return (x.kind < y.kind ? -1 : 1) * sign;
      return cmpName(x, y);
    })
    .map(e => e.atom);
}

/** Returns the reactive folder entry for `folderId`, or undefined if never requested. */
export function getFolderEntry(folderId: string): FolderEntry | undefined {
  void foldersVersion.value;
  return folderMap.get(folderId);
}

/** Looks up any cached light atom by ID across loaded folders, first level, and `way`. */
export function findKnownAtom(id: string): AtomSeen | null {
  if (chosenAtom.value?.id === id) return chosenAtom.value;
  const onWay = way.value.find(a => a.id === id);
  if (onWay !== undefined) return onWay;
  const lv = levels.value;
  if (lv !== null) {
    if (lv.mine?.id === id) return lv.mine;
    const other = lv.others.find(a => a.id === id);
    if (other !== undefined) return other;
    const sys = lv.system.find(a => a.id === id);
    if (sys !== undefined) return sys;
  }
  for (const entry of folderMap.values()) {
    const hit = entry.atoms.find(a => a.id === id);
    if (hit !== undefined) return hit;
  }
  return null;
}

/** Returns the current folder's sorted list (or first-level entries when at root). */
export function currentFolderAtoms(): { folder: AtomSeen | null; atoms: AtomSeen[]; entry: FolderEntry | null } {
  void foldersVersion.value;
  const folder = way.value.at(-1) ?? null;
  if (folder === null) {
    const lv = levels.value;
    if (lv === null) return { folder: null, atoms: [], entry: null };
    const list: AtomSeen[] = [
      ...(lv.mine ? [lv.mine] : []),
      ...lv.others,
      ...(showSystemAtoms.value ? lv.system : []),
    ];
    return { folder: null, atoms: list, entry: null };
  }
  const entry = folderMap.get(folder.id) ?? null;
  if (entry === null) return { folder, atoms: [], entry: null };
  return {
    folder,
    atoms: sortAtoms(entry.atoms, atomsOrder.value, entry.tooManyForSort, folder),
    entry,
  };
}

/** Syncs `chosenAtom` whenever `chosenId` is restored from history or folders finish loading. */
export function syncChosenFromCache(): AtomSeen | null {
  const id = chosenId.value;
  if (id === null) {
    if (chosenAtom.value !== null) chosenAtom.value = null;
    return null;
  }
  const found = findKnownAtom(id);
  if (found !== null && chosenAtom.value !== found) {
    chosenAtom.value = found;
  }
  return chosenAtom.value;
}

let locateChosenSeq = 0;
let locateTargetKey: string | null = null;

/**
 * When `targetId` is chosen (e.g., restored from history on reload, or opened via direct link
 * `/atoms/<file>`) and lies past page 1 of `folderId`:
 * - Fetches `targetId` directly so Explorer can open its content immediately (or clears choice if gone).
 * - Pages `folderId` forward up to `SORT_MAX_PAGES` (10 pages / 1,000 items) until `targetId` is found
 *   so List/Columns/Tiles/Explorer select, scroll to, and focus the row (and Previous/Next work).
 * - Sets `searchingChosen` while locating so `useAtomsPlaceFocus` waits cleanly for the row.
 */
export async function ensureChosenInFolder(folderId: string, targetId: string): Promise<void> {
  if (targetId === folderId) return;
  const existing = folderMap.get(folderId);
  if (existing !== undefined && existing.atoms.some(a => a.id === targetId)) {
    syncChosenFromCache();
    return;
  }
  const key = `${folderId}:${targetId}`;
  if (locateTargetKey === key && searchingChosen.value === targetId) return;
  const mySeq = ++locateChosenSeq;
  locateTargetKey = key;
  const myStoreGen = storeGen;
  searchingChosen.value = targetId;
  if (chosenSettled.value === targetId) chosenSettled.value = null;

  // Fetch the chosen atom directly in parallel so Explorer shows it immediately without waiting for page N.
  const alreadyKnown = chosenAtom.value?.id === targetId;
  const directFetch =
    alreadyKnown
      ? Promise.resolve<AtomSeen | null | "error">(chosenAtom.value)
      : api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(targetId)}`, { passive: true }).then(res => {
          if (res.ok && res.data !== null) return res.data;
          if (res.status === 404 || res.status === 403) return null;
          return "error" as const;
        });

  void directFetch.then(got => {
    if (storeGen !== myStoreGen || chosenId.value !== targetId) return;
    if (got === null) {
      chosenId.value = null;
      chosenAtom.value = null;
      replaceStepState({ chosen: null });
      if (searchingChosen.value === targetId) searchingChosen.value = null;
      chosenSettled.value = targetId;
      return;
    }
    if (got === "error") {
      if (chosenId.value === targetId) chosenSettled.value = targetId;
      return;
    }
    chosenAtom.value = got;
    syncDocumentTitle();
    if (!alreadyKnown && (atomsOpen.value || (atomsWide.value && atomsView.value === "explorer"))) {
      scheduleExplorerContent(got, true);
    }
  });

  try {
    await ensureFolderLoaded(folderId);
    if (storeGen !== myStoreGen || locateChosenSeq !== mySeq || chosenId.value !== targetId) return;
    const direct = await directFetch;
    if (direct === null || storeGen !== myStoreGen || locateChosenSeq !== mySeq || chosenId.value !== targetId) return;

    while (storeGen === myStoreGen && locateChosenSeq === mySeq && chosenId.value === targetId) {
      const entry = folderMap.get(folderId);
      if (entry === undefined) break;
      if (entry.atoms.some(a => a.id === targetId)) {
        syncChosenFromCache();
        break;
      }
      if (entry.next === null || entry.pagesLoaded >= SORT_MAX_PAGES || entry.failed !== null || entry.moreError !== null) {
        break;
      }
      const prevPages = entry.pagesLoaded;
      const prevNext = entry.next;
      await loadMoreFolder(folderId);
      const after = folderMap.get(folderId);
      if (after === undefined || (after.pagesLoaded === prevPages && after.next === prevNext)) {
        break;
      }
    }
  } finally {
    if (locateChosenSeq === mySeq) {
      if (locateTargetKey === key) locateTargetKey = null;
      if (searchingChosen.value === targetId) searchingChosen.value = null;
      if (chosenId.value === targetId) chosenSettled.value = targetId;
    }
  }
}

type ChildrenPage = { atoms: AtomSeen[]; next: string | null; error?: string };

/** Builds the canonical light-listing URL for a folder's children (shared by Focus neighbours). */
export function childrenUrlOf(folderId: string, cursor: string | null = null): string {
  const base = `/api/v1/atoms/${encodeURIComponent(folderId)}/children?fields=light`;
  return cursor === null ? base : `${base}&after=${encodeURIComponent(cursor)}`;
}

function isStale(folderId: string, entry: FolderEntry): boolean {
  const markedAt = leftWatchAt.get(folderId);
  return markedAt !== undefined && entry.readAt < markedAt;
}

const BASE_ENTRY: FolderEntry = {
  atoms: [],
  next: null,
  loading: false,
  loadingSort: false,
  loadingMore: false,
  moreError: null,
  failed: null,
  failedRetryable: false,
  failedStatus: 0,
  tooManyForSort: false,
  pagesLoaded: 0,
  sortLoaded: false,
  readAt: -1,
};

function emptyFailedEntry(status: number, message: string, retryable: boolean, readAt = -1): FolderEntry {
  return { ...BASE_ENTRY, failed: message, failedRetryable: retryable, failedStatus: status, readAt };
}

function failFolder(folderId: string, status: number, err: string, readAt: number): void {
  const retryable = isRetryableStatus(status);
  if (!retryable) listedOf.delete(folderId);
  putFolderEntry(folderId, emptyFailedEntry(status, err, retryable, readAt));
}

/**
 * Loads page 1 (or up to 10 pages when sorting by Changed/Kind) of `folderId` using `?fields=light`.
 * Never fetches `doc` or `config` for any list. Awaits any already-running load for `folderId`.
 */
export function ensureFolderLoaded(folderId: string, force = false, keepShown = false): Promise<void> {
  const existing = folderMap.get(folderId);
  const needsSortAll = needsClientSort(atomsOrder.value);
  if (!force) {
    const running = folderLoadPromises.get(folderId)?.promise;
    if (running !== undefined) {
      if (!needsSortAll) return running;
      const startGen = storeGen;
      return running.then(() => {
        if (storeGen !== startGen) return;
        const after = folderMap.get(folderId);
        if (after === undefined || (after.failed === null && !after.sortLoaded && after.next !== null && !after.tooManyForSort)) {
          return ensureFolderLoaded(folderId, false);
        }
      });
    }
    if (existing !== undefined && existing.failed === null) {
      if (!needsSortAll || existing.sortLoaded || existing.next === null || existing.tooManyForSort) {
        return Promise.resolve();
      }
    }
  }
  const myStoreGen = storeGen;
  const myGen = (folderGen.get(folderId) ?? 0) + 1;
  folderGen.set(folderId, myGen);
  const isWatchedNow = sentWatchedAtoms.value === null || watchedAtomIds.value.has(folderId);
  const startedAt = ++watchSeq;
  if (!isWatchedNow) unwatchedRead.add(folderId);
  else unwatchedRead.delete(folderId);

  // Undo: the rows stay on the screen while the folder is asked again. A first load still running has none to keep.
  const keepRows = keepShown && existing !== undefined && existing.failed === null && (!existing.loading || existing.atoms.length > 0);
  const task = (async () => {
    const commit = (entry: FolderEntry) => {
      listedOf.set(folderId, entry.atoms);
      putFolderEntry(folderId, entry);
      syncChosenFromCache();
    };
    if (needsSortAll) {
      // Fetch up to 10 light pages sequentially, showing Waiting after 100 ms, then commit once.
      const baseEntry: FolderEntry = existing ?? { ...BASE_ENTRY, loading: true, loadingSort: true };
      putFolderEntry(folderId, { ...baseEntry, loadingSort: !keepRows, failed: null, failedRetryable: false, failedStatus: 0, moreError: null });

      const stepped = await stepPages(folderId, null, myStoreGen, myGen, new Set(), true);
      if (stepped === null) return;
      if (stepped.err !== null) {
        if (isRetryableStatus(stepped.status)) {
          putFolderEntry(folderId, { ...baseEntry, loading: false, loadingSort: false, failed: stepped.err, failedRetryable: true, failedStatus: stepped.status, readAt: startedAt });
        } else {
          failFolder(folderId, stepped.status, stepped.err, startedAt);
        }
        return;
      }
      commit({
        ...BASE_ENTRY,
        atoms: stepped.added,
        next: stepped.next,
        tooManyForSort: stepped.next !== null,
        pagesLoaded: stepped.pages,
        sortLoaded: true,
        readAt: startedAt,
      });
      return;
    }

    putFolderEntry(folderId, {
      ...BASE_ENTRY,
      atoms: existing?.atoms ?? [],
      next: existing?.next ?? null,
      loading: existing === undefined || (force && !keepRows),
      readAt: existing?.readAt ?? -1,
    });

    const stepped = await stepPages(folderId, null, myStoreGen, myGen, new Set());
    if (stepped === null) return;
    if (stepped.pages === 0 && stepped.err !== null) return failFolder(folderId, stepped.status, stepped.err, startedAt);
    commit({
      ...BASE_ENTRY,
      atoms: stepped.added,
      next: stepped.next,
      moreError: stepped.err,
      pagesLoaded: stepped.pages,
      sortLoaded: stepped.next === null,
      readAt: startedAt,
    });
  })().finally(() => {
    if (folderLoadPromises.get(folderId)?.promise === task) {
      folderLoadPromises.delete(folderId);
      drainPendingLiveRefresh(folderId, myStoreGen);
    }
  });

  folderLoadPromises.set(folderId, { promise: task, startedAt });
  return task;
}

function isFolderOpen(id: string): boolean {
  return way.peek().some(a => a.id === id) || expandedIds.peek().has(id);
}

async function stepPages(
  id: string,
  cursor: string | null,
  sg: number,
  fg: number,
  seen: Set<string>,
  all?: boolean,
): Promise<{ added: AtomSeen[]; next: string | null; pages: number; err: string | null; status: number } | null> {
  const open = isFolderOpen(id);
  const added: AtomSeen[] = [];
  let cur = cursor;
  let pages = 0;
  while (pages < SORT_MAX_PAGES) {
    const url: string = childrenUrlOf(id, cur);
    const res = await api<ChildrenPage>(url);
    if (storeGen !== sg || (folderGen.get(id) ?? 0) !== fg) return null;
    if (!res.ok || res.data === null) return { added, next: cur, pages, err: said(res.data?.error), status: res.status };
    pages++;
    for (const a of res.data.atoms) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        added.push(a);
      }
    }
    cur = res.data.next;
    if (cur === null || (all ? added.length >= SORT_CAP_ATOMS : added.length > 0 || (open && !isFolderOpen(id)))) break;
  }
  return { added, next: cur, pages, err: null, status: 200 };
}

/** Loads the next light page for `folderId` (called automatically on scroll near bottom or Load more). Awaits any running load first. */
export async function loadMoreFolder(folderId: string): Promise<void> {
  const runningLoad = folderLoadPromises.get(folderId)?.promise;
  if (runningLoad !== undefined) await runningLoad;
  const runningMore = folderMorePromises.get(folderId);
  if (runningMore !== undefined) return runningMore;

  const cur = folderMap.get(folderId);
  if (cur === undefined || cur.loading || cur.loadingSort || cur.loadingMore || cur.next === null) return;
  const cursor = cur.next;
  const myStoreGen = storeGen;
  const myGen = folderGen.get(folderId) ?? 0;
  const startedAt = ++watchSeq;

  const wasRetry = cur.moreError !== null;
  const task = (async () => {
    putFolderEntry(folderId, { ...cur, loadingMore: true });

    const stepped = await stepPages(folderId, cursor, myStoreGen, myGen, new Set(cur.atoms.map(a => a.id)));
    if (stepped === null) return;
    const latest = folderMap.get(folderId);
    if (latest === undefined) return;
    if (stepped.err !== null && !isRetryableStatus(stepped.status)) {
      const hadFocusInList =
        typeof document !== "undefined" &&
        document.activeElement?.closest(`[role="grid"], [role="listbox"], [role="tree"], .atoms-more, .tree-more-row, .tree-failed-row`) != null;
      announce(stepped.err);
      failFolder(folderId, stepped.status, stepped.err, startedAt);
      if (hadFocusInList) {
        requestAnimationFrame(() => {
          const ae = document.activeElement;
          if (ae !== null && ae !== document.body && ae !== document.documentElement) return;
          const target =
            document.querySelector<HTMLElement>(`.main [role="grid"], .main [role="listbox"], .main [role="tree"]`) ??
            document.querySelector<HTMLElement>("h1, .top-bar-title");
          target?.focus({ preventScroll: true });
        });
      }
      return;
    }
    if (wasRetry && stepped.err !== null) announce("Still didn't load.");
    if (stepped.pages === 0 && stepped.err !== null) {
      putFolderEntry(folderId, { ...latest, loadingMore: false, moreError: stepped.err });
      return;
    }
    const nextCursor = stepped.next;
    const moreError = stepped.err;
    const pagesAdded = stepped.pages;
    const merged = [...latest.atoms, ...stepped.added].sort(compareByCodePoint);
    if (cur.atoms.length === 0 && merged.length === 0 && nextCursor !== null && moreError === null) {
      announce("Still nothing to show. There may be more.");
    }
    // Never flag tooManyForSort when merely paging in native Name ascending order.
    const wantSort = needsClientSort(atomsOrder.value);
    const tooMany = wantSort ? latest.tooManyForSort || (merged.length >= SORT_CAP_ATOMS && nextCursor !== null) : false;
    listedOf.set(folderId, merged);
    putFolderEntry(folderId, {
      ...latest,
      atoms: merged,
      next: nextCursor,
      loadingMore: false,
      moreError,
      pagesLoaded: latest.pagesLoaded + pagesAdded,
      tooManyForSort: tooMany,
      sortLoaded: nextCursor === null || tooMany,
    });
    syncChosenFromCache();
  })().finally(() => {
    if (folderMorePromises.get(folderId) === task) {
      folderMorePromises.delete(folderId);
      drainPendingLiveRefresh(folderId, myStoreGen);
    }
  });

  folderMorePromises.set(folderId, task);
  return task;
}

/** Re-checks loaded folders when the user changes sort order (fetching up to 1,000 items for any order other than Name ascending). */
export function changeOrder(by: AtomsOrder["by"]): void {
  const cur = atomsOrder.value;
  let dir: AtomsOrder["dir"];
  if (cur.by === by) {
    dir = cur.dir === "asc" ? "desc" : "asc";
  } else {
    // Changed starts newest first; Name and Kind start ascending.
    dir = by === "changed" ? "desc" : "asc";
  }
  const nextOrder: AtomsOrder = { by, dir };
  orderChangeSeq.value++;
  void setAtomsOrder(nextOrder);
  if (needsClientSort(nextOrder)) {
    for (const id of shownFolderIds()) void ensureFolderLoaded(id);
  }
}

/** Switches the active wide/tablet view while keeping place, choice, expanded folders, and order intact. */
export function switchAtomsView(next: AtomsViewMode, opts?: { focusViewBtn?: boolean }): void {
  if (!atomsWide.value) return;
  releaseHeldFootRoom();
  if (atomsOpen.value) {
    // Leaving the Open surface when explicitly choosing another view restores the folder surface cleanly.
    atomsOpen.value = false;
    replaceStepState({ open: false, chosen: chosenId.value });
  }
  if (next !== "explorer") {
    clearReadReloadTimer();
    if (opened.value?.embedded === true) {
      notifyLeftEditFrame(opened.value.mode === "edit" ? opened.value.atom.id : null);
      closeOpened();
      changedWhileReading.value = null;
    }
  }
  if (opts?.focusViewBtn === true) {
    pendingFocusChosen.value = false;
    pendingFocusViewBtn.value = next;
  } else {
    pendingFocusViewBtn.value = null;
    lateFocusOrigin.current = typeof document !== "undefined" ? document.activeElement : null;
    requestFocusChosen();
  }
  void setAtomsView(next);
  syncDocumentTitle();
  if (next === "explorer") {
    treeFolded.value = false;
    const target = syncChosenFromCache() ?? way.value.at(-1) ?? null;
    if (target !== null) scheduleExplorerContent(target, false);
  }
}

/** Loads `GET /api/v1/me/drafts` once on entering Atoms (or refreshes after leaving an edit frame). */
export async function ensureDraftMarks(force = false): Promise<void> {
  if (me.value === null) return;
  if (!force && draftsLoaded) return;
  const myStoreGen = storeGen;
  const res = await api<{ drafts: Array<{ atom_id: string }> }>("/api/v1/me/drafts", { passive: true });
  if (storeGen !== myStoreGen) return;
  if (res.ok && res.data !== null && Array.isArray(res.data.drafts)) {
    draftsLoaded = true;
    draftIds.value = new Set(res.data.drafts.map(d => d.atom_id));
  }
}

/** Updates local draft mark for a single atom immediately when `/open` answers `draft`. */
export function markDraftState(atomId: string, hasDraft: boolean): void {
  const next = new Set(draftIds.value);
  if (hasDraft) next.add(atomId);
  else next.delete(atomId);
  if (next.size !== draftIds.value.size || (hasDraft && !draftIds.value.has(atomId)) || (!hasDraft && draftIds.value.has(atomId))) {
    draftIds.value = next;
  }
}

/** Refreshes draft marks once after leaving an editing frame (after the 1 s retiring flush window). */
export function notifyLeftEditFrame(atomId: string | null): void {
  const target = atomId ?? lastOpenedEditAtomId;
  lastOpenedEditAtomId = null;
  if (target === null) return;
  if (draftsTimer !== null) clearTimeout(draftsTimer);
  // Refresh right after retiring flush finishes so the tree shows or clears "Draft" accurately.
  draftsTimer = setTimeout(() => {
    draftsTimer = null;
    void ensureDraftMarks(true);
  }, RETIRE_MS + 150);
}

/**
 * LV7, LV10: when `sentWatchedAtoms` is `null` (before the first send, or if WebSocket never opens),
 * falls back to `computeWatch().atoms` so leaving and returning still refreshes kept folders.
 * Once a watch frame has been sent, intersects desired `computeWatch().atoms` with `sentWatchedAtoms`
 * so leaving/collapsing marks stale immediately while gaining waits until `{ watch }` is sent.
 */
const watchedAtomIds = computed<Set<string>>(() => {
  if (!isInAtomsView()) return new Set();
  const desired = new Set(computeWatch().atoms ?? []);
  const sent = sentWatchedAtoms.value;
  if (sent === null) return desired;
  const out = new Set<string>();
  for (const id of desired) {
    if (sent.has(id)) out.add(id);
  }
  return out;
});

effect(() => {
  chooseOpeningAtom(chosenId.value);
});

/**
 * SC1: a window that crosses a phone's width, either way, keeps the file that is read or edited.
 * Narrower, what Explorer shows beside its tree is what the phone reads; wide again, it stands in
 * Explorer beside its tree, unless it was opened as a step of its own, whose way back stays.
 */
function keepFileAcrossWidth(wide: boolean): void {
  const atom = chosenAtom.value;
  if (place.value !== "atoms" || seeking.value || atomsBin.value || atomsView.value !== "explorer") return;
  if (atom === null || atom.id !== chosenId.value || isFolder(atom) || isProtectedFolder(atom, way.value.at(-1))) return;
  if (!wide) {
    atomsOpen.value = true;
  } else if ((history.state as { open?: boolean } | null)?.open !== true) {
    atomsOpen.value = false;
  }
}

/** `atomsWide`, told in one change with the file kept across it, so that the open file is never out of view between. */
const wideForContent = signal(atomsWide.peek());
effect(() => {
  const wide = atomsWide.value;
  if (wide === wideForContent.peek()) return;
  untracked(() =>
    batch(() => {
      keepFileAcrossWidth(wide);
      wideForContent.value = wide;
    }),
  );
});

function isShowingContentView(): boolean {
  return (
    me.value !== null &&
    place.value === "atoms" &&
    !atomsBin.value &&
    !(opened.value !== null && opened.value.embedded !== true) &&
    (atomsOpen.value || (wideForContent.value && atomsView.value === "explorer"))
  );
}

effect(() => {
  setOpeningView(isShowingContentView());
});

/** Returns the focused folder and any expanded descendants reachable inside it (cached children only). */
export function visibleExpandedInFocus(focusId: string, expanded: ReadonlySet<string>): string[] {
  const out: string[] = [focusId];
  const seen = new Set<string>(out);
  for (let i = 0; i < out.length; i++) {
    const id = out[i]!;
    if (i > 0 && !expanded.has(id)) continue;
    const entry = folderMap.get(id);
    if (entry === undefined || !Array.isArray(entry.atoms)) continue;
    for (const atom of entry.atoms) {
      if (isFolder(atom) && expanded.has(atom.id) && !seen.has(atom.id)) {
        seen.add(atom.id);
        out.push(atom.id);
      }
    }
  }
  return out;
}

effect(() => {
  const inExplorer = atomsWide.value && atomsView.value === "explorer" && !atomsOpen.value;
  const focused = focusShown.value ? focusedAtomOn(way.value) : null;
  let next: string[];
  if (inExplorer) {
    if (focused !== null) {
      void foldersVersion.value;
      next = visibleExpandedInFocus(focused.id, expandedIds.value);
    } else {
      next = [...expandedIds.value];
    }
  } else {
    next = [];
  }
  const prev = watchedFolderIds.value;
  if (prev.length !== next.length || prev.some((id, i) => id !== next[i])) {
    watchedFolderIds.value = next;
  }
});

function isInAtomsView(): boolean {
  return place.value === "atoms" && !atomsBin.value && !(opened.value !== null && opened.value.embedded !== true);
}

/**
 * LV7: returns the folders currently shown in the active Atoms view, with the folder one stands
 * in first. List, Tiles, Phone, and Open return only the folder one stands in (never hidden
 * expanded Explorer folders). In Focus, folders above or outside the focused subtree are omitted.
 */
export function shownFolderIds(): string[] {
  if (me.value === null || seeking.value || !isInAtomsView()) return [];
  const last = way.value.at(-1);
  const standingId = last !== undefined && isFolder(last) ? last.id : null;
  const focused = focusShown.value ? focusedAtomOn(way.value) : null;
  const focusIdx = focused !== null ? way.value.findIndex(a => a.id === focused.id) : -1;
  const mineId = mineOnly.value ? (levels.value?.mine?.id ?? null) : null;
  if (!atomsWide.value || atomsOpen.value || atomsView.value === "list" || atomsView.value === "tiles") {
    if (standingId !== null) return [standingId];
    return mineId !== null ? [mineId] : [];
  }
  if (atomsView.value === "columns") {
    const out: string[] = [];
    if (standingId !== null) out.push(standingId);
    const colWay = focusIdx >= 0 ? way.value.slice(focusIdx) : way.value;
    for (const atom of colWay) {
      if (isFolder(atom) && !out.includes(atom.id)) out.push(atom.id);
    }
    return out;
  }
  if (focused !== null) {
    const visible = visibleExpandedInFocus(focused.id, expandedIds.value);
    const out: string[] = [];
    if (standingId !== null && visible.includes(standingId)) out.push(standingId);
    for (const id of visible) {
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }
  // Explorer: expanded folders in the tree (+ mine root when mineOnly).
  const expanded = expandedIds.value;
  const out: string[] = [];
  if (standingId !== null && (standingId === mineId || expanded.has(standingId))) out.push(standingId);
  if (mineId !== null && !out.includes(mineId)) out.push(mineId);
  for (const id of expanded) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function hasKeptListing(entry: FolderEntry): boolean {
  return entry.pagesLoaded > 0 || entry.atoms.length > 0;
}

function isGoneStatus(status: number): boolean {
  return status === 403 || status === 404;
}

function markUnwatchedCachedFolders(watched: Set<string>, shownSet: Set<string>): void {
  for (const [id, entry] of folderMap.entries()) {
    if (watched.has(id)) continue;
    const shown = shownSet.has(id);
    if (!shown) unwatchedRead.delete(id);
    if (shown && unwatchedRead.has(id)) continue;
    if ((entry.failed === null && hasKeptListing(entry)) || isGoneStatus(entry.failedStatus) || folderLoadPromises.has(id)) {
      leftWatchAt.set(id, ++watchSeq);
    }
  }
}

// `session.ts` loads `live-sync.ts` for signed-in users and retries on `online`/reconnect;
// stay quiet if the chunk fails so folder refreshes below still run.
function refreshWayLazy(who: string): void {
  void import("./live-sync").then(m => m.refreshWay(who), () => undefined);
}

function flushStaleFolders(): void {
  staleFlushQueued = false;
  if (me.value === null || seeking.value) return;

  const watched = watchedAtomIds.value;
  const inAtoms = isInAtomsView();
  const shownList = shownFolderIds();
  const shownSet = new Set(shownList);

  if (prevInAtoms && !inAtoms) leftAtoms = true;
  const returnedToAtoms = inAtoms && leftAtoms;
  if (returnedToAtoms) leftAtoms = false;

  const last = way.value.at(-1);
  const standingId = last !== undefined && isFolder(last) ? last.id : null;
  const standingEntry = standingId !== null ? folderMap.get(standingId) : undefined;
  const standingBecameShown = standingId !== null && shownSet.has(standingId) && !prevShownFolders.has(standingId);
  const standingBecameWatched = standingId !== null && watched.has(standingId) && !prevWatchedAtoms.has(standingId);

  if (
    inAtoms &&
    (returnedToAtoms ||
      (standingId !== null &&
        standingEntry !== undefined &&
        isStale(standingId, standingEntry) &&
        (standingBecameShown || standingBecameWatched)))
  ) {
    const who = me.value.id;
    if (way.value.length > 0) refreshWayLazy(who);
  }

  for (const id of shownList) {
    const entry = folderMap.get(id);
    if (entry === undefined || !Array.isArray(entry.atoms)) continue;
    if (entry.failed !== null && !isGoneStatus(entry.failedStatus)) continue;
    const markedAt = leftWatchAt.get(id);
    const becameShown = !prevShownFolders.has(id);
    const becameWatched = watched.has(id) && !prevWatchedAtoms.has(id);
    const staleTrigger = markedAt !== undefined && (becameShown || becameWatched);
    const catchUpTrigger = becameWatched && unwatchedRead.has(id);
    if (!staleTrigger && !catchUpTrigger) continue;
    if (catchUpTrigger) unwatchedRead.delete(id);

    const running = folderLoadPromises.get(id);
    if (running !== undefined) {
      if (catchUpTrigger || (markedAt !== undefined && running.startedAt < markedAt)) {
        pendingLiveRefresh.add(id);
      }
    } else if (catchUpTrigger || (markedAt !== undefined && entry.readAt < markedAt)) {
      if (needsClientSort(atomsOrder.value) && !entry.sortLoaded && entry.next !== null && !entry.tooManyForSort) {
        void ensureFolderLoaded(id);
      } else {
        scheduleFolderLiveRefresh(id, true);
      }
    }
  }

  for (const id of [...pendingLiveRefresh]) {
    if (!folderLoadPromises.has(id) && !folderMorePromises.has(id)) {
      drainPendingLiveRefresh(id, storeGen);
    }
  }

  prevWatchedAtoms = new Set(watched);
  prevShownFolders = shownSet;
  prevInAtoms = inAtoms;
}

function scheduleStaleFlush(): void {
  if (staleFlushQueued) return;
  staleFlushQueued = true;
  queueMicrotask(flushStaleFolders);
}

// LV7: single unwatched-cached rule — mark any kept folder outside `computeWatch()`'s real post-32-cut
// set synchronously, and on the next microtask quietly refresh any marked folder that is now shown.
effect(() => {
  const watched = watchedAtomIds.value;
  void place.value;
  void opened.value;
  void atomsBin.value;
  void atomsOpen.value;
  void atomsWide.value;
  void atomsView.value;
  void way.value;
  void focusShown.value;
  void expandedIds.value;
  void levels.value;
  void seeking.value;
  void me.value;
  markUnwatchedCachedFolders(watched, new Set(shownFolderIds()));
  scheduleStaleFlush();
});

/** Expands all folders along `path` so Explorer tree always shows the current place. */
export function expandWayFolders(path: readonly AtomSeen[]): void {
  if (path.length === 0) return;
  let changed = false;
  const next = new Set(expandedIds.value);
  for (const atom of path) {
    if (isFolder(atom) && !next.has(atom.id)) {
      next.add(atom.id);
      changed = true;
    }
  }
  if (changed) {
    expandedIds.value = next;
  }
}

/** Toggles a folder's expanded state in the Explorer tree and loads its light children when opened. */
export function toggleFolderExpanded(folderId: string, force?: boolean): void {
  const next = new Set(expandedIds.value);
  const wasOpen = next.has(folderId);
  const open = force ?? !wasOpen;
  if (open) {
    next.add(folderId);
    expandedIds.value = next;
    void ensureFolderLoaded(folderId);
  } else {
    next.delete(folderId);
    expandedIds.value = next;
  }
}

/** Navigates into a folder (updating the URL place to `/atoms/<id>`). */
export function enterFolder(folder: AtomSeen, parentPath?: readonly AtomSeen[], focus = false): void {
  marked.value = null;
  const own = me.value?.directory ?? null;
  const base = parentPath ?? way.value;
  const nextWay =
    own !== null && folder.id === own
      ? [folder]
      : base.some(a => a.id === folder.id)
        ? base.slice(0, base.findIndex(a => a.id === folder.id) + 1)
        : [...base, folder];
  go({ place: "atoms", id: folder.id }, { chosen: null, open: false }, focus, focus ? "down" : null, scrolled(), () => {
    if (opened.value?.embedded === true) {
      notifyLeftEditFrame(opened.value.mode === "edit" ? opened.value.atom.id : null);
      closeOpened();
    }
    batch(() => {
      expandWayFolders(nextWay);
      chosenId.value = null;
      chosenAtom.value = null;
      atomsOpen.value = false;
      way.value = nextWay;
      if (atomsWide.value && atomsView.value !== "columns") {
        requestFocusChosen();
      }
    });
    chooseOpeningAtom(null);
    showNonFileOpening(folder, "folder");
    void ensureFolderLoaded(folder.id);
  });
}

/** Selects an atom inside the current folder without pushing a history step (updates place path via replace when crossing folders so reload keeps choice). */
export function selectAtom(
  atom: AtomSeen,
  opts?: { immediate?: boolean; parentFolder?: AtomSeen; parentPath?: readonly AtomSeen[]; push?: boolean },
): void {
  reopenFailed = null;
  marked.value = null;
  if (deletedWhileEditing.value !== null && deletedWhileEditing.value !== atom.id) {
    deletedWhileEditing.value = null;
  }
  const prevEditId = opened.value?.embedded === true && opened.value.mode === "edit" && opened.value.atom.id !== atom.id ? opened.value.atom.id : null;
  if (prevEditId !== null) notifyLeftEditFrame(prevEditId);

  const prevChosenId = chosenId.value;
  if (prevChosenId !== atom.id && chosenSettled.value !== null) chosenSettled.value = null;
  const onOwnFileAddress =
    prevChosenId !== null &&
    prevChosenId !== atom.id &&
    typeof location !== "undefined" &&
    location.pathname === addressOf({ place: "atoms", id: prevChosenId });

  if (opts?.push === true) {
    const parentEnd = opts.parentPath?.at(-1)?.id ?? way.value.at(-1)?.id ?? null;
    go(
      { place: "atoms", id: parentEnd },
      { chosen: atom.id, open: false },
      false,
      null,
      scrolled(),
      () => {
        if (opts.parentPath !== undefined && way.value.at(-1)?.id !== parentEnd) {
          way.value = [...opts.parentPath];
        }
        clearReopenNotice(prevChosenId === atom.id);
        chosenId.value = atom.id;
        chosenAtom.value = atom;
        chooseOpeningAtom(atom.id);
        syncDocumentTitle();
        if (isShowingContentView()) {
          scheduleExplorerContent(atom, opts.immediate === true);
        }
      },
      true,
    );
    return;
  }

  // If selecting inside a different folder in the Explorer tree, update `way` AND replace location.pathname
  // (never push) so a browser reload restores the exact folder and chosen atom.
  if (opts?.parentPath !== undefined) {
    const curEnd = way.value.at(-1)?.id ?? null;
    const nextEnd = opts.parentPath.at(-1)?.id ?? null;
    if (curEnd !== nextEnd) {
      way.value = [...opts.parentPath];
      replacePath(addressOf({ place: "atoms", id: onOwnFileAddress ? atom.id : nextEnd }));
    } else if (onOwnFileAddress) {
      replacePath(addressOf({ place: "atoms", id: atom.id }));
    }
  } else if (onOwnFileAddress) {
    // Direct file link (`/atoms/<fileId>`): Previous/Next replaces the address with the neighbour's own URL
    // without pushing a Back step, so reload and URL copy match the file shown.
    replacePath(addressOf({ place: "atoms", id: atom.id }));
  }
  clearReopenNotice(prevChosenId === atom.id);
  chosenId.value = atom.id;
  chosenAtom.value = atom;
  chooseOpeningAtom(atom.id);
  replaceStepState({ chosen: atom.id, app: undefined });
  syncDocumentTitle();

  if (isShowingContentView()) {
    scheduleExplorerContent(atom, opts?.immediate === true);
  }
}

/**
 * Opens `atom`:
 * - Folders enter the folder.
 * - Files open in the Open reading surface (same surface as Explorer with the tree put away;
 *   on Phone, the reading screen with Previous/Edit/Next at the bottom), pushing a history step
 *   so Back returns directly to the folder.
 */
export function openAtom(atom: AtomSeen, parentPath?: readonly AtomSeen[]): void {
  if (isFolder(atom)) {
    enterFolder(atom, parentPath, !atomsWide.value);
    return;
  }
  if (atomsOpen.value && chosenId.value === atom.id) return;
  const prevEditId = opened.value?.embedded === true && opened.value.mode === "edit" && opened.value.atom.id !== atom.id ? opened.value.atom.id : null;
  if (prevEditId !== null) notifyLeftEditFrame(prevEditId);

  go(here(), { chosen: atom.id, open: true }, true, atomsWide.value ? null : "down", scrolled(), () => {
    chosenId.value = atom.id;
    chosenAtom.value = atom;
    atomsOpen.value = true;
    chooseOpeningAtom(atom.id);
  });
}

/** Closes the Open surface, returning to the folder via Back (or replacing state if landed directly on a file link). */
export function leaveOpenSurface(): void {
  const prevEditId = opened.value?.embedded === true && opened.value.mode === "edit" ? opened.value.atom.id : null;
  if (prevEditId !== null) notifyLeftEditFrame(prevEditId);
  clearReadReloadTimer();
  changedWhileReading.value = null;
  requestFocusChosen();
  const st = (history.state ?? {}) as { open?: boolean; from?: string };
  if (st.open === true) {
    closeStep();
    return;
  }
  // Landed directly via `/atoms/<fileId>` link: go cleanly to the parent folder with the file still chosen.
  atomsOpen.value = false;
  closeOpened();
  const folder = way.value.at(-1) ?? null;
  go({ place: "atoms", id: folder?.id ?? null }, { chosen: chosenId.value, open: false }, true, atomsWide.value ? null : "up");
}

/** Opens the chosen atom in Explorer right pane (or switches mode to Edit/Read). */
export async function openContentMode(atom: AtomSeen, mode: OpenMode, explicitApp?: App, consent?: string, initialCaret?: "end"): Promise<string | null> {
  wireFrameInteractionListener();
  clearReadReloadTimer();
  changedWhileReading.value = null;
  if (mode === "read" && opened.value?.embedded === true && opened.value.mode === "edit") {
    notifyLeftEditFrame(opened.value.atom.id);
  }
  return requestExplicitOpening(atom, mode, explicitApp, consent, initialCaret);
}

/**
 * Schedules opening `atom` in Explorer's right pane after a 60 ms rest debounce
 * (or immediately on Enter/Open/direct link). Folders and unreadable/no-app atoms never call `/open`.
 */
export function scheduleExplorerContent(atom: AtomSeen, immediate: boolean): void {
  if (reopenFailed !== null && reopenFailed.atomId === atom.id && reopenFailed.visit === currentVisit()) return;
  wireFrameInteractionListener();

  if (isFolder(atom) || isProtectedFolder(atom, way.value.at(-1))) {
    clearReadReloadTimer();
    changedWhileReading.value = null;
    showNonFileOpening(atom, "folder");
    return;
  }
  if (!readable(atom)) {
    clearReadReloadTimer();
    changedWhileReading.value = null;
    showNonFileOpening(atom, "no-app");
    return;
  }
  const pending = pendingOpenMode.value;
  if (pending !== null && pending.id === atom.id) {
    pendingOpenMode.value = null;
    if (pending.mode === "edit") requestFocusEditFrame(atom.id, pending.origin);
    void openContentMode(atom, pending.mode, pending.app, undefined, pending.caret);
    return;
  }
  changedWhileReading.value = null;
  requestWalkOpening(atom, immediate);
}

/** Replays a failed opening in the mode it was asked for (keeping edit/caret across retries). */
export function retryFailedContent(atom: AtomSeen): void {
  const cur = contentState.value;
  if (cur.kind === "failed" && cur.atom.id === atom.id && cur.mode === "edit") {
    requestFocusEditFrame(atom.id);
    void openContentMode(atom, "edit", cur.app, undefined, cur.caret);
    return;
  }
  scheduleExplorerContent(atom, true);
}

/** Returns adjacent siblings of `chosenId` in the current folder for Previous / Next controls. */
export function siblingNavOf(list: readonly AtomSeen[]): { prev: AtomSeen | null; next: AtomSeen | null; index: number } {
  const id = chosenId.value;
  if (id === null || list.length === 0) return { prev: null, next: null, index: -1 };
  const idx = list.findIndex(a => a.id === id);
  if (idx === -1) return { prev: null, next: null, index: -1 };
  return {
    prev: idx > 0 ? list[idx - 1]! : null,
    next: idx < list.length - 1 ? list[idx + 1]! : null,
    index: idx,
  };
}

// ---- Live watch & local MK9 change synchronization ----

/** Finds the next surviving neighbour in `nextOrdered` after `goneId`'s previous position, else previous surviving neighbour. */
function neighbourAfterRemoval(prevOrdered: readonly AtomSeen[], nextOrdered: readonly AtomSeen[], goneId: string): AtomSeen | null {
  const oldIdx = prevOrdered.findIndex(a => a.id === goneId);
  if (oldIdx === -1) return null;
  for (let i = oldIdx + 1; i < prevOrdered.length; i++) {
    const cand = nextOrdered.find(a => a.id === prevOrdered[i]!.id);
    if (cand !== undefined) return cand;
  }
  for (let i = oldIdx - 1; i >= 0; i--) {
    const cand = nextOrdered.find(a => a.id === prevOrdered[i]!.id);
    if (cand !== undefined) return cand;
  }
  return nextOrdered.length > 0 ? nextOrdered[Math.min(oldIdx, nextOrdered.length - 1)]! : null;
}

/**
 * Live reading reload: when the atom currently shown for reading receives a new revision,
 * re-open it in the spare frame and swap once ready (at most once every 2 s) if uninteracted
 * and shown <= 10 s; otherwise show a calm "This file has changed" + "Show" notice in the bar.
 * Never runs while editing (FL15 conflict recovery handles that).
 */
export function handleReadRevisionUpdate(freshAtom: AtomSeen, confirmedSelfChange = false): void {
  const cur = opened.value;
  if (cur === null || cur.embedded !== true || cur.mode !== "read" || cur.atom.id !== freshAtom.id) return;
  const revChanged = cur.frameRevision !== undefined && freshAtom.revision !== undefined && freshAtom.revision !== cur.frameRevision;
  const timeChanged =
    cur.frameUpdatedAt !== undefined && freshAtom.updated_at !== undefined && freshAtom.updated_at !== cur.frameUpdatedAt;
  const lightSelfChanged = confirmedSelfChange && cur.frameRevision === undefined;
  if (!revChanged && !timeChanged && !lightSelfChanged) return;

  if (chosenAtom.value?.id === freshAtom.id) {
    chosenAtom.value = { ...chosenAtom.value, ...freshAtom };
  }

  if (isFrameFocused()) {
    markFrameInteracted(true);
    notifyOpeningFrameInteracted();
  }
  const openedAt = cur.openedAt ?? Date.now();
  const shownForMs = Date.now() - openedAt;
  if (wasFrameInteracted() || shownForMs > READ_AUTO_RELOAD_WINDOW_MS) {
    clearReadReloadTimer();
    changedWhileReading.value = freshAtom.id;
    return;
  }

  const runSwap = async (target: AtomSeen) => {
    const stillCur = opened.value;
    if (stillCur === null || stillCur.embedded !== true || stillCur.mode !== "read" || stillCur.atom.id !== target.id) return;
    if (isFrameFocused()) {
      markFrameInteracted(true);
      notifyOpeningFrameInteracted();
    }
    if (wasFrameInteracted() || Date.now() - (stillCur.openedAt ?? openedAt) > READ_AUTO_RELOAD_WINDOW_MS) {
      changedWhileReading.value = target.id;
      return;
    }
    const myStoreGen = storeGen;
    lastReadSwap = { atomId: target.id, at: Date.now() };
    const ok = await requestLiveReloadOpening(
      stillCur.app,
      target,
      stillCur.openedAt ?? openedAt,
      () =>
        storeGen === myStoreGen &&
        opened.value?.embedded === true &&
        opened.value.mode === "read" &&
        opened.value.atom.id === target.id &&
        !wasFrameInteracted(),
    );
    if (storeGen !== myStoreGen) return;
    if (ok && opened.value?.atom.id === target.id) {
      changedWhileReading.value = null;
    }
  };

  const now = Date.now();
  const elapsed = lastReadSwap !== null && lastReadSwap.atomId === freshAtom.id ? now - lastReadSwap.at : READ_RELOAD_MIN_GAP_MS;
  if (elapsed >= READ_RELOAD_MIN_GAP_MS && readReloadTimer === null) {
    void runSwap(freshAtom);
  } else {
    pendingReadReloadAtom = freshAtom;
    if (readReloadTimer === null) {
      const wait = Math.max(0, READ_RELOAD_MIN_GAP_MS - elapsed);
      const myStoreGen = storeGen;
      readReloadTimer = setTimeout(() => {
        readReloadTimer = null;
        const target = pendingReadReloadAtom;
        pendingReadReloadAtom = null;
        if (storeGen !== myStoreGen || target === null) return;
        void runSwap(target);
      }, wait);
    }
  }
}

let reopenNoticeText: string | null = null;
let reopenFailed: { atomId: string; visit: number } | null = null;

function clearReopenNotice(onlyFailure = false): void {
  if (reopenNoticeText !== null && notice.value?.text === reopenNoticeText && (!onlyFailure || notice.value.tone === "failure")) {
    reopenNoticeText = null;
    notice.value = null;
  }
}

function focusAtomsFallback(): void {
  if (atomsWide.value && !atomsOpen.value && !atomsBin.value && opened.value?.embedded !== false) {
    requestFocusChosenRow();
  } else {
    focusViewTitle();
  }
}

// Wire the single opening owner's pane and draft notifications into `atoms-store.ts`.
registerOpeningStoreHooks({
  onEditFrameEnded: atomId => notifyLeftEditFrame(atomId),
  onClearStepApp: () => {
    replaceStepState({ app: undefined });
  },
  onReopenFailed: (message, retry, failedAtomId) => {
    reopenNoticeText = message;
    if (message === VIEW_GONE) {
      reopenFailed = null;
      // UX5, LV7: show the calm notice and step to the standing folder at once, then re-check
      // that folder quietly so a gone standing folder still steps up to the nearest surviving one.
      const who = me.value?.id ?? null;
      const visit = currentVisit();
      const curWay = way.value;
      const expectedTailId = curWay.at(-1)?.id ?? null;
      const parent = curWay.at(-1);
      const nextWay = curWay.length > 0 ? curWay : levels.value?.mine ? [levels.value.mine] : [];
      const targetId = parent?.id ?? (mineOnly.value ? (levels.value?.mine?.id ?? null) : null);
      if (notice.value?.text !== message || notice.value.tone !== "info" || notice.value.action !== undefined) {
        notice.value = { text: message, tone: "info" };
      }
      void import("./address-routes").then(m => {
        if (who === null || me.value?.id !== who || currentVisit() !== visit || (way.value.at(-1)?.id ?? null) !== expectedTailId) return;
        const gone = failedAtomId !== undefined ? [addressOf({ place: "atoms", id: failedAtomId })] : [];
        m.stepUpFromGone({ place: "atoms", id: targetId }, gone, message, nextWay);
        if (targetId !== null) {
          void import("./live-sync").then(
            l => {
              if (me.value?.id === who) l.rememberPendingWayRetry(targetId, true);
            },
            () => undefined,
          );
        }
      });
      return;
    }
    if (failedAtomId !== undefined && (opened.value === null || opened.value.atom.id !== failedAtomId)) {
      reopenFailed = { atomId: failedAtomId, visit: currentVisit() };
    }
    notice.value = {
      text: message,
      tone: "failure",
      ...(retry !== undefined
        ? {
            action: {
              label: "Try again",
              onClick: () => {
                reopenFailed = null;
                retry();
              },
            },
          }
        : {}),
    };
    focusAtomsFallback();
  },
  onReopenNotice: message => {
    reopenNoticeText = message;
    notice.value = { text: message, tone: "info" };
    focusAtomsFallback();
  },
  onRefused: () => {
    focusAtomsFallback();
  },
  onFallbackOpen: (atom, keepReopenNotice) => {
    const curWay = way.value;
    if (curWay.length > 1 && curWay.at(-1)?.id === atom.id) {
      way.value = curWay.slice(0, -1);
    }
    const openSurface = !isShowingContentView();
    replaceStepState({ app: undefined, chosen: atom.id, ...(openSurface ? { open: true } : {}) });
    chosenId.value = atom.id;
    chosenAtom.value = atom;
    if (openSurface) atomsOpen.value = true;
    else requestFocusChosenRow();
    chooseOpeningAtom(atom.id);
    setOpeningView(true);
    requestWalkOpening(atom, true, keepReopenNotice);
  },
  onOpened: (atom, mode, keepReopenNotice) => {
    reopenFailed = null;
    if (!keepReopenNotice) clearReopenNotice(true);
    if (mode === "edit") lastOpenedEditAtomId = atom.id;
    if (opened.value?.atom.id === atom.id) {
      markDraftState(atom.id, opened.value.draft !== null && opened.value.draft !== undefined);
    }
  },
  onPane: (pane, atoms, apps) => {
    const k = pane.kind;
    if (k === "idle") { contentState.value = { kind: "idle" }; return; }
    if (k === "waiting") { contentState.value = { kind: "waiting", atomId: pane.atomId }; return; }
    if (k === "app") {
      const app = apps.get(pane.appId) ?? (opened.value?.app.id === pane.appId ? opened.value.app : undefined);
      if (app) contentState.value = { kind: "app", atomId: pane.atomId, app };
      return;
    }
    const atom = atoms.get(pane.atomId) ?? findKnownAtom(pane.atomId);
    if (!atom) return;
    if (k === "unconsented") {
      const app = apps.get(pane.appId);
      if (app) contentState.value = { kind: "unconsented", atom, app };
    } else if (k === "failed") {
      const app =
        pane.appId !== undefined
          ? (apps.get(pane.appId) ?? (opened.value?.app.id === pane.appId ? opened.value.app : undefined))
          : undefined;
      contentState.value = {
        kind: "failed",
        atom,
        message: pane.message,
        ...(pane.mode !== undefined ? { mode: pane.mode } : {}),
        ...(pane.caret !== undefined ? { caret: pane.caret } : {}),
        ...(app !== undefined ? { app } : {}),
      };
    } else {
      contentState.value = { kind: k, atom };
    }
  },
});

// Wire lazy hooks from `live-sync-apps.ts` into `atoms-store.ts` without eager imports in Home (SH4).
atomsStoreHooks.onReadRevision = freshAtom => handleReadRevisionUpdate(freshAtom, true);
atomsStoreHooks.onEmbeddedGone = atom => {
  clearReadReloadTimer();
  const parentId = atom.parent_id ?? way.value.at(-1)?.id ?? null;
  if (parentId !== null && folderMap.has(parentId)) {
    void ensureFolderLoaded(parentId, true);
  }
  if (chosenId.value === atom.id) {
    showNonFileOpening(atom, "no-app");
  }
};
atomsStoreHooks.onEmbeddedAppRevoked = (freshAtom, message) => {
  clearReadReloadTimer();
  notice.value = { text: message, tone: "info" };
  if (chosenId.value === freshAtom.id) {
    scheduleExplorerContent(freshAtom, true);
  }
};

/**
 * Watch while live: refreshes affected cached folders passively without moving choice or scroll.
 * Caps native live refreshes at `LIVE_REFRESH_MAX_PAGES` (reading further when a row from the first
 * pages leaves them, and keeping `next` non-null when anything loaded is still missing), preserving
 * loaded tail pages beyond the refreshed head so choice & scroll never jump or disappear,
 * refreshes only active folders on `reset` (pruning stale inactive cache entries), verifies whether
 * a missing choice is genuinely gone before moving to its neighbour, and never closes an active
 * editing frame if its atom is deleted elsewhere (showing a copy-your-text notice instead).
 */
function isFolderShown(folderId: string): boolean {
  return shownFolderIds().includes(folderId);
}

function drainPendingLiveRefresh(folderId: string, expectedStoreGen: number): void {
  if (!pendingLiveRefresh.has(folderId)) return;
  if (folderLoadPromises.has(folderId) || folderMorePromises.has(folderId)) return;
  if (seeking.value) return;
  pendingLiveRefresh.delete(folderId);
  if (storeGen !== expectedStoreGen || me.value === null || !isFolderShown(folderId)) return;
  const entry = folderMap.get(folderId);
  if (entry === undefined || entry.failed !== null) return;
  scheduleFolderLiveRefresh(folderId, isStale(folderId, entry));
}

function scheduleFolderLiveRefresh(folderId: string, fromStale = false): void {
  scheduleRefresh(`atoms-folder:${folderId}`, async () => {
    const myStoreGen = storeGen;
    const prev = folderMap.get(folderId);
    if (prev === undefined) return;
    if (prev.loading || prev.loadingSort || prev.loadingMore || folderLoadPromises.has(folderId) || folderMorePromises.has(folderId)) {
      if (isFolderShown(folderId)) pendingLiveRefresh.add(folderId);
      return;
    }
    const staleAtStart = fromStale || isStale(folderId, prev);
    const isWatchedNow = sentWatchedAtoms.value === null || watchedAtomIds.value.has(folderId);
    const startedAt = ++watchSeq;
    if (!isWatchedNow) unwatchedRead.add(folderId);
    else unwatchedRead.delete(folderId);
    if (staleAtStart) {
      const next = new Set(staleRefreshingIds.value);
      next.add(folderId);
      staleRefreshingIds.value = next;
    }
    try {
      const wantSort = needsClientSort(atomsOrder.value);
      // Sorted folders allow growing up to SORT_MAX_PAGES (10); native folders cap live refresh at LIVE_REFRESH_MAX_PAGES (5).
      const targetPages = wantSort
        ? SORT_MAX_PAGES
        : Math.max(1, Math.min(LIVE_REFRESH_MAX_PAGES, prev.pagesLoaded || 1));
      const collected: AtomSeen[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      let nextCursor: string | null = null;
      let pagesRead = 0;
      for (let p = 0; p < targetPages; p++) {
        const url: string = childrenUrlOf(folderId, cursor);
        const res = await api<ChildrenPage>(url, { passive: true });
        if (storeGen !== myStoreGen) return;
        if (!res.ok || res.data === null) {
          if (res.status === 403 || res.status === 404) {
            const latest = folderMap.get(folderId);
            if (latest !== undefined && latest.readAt > startedAt) return;
            putFolderEntry(folderId, emptyFailedEntry(res.status, said(res.data?.error), false, startedAt));
          }
          return;
        }
        pagesRead++;
        for (const item of res.data.atoms) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            collected.push(item);
          }
        }
        nextCursor = res.data.next;
        if (nextCursor === null || (wantSort && collected.length >= SORT_CAP_ATOMS)) break;
        cursor = nextCursor;
      }
      let cur = folderMap.get(folderId);
      if (storeGen !== myStoreGen || cur === undefined || cur.readAt > startedAt) return;
      if (cur.loadingMore) {
        if (isFolderShown(folderId)) pendingLiveRefresh.add(folderId);
        return;
      }

      // When native refresh hit LIVE_REFRESH_MAX_PAGES on a deeper-loaded folder, check whether any
      // row from the earlier pages left them (for example renamed past page 5). Read on up to the
      // loaded page count (capped at SORT_MAX_PAGES) so the row does not vanish from a complete list.
      if (!wantSort && cur.pagesLoaded > LIVE_REFRESH_MAX_PAGES && nextCursor !== null && collected.length > 0) {
        const initialBoundary = collected.at(-1)!;
        const missingHead = new Set<string>();
        for (const old of cur.atoms) {
          if (!seen.has(old.id) && compareByCodePoint(old, initialBoundary) <= 0) {
            missingHead.add(old.id);
          }
        }
        if (missingHead.size > 0) {
          const readOnCap = Math.min(cur.pagesLoaded, SORT_MAX_PAGES);
          while (missingHead.size > 0 && nextCursor !== null && pagesRead < readOnCap) {
            const pageUrl: string = childrenUrlOf(folderId, nextCursor);
            const res = await api<ChildrenPage>(pageUrl, { passive: true });
            if (storeGen !== myStoreGen) return;
            if (!res.ok || res.data === null) {
              if (res.status === 403 || res.status === 404) {
                const latest = folderMap.get(folderId);
                if (latest !== undefined && latest.readAt > startedAt) return;
                putFolderEntry(folderId, emptyFailedEntry(res.status, said(res.data?.error), false, startedAt));
              }
              return;
            }
            pagesRead++;
            for (const item of res.data.atoms) {
              missingHead.delete(item.id);
              if (!seen.has(item.id)) {
                seen.add(item.id);
                collected.push(item);
              }
            }
            nextCursor = res.data.next;
          }
          cur = folderMap.get(folderId);
          if (storeGen !== myStoreGen || cur === undefined || cur.readAt > startedAt) return;
          if (cur.loadingMore) {
            if (isFolderShown(folderId)) pendingLiveRefresh.add(folderId);
            return;
          }
        }
      }

      // Preserve already-loaded tail pages beyond the refreshed head so choice & scroll never jump
      // or disappear. If any previously loaded row is still absent from both parts, keep `next`
      // non-null so the list is not treated as complete.
      let mergedAtoms = collected;
      let mergedNext = nextCursor;
      let mergedPages = Math.max(1, pagesRead);
      if (!wantSort && collected.length === 0 && nextCursor !== null && cur.atoms.length > 0) {
        mergedAtoms = cur.atoms;
        mergedNext = cur.next;
        mergedPages = cur.pagesLoaded;
      } else if (!wantSort && cur.pagesLoaded > pagesRead && nextCursor !== null && collected.length > 0) {
        const boundary = collected.at(-1)!;
        const tail: AtomSeen[] = [];
        for (const old of cur.atoms) {
          if (!seen.has(old.id) && compareByCodePoint(old, boundary) > 0) {
            seen.add(old.id);
            tail.push(old);
          }
        }
        if (tail.length > 0) {
          const stillMissing = cur.atoms.some(old => !seen.has(old.id));
          mergedAtoms = [...collected, ...tail];
          mergedNext = stillMissing ? nextCursor : cur.next;
          mergedPages = cur.pagesLoaded;
        }
      }

      const prevOrdered = sortAtoms(cur.atoms, atomsOrder.value, cur.tooManyForSort);
      const nextTooMany = wantSort && mergedNext !== null;
      const nextOrdered = sortAtoms(mergedAtoms, atomsOrder.value, nextTooMany);
      const currentChoice = chosenId.value;
      const wasInThisFolder = currentChoice !== null && prevOrdered.some(a => a.id === currentChoice);
      const stillInThisFolder = currentChoice !== null ? nextOrdered.find(a => a.id === currentChoice) : undefined;

      // LV6: if a focused row in this folder just disappeared, prune removed IDs and prefer a surviving chosen row before neighbour/container/title (never an ancestor folder).
      const survivingSelectedId = selectionRecoveryHook?.(prevOrdered, nextOrdered) ?? null;
      const activeLiveId = (document.activeElement as HTMLElement | null)?.dataset?.liveId ?? null;
      let recoverFocusId: string | null = null;
      let recoverFocusContainer = false;
      if (activeLiveId !== null && prevOrdered.some(a => a.id === activeLiveId) && !nextOrdered.some(a => a.id === activeLiveId)) {
        if (survivingSelectedId !== null) recoverFocusId = survivingSelectedId;
        else {
          const nextFocus = neighbourAfterRemoval(prevOrdered, nextOrdered, activeLiveId);
          if (nextFocus !== null) recoverFocusId = nextFocus.id;
          else recoverFocusContainer = true;
        }
      }

      listedOf.set(folderId, mergedAtoms);
      putFolderEntry(folderId, {
        ...cur,
        atoms: mergedAtoms,
        next: mergedNext,
        pagesLoaded: mergedPages,
        tooManyForSort: nextTooMany,
        sortLoaded: wantSort ? true : mergedNext === null,
        moreError: null,
        failed: null,
        failedRetryable: false,
        failedStatus: 0,
        readAt: startedAt,
      });

      if (recoverFocusId !== null || recoverFocusContainer) {
        const targetId = recoverFocusId;
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (active !== null && active !== document.body && active !== document.documentElement) return;
          const el = targetId !== null ? document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(targetId)}"]`) : null;
          if (el !== null) {
            el.focus({ preventScroll: true });
            return;
          }
          const container = document.querySelector<HTMLElement>(".explorer-folder-pane, .explorer-tree-pane, [data-main]");
          if (container !== null) container.focus({ preventScroll: true });
          else focusViewTitle();
        });
      }

      if (stillInThisFolder !== undefined) {
        chosenAtom.value = stillInThisFolder;
        // W7 downgrade (lost atom.get while still listable): close any open embedded read frame immediately.
        if (!readable(stillInThisFolder) && opened.value?.embedded === true && opened.value.mode === "read" && opened.value.atom.id === stillInThisFolder.id) {
          changedWhileReading.value = null;
          showNonFileOpening(stillInThisFolder, "no-app");
          return;
        }
        // Trigger live reading frame check if the shown reading file changed while parent folder refreshed.
        if (opened.value?.embedded === true && opened.value.mode === "read" && opened.value.atom.id === stillInThisFolder.id) {
          handleReadRevisionUpdate(stillInThisFolder);
        }
        return;
      }
      if (!wasInThisFolder || currentChoice === null) return;

      // Confirm the chosen atom is actually gone (never jump choice merely because pagination truncated the list,
      // and distinguish moved-to-another-folder from removed/unreadable).
      let movedNote: string | null = null;
      if (nextCursor !== null || staleAtStart) {
        const check = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(currentChoice)}`, { passive: true });
        if (storeGen !== myStoreGen || chosenId.value !== currentChoice) return;
        if (check.ok && check.data !== null) {
          if (check.data.parent_id === folderId) {
            chosenAtom.value = check.data;
            return;
          }
          if (staleAtStart) {
            movedNote = movedElsewhere(asShown(nameOf(check.data)));
          }
        } else if (check.status !== 403 && check.status !== 404) {
          // Only 403/404 confirms the chosen file is gone; transient network/5xx errors leave the choice alone.
          return;
        }
      }

      // If the user is actively editing this atom, never tear down the editor frame or discard what they typed.
      if (opened.value?.embedded === true && opened.value.mode === "edit" && opened.value.atom.id === currentChoice) {
        deletedWhileEditing.value = currentChoice;
        return;
      }

      if (staleAtStart) {
        notice.value = { text: movedNote ?? VIEW_GONE, tone: "info" };
      }

      const neighbour = neighbourAfterRemoval(prevOrdered, nextOrdered, currentChoice);
      if (neighbour !== null) {
        selectAtom(neighbour);
      } else {
        chosenId.value = null;
        chosenAtom.value = null;
        replaceStepState({ chosen: null });
        if (opened.value?.embedded === true && opened.value.atom.id === currentChoice) {
          const folder = way.value.at(-1);
          if (folder) showNonFileOpening(folder, "folder");
          else closeOpened();
        }
      }
    } finally {
      if (staleAtStart && staleRefreshingIds.value.has(folderId)) {
        const next = new Set(staleRefreshingIds.value);
        next.delete(folderId);
        staleRefreshingIds.value = next;
      }
    }
  });
}

onLiveNotice(ev => {
  if (place.value !== "atoms" || me.value === null) return;
  // If an app is added/re-enabled while Explorer/Open is showing "no-app" for a file, retry automatically.
  if ((ev.kind === "reset" || ev.apps) && contentState.value.kind === "no-app") {
    const target = contentState.value.atom;
    if (chosenId.value === target.id && !isFolder(target)) {
      scheduleExplorerContent(target, true);
    }
  }
  const affected: string[] = [];
  if (ev.kind === "reset") {
    const shown = new Set<string>(shownFolderIds());
    const active = new Set<string>(expandedIds.value);
    for (const a of way.value) active.add(a.id);
    for (const id of [...folderMap.keys()]) {
      if (shown.has(id)) {
        affected.push(id);
      } else if (active.has(id)) {
        leftWatchAt.set(id, ++watchSeq);
      } else {
        folderMap.delete(id);
        folderGen.delete(id);
        listedOf.delete(id);
        leftWatchAt.delete(id);
      }
    }
  } else if (ev.atoms && ev.atoms.length > 0) {
    for (const id of ev.atoms) {
      if (!folderMap.has(id)) continue;
      if (isFolderShown(id)) affected.push(id);
      else leftWatchAt.set(id, ++watchSeq);
    }
  }
  for (const folderId of affected) {
    const entry = folderMap.get(folderId);
    if (
      entry !== undefined &&
      (entry.loading || entry.loadingSort || entry.loadingMore || folderLoadPromises.has(folderId) || folderMorePromises.has(folderId))
    ) {
      pendingLiveRefresh.add(folderId);
      continue;
    }
    scheduleFolderLiveRefresh(folderId);
  }
});

// MK9: reflect local make/rename/move/delete immediately in every cached folder, moving choice to neighbour on delete.
onChange(change => {
  let touched = false;
  let deleteNeighbour: AtomSeen | null = null;
  const currentChoice = chosenId.value;
  for (const [folderId, entry] of folderMap.entries()) {
    const prevOrdered =
      change.kind === "deleted" && currentChoice === change.id && entry.atoms.some(a => a.id === change.id)
        ? sortAtoms(entry.atoms, atomsOrder.value, entry.tooManyForSort)
        : null;
    const nextAtoms = changedList(folderId, entry.atoms, change);
    if (nextAtoms !== null) {
      folderMap.set(folderId, { ...entry, atoms: nextAtoms });
      listedOf.set(folderId, nextAtoms);
      touched = true;
      if (change.kind === "deleted" && prevOrdered !== null && deleteNeighbour === null) {
        const nextOrdered = sortAtoms(nextAtoms, atomsOrder.value, entry.tooManyForSort);
        deleteNeighbour = neighbourAfterRemoval(prevOrdered, nextOrdered, change.id);
      }
    }
  }
  if (change.kind === "renamed" && currentChoice === change.atom.id) {
    chosenAtom.value = change.atom;
  } else if (change.kind === "deleted" && currentChoice === change.id) {
    if (deleteNeighbour !== null) {
      selectAtom(deleteNeighbour);
    } else {
      chosenId.value = null;
      chosenAtom.value = null;
      replaceStepState({ chosen: null });
      if (opened.value?.embedded === true && opened.value.atom.id === change.id) {
        const folder = way.value.at(-1);
        if (folder) showNonFileOpening(folder, "folder");
        else closeOpened();
      }
    }
  }
  if (touched) bumpFolders();
});

/** Re-fetches visible folders when `tries` bumps ("Try again"). */
export function retryAtomsLoad(): void {
  tries.value++;
  for (const folderId of folderMap.keys()) {
    const entry = folderMap.get(folderId);
    if (entry?.failed !== null) void ensureFolderLoaded(folderId, true);
  }
}

/** Exposes current store helpers for root check (`mineOnly`). */
export function atomsAtTop(): boolean {
  return way.value.length === 0 && !mineOnly.value;
}

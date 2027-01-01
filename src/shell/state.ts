// What the shell shows, as signals: who signed in, which place, the way through Atoms, the app
// that is open, and the consent asked. A view reads what it needs and is drawn again when that
// changes, alone (Preact's signals); what one typed and where one scrolled are kept (UX5).

import type { Scrolls } from "./panes";
import { signal } from "@preact/signals";

/** UX4: finds the active view's title heading (content title before top bar heading). */
export function findViewTitle(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(
      ".main .home-title, .main h1.ld-detail-title",
    ) ??
    document.querySelector<HTMLElement>(".main .top-bar-title") ??
    document.querySelector<HTMLElement>(".main .focus-title-btn, .main .focus-title:not(:has(.focus-title-btn))")
  );
}

export interface AtomSeen {
  id: string;
  name: string;
  type: string;
  /** Where the API says them: an atom listed and not got (W7) has none of these. */
  urn?: string | null;
  parent_id?: string | null;
  path?: string[];
  system?: boolean;
  doc?: Record<string, unknown>;
  config?: Record<string, unknown> | null;
  created_at?: string;
  created_by?: string | null;
  created_via?: string | true;
  updated_at?: string;
  updated_by?: string | null;
  updated_via?: string | true;
  /** How many times it was changed, as read (W8): what a rename says it expects (MK5). */
  revision?: number;
}

export type OpenMode = "read" | "edit";

export interface App {
  id: string;
  entry?: string;
  scope: string;
  name: string;
  version: string;
  icon?: string;
  grants: string[];
  builtin?: boolean;
}

export interface Opened {
  app: App;
  atom: AtomSeen;
  /** What the band's way back goes to, by name: the list the atom was pressed in (UX13), else the atom. */
  back: string;
  frame: string;
  token: string;
  mode?: OpenMode;
  can_edit?: boolean;
  /** FL14, SH17: server-verified shipped built-in status returned by `POST /api/v1/apps/:id/open`. */
  builtin?: boolean;
  /** FL15: whether this signed-in person has an unsaved draft of `atom` in `app`. */
  draft?: { at: string } | null;
  /** UX1: true when mounted inside Atoms' Explorer/Open/PhoneRead pane rather than standalone AppView. */
  embedded?: boolean;
  /** Atom revision at the time this frame was opened (used to detect live changes while reading). */
  frameRevision?: number;
  /** Atom `updated_at` at the time this frame was opened (fallback for `?fields=light` openings). */
  frameUpdatedAt?: string;
  /** Timestamp (ms) when this frame was opened (used for the 10-second auto-reload window while reading). */
  openedAt?: number;
  /** UX12, SH11: optional initial caret placement (`"end"` when resuming a draft from Home Carry on). */
  initialCaret?: "end";
}

export type PlaceId = "home" | "waiting" | "atoms" | "sites" | "activity" | "vault" | "you" | "settings";
export type ActivityTab = "runs" | "triggers" | "agents" | "processes";
export type YouEntryId = "account" | "sessions" | "agents" | "shares";
export type SettingsEntryId = "updates" | "meaning" | "notifications" | "apps" | "storage" | "advanced";

/** Whether Atom has said who is signed in, since the page was opened (UX5): until then no view is drawn. */
export const told = signal(false);
/** Atom could not be reached when it was asked who is signed in (UX5): said, with a way to try again. */
export const unreached = signal(false);
/** Who signed in, with their own directory (W15): null before, and after signing out. */
export const me = signal<{ id: string; name: string; directory: string | null; admin?: boolean; recoveries?: boolean } | null>(null);
/** The place shown. */
export const place = signal<PlaceId>("home");
/** The way through Atoms: each folder chosen from the roots down. */
export const way = signal<AtomSeen[]>([]);
/** UX1, SC1: the atom currently chosen in Atoms (persisted in history.state, survives view switches & reload). */
export const chosenId = signal<string | null>(null);
/** UX1: resolved AtomSeen for `chosenId` when known. */
export const chosenAtom = signal<AtomSeen | null>(null);
/** UX1, SC1: true when Atoms is showing the Open reading/editing surface (tree hidden / phone reading). */
export const atomsOpen = signal(false);
/** MK7, UX9: true when Atoms is showing the Bin place (`/atoms/bin`). */
export const atomsBin = signal(false);
/** Atom ID deleted remotely while actively editing in an embedded frame (keep frame open with warning banner). */
export const deletedWhileEditing = signal<string | null>(null);
/** Atom ID whose revision changed remotely while shown for reading past the auto-reload window or after frame interaction. */
export const changedWhileReading = signal<string | null>(null);
/** True while desktop/tablet Explorer is mounted (keeps embedded frame alive only when Explorer remains active). */
export const embeddedExplorerActive = signal(false);
/**
 * Requests the mounted Atoms view to move keyboard focus to the chosen row once rendered (PA7).
 * State rule: set by navigation/store when drawing a place; cleared when consumed or refused by
 * `canApplyLateFocus`; cleared on route transitions (`address.ts`) and sign-out (`forget()`).
 * Each request is an object of its own, so that a drawing answers the request it was drawn with and never a newer one.
 */
export const pendingFocusChosen = signal<object | false>(false);
/** Requests the newly mounted AtomsBar to keep keyboard focus on the activated segmented view button. */
export const pendingFocusViewBtn = signal<string | null>(null);
/**
 * Requests Atoms to open a specific atom directly in Edit (or Read, optionally with an explicit app
 * from "Open with") once mounted.
 * State rule: set by Home New note / Carry on draft or `executeOpenWith`; consumed once by
 * `scheduleExplorerContent`; cleared on route transitions away from that atom (`address.ts`) and on
 * sign-out (`forget()`).
 */
export const pendingOpenMode = signal<{ id: string; mode: OpenMode; app?: App; caret?: "end"; origin?: Element | null } | null>(null);
/** LV3, UX1: folder IDs currently expanded in Explorer so live watch covers visible tree folders. */
export const watchedFolderIds = signal<string[]>([]);
/** The host open in Sites (SC4, SC5): null when none is open. */
export const site = signal<AtomSeen | null>(null);
/** The id of the `gateway` root once known by Sites, for live watching (LV7). */
export const gatewayId = signal<string | null>(null);
/** AC8: current Activity segment and open run/trigger id. */
export const activity = signal<{ tab: ActivityTab; id: string | null }>({ tab: "runs", id: null });
/** AC8: plain-shown title of an open Activity run or trigger for `document.title`. */
export const activityTitle = signal<string | null>(null);
/** VT11: selected secret name in Vault (`/vault/<name>`), null on the list (`/vault`). */
export const vaultSecret = signal<string | null>(null);
/** AG4: selected agent id under You (`/you/agents/<id>`), null on `/you`. */
export const youAgent = signal<string | null>(null);
/** AG4: plain-shown name of the open agent under You for `document.title`. */
export const youAgentTitle = signal<string | null>(null);
/** Part 6a: selected entry under You (`/you/<entry>`), null on `/you`. */
export const youEntry = signal<YouEntryId | null>(null);
/** Part 6a: selected entry under Settings (`/settings/<entry>`), null on `/settings`. */
export const settingsEntry = signal<SettingsEntryId | null>(null);
/** Part 6b: atom IDs currently named on Home (Carry on + Away samples, <= 16) watched for live rename/Bin updates. */
export const homeWatchedAtomIds = signal<string[]>([]);
/**
 * Requests ListDetail to move keyboard focus to the active entry after reload, Back, or Forward (PA7),
 * or to a specific agent row/title when entering or leaving `/you/agents/<id>`.
 * State rule: set by navigation (`address.ts`); cleared when consumed or refused by `canApplyLateFocus`;
 * cleared on route transitions (`address.ts`) and sign-out (`forget()`).
 */
export type ListDetailFocus = boolean | { kind: "agent-title" | "agent-row"; id: string };
export const pendingFocusListDetail = signal<ListDetailFocus>(false);
/** Part 6a: quiet update dot on Settings (administrators only while an update waits). */
export const updateDot = signal(false);
/** SM11: true while the signed-in person has an unacknowledged outside-service notice banner. */
export const meaningNoticePending = signal(false);
/** AG11: opens the global Stop all agents confirmation sheet (from You › Agents or ⌘K). */
export const stopAllOpen = signal(false);
/** SC7: opens "Connect an agent" or "New note" sheet from a ⌘K command over any view. */
export const commandSheet = signal<"agent" | "note" | null>(null);
/** On a phone, whether the last atom of the way is shown as its inspector rather than its children. */
export const inspecting = signal(false);
/** Where Atoms is a stack, whether the list inside a document is shown rather than its inspector (UX13). */
export const looking = signal(false);
/** Atoms is finding the way to an atom an address names (SC2). */
export const seeking = signal(false);
/** What a view says of the address it was opened at: a link to what is not there (SC2), or that Atom could not be reached. */
export const notice = signal<{ text: string; tone: "info" | "failure"; action?: { label: string; onClick: () => void } } | null>(null);
/** Shown on the sign-in screen when a session ended remotely (`4401` / `401` on `/api/v1/me`, LV7, LV8). */
export const signedOutNotice = signal<string | null>(null);
/** SC3: true while a sign-out request has not yet been confirmed by a 2xx or 401 answer. */
export const signOutUnconfirmed = signal(false);
/** OW11: guest setup state reported on loopback or the profile's socket (`GET /api/v1/me`). */
export const guestSetup = signal<{ setup: "none" | "recover" | "ready"; platform?: string; local: boolean } | null>(null);
/** OW11: set when arriving at sign-in from an expired or already-used welcome link while avioos is set up. */
export const expiredWelcome = signal(false);
/** OW11, OW13: active door route (`/welcome` or `/approve`), tracked separately from signed-in places. */
export const doorRoute = signal<"welcome" | "approve" | null>(null);
/** Number of active UX5 failure banners currently mounted, so the LV8 live-paused banner yields to them. */
export const failureBanners = signal(0);
/** How many times a person asked to try again: a list asks anew each time (UX5). */
export const tries = signal(0);
/** Where the view is to be scrolled once what it lists is there (UX5): null once done. */
export const scrollTo = signal<Scrolls | null>(null);
/** The app an atom is open in. */
export const opened = signal<Opened | null>(null);
/** SH9: whether the permanent frame host currently holds a warm spare iframe (keeps `apps` live watch subscribed). */
export const hasSpare = signal(false);
/** SH8, SH11: frame URL of the active opening when a second load tore it down. */
export const frameLeft = signal<string | null>(null);
/** True while an editing iframe is either shown or still retiring so its last draft can flush. */
export const editFrameActive = signal(false);
/** A consent the shell asks for, in a sheet (SH13). */
export const asking = signal<{
  app: App;
  atom: AtomSeen;
  parent: AtomSeen | undefined;
  mode?: OpenMode;
  addedGrants?: string[];
  moved?: boolean;
  rev: number;
} | null>(null);
let askingRevSeq = 0;

/** Monotonic question revision shared across `opening.ts` and `live-sync-apps.ts` (SH13). */
export function nextAskingRev(): number {
  return ++askingRevSeq;
}
/** The apps available to who signed in (SH7, SC7): shared by Home and ⌘K. */
export const apps = signal<App[] | null>(null);
/** Whether the ⌘K search box is open (SC6). */
export const finding = signal(false);
/** An app chosen in ⌘K to focus on Home (SC7), with a sequence so repeat choices refocus it. */
export const chosenApp = signal<{ id: string; seq: number } | null>(null);
let chosenSeq = 0;
let beforeFind: HTMLElement | null = null;

/** Returns and clears the element focused immediately before ⌘K opened (SC6, survives lazy chunk load). */
export function takeBeforeFind(): HTMLElement | null {
  const el = beforeFind;
  beforeFind = null;
  return el;
}

/** Marks an app to be focused on Home (SC7). */
export function focusApp(id: string): void {
  chosenApp.value = { id, seq: ++chosenSeq };
}

/** Opens the ⌘K search box where someone is signed in and no consent sheet is up (SC6). */
export function openFind(): void {
  if (me.value !== null && asking.value === null) {
    if (!finding.value && typeof document !== "undefined") {
      beforeFind = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    finding.value = true;
  }
}

/** Closes the ⌘K search box (SC6). */
export function closeFind(): void {
  finding.value = false;
}

/** SH4: zero-overhead lazy hook bridge for `frame-host.ts` and `opening.ts` so Home never pulls them in. */
export interface FrameLifecycleHooks {
  teardown?: () => void;
  closeShownImmediate?: (keepRetiringEdit?: boolean) => void;
  syncSpare?: (listed: readonly App[]) => void;
  cancelOpenings?: () => void;
  cancelColdOpenings?: () => void;
  notifyDrawnClosed?: () => void;
  refuseOpening?: () => void;
  hasPendingEditFocus?: () => boolean;
  hasColdPendingEditFocus?: () => boolean;
  adoptPendingEditOrigin?: (el: Element) => void;
  adoptColdPendingEditOrigin?: (el: Element) => void;
}
const frameHooks: FrameLifecycleHooks = {};

export function registerFrameHooks(hooks: FrameLifecycleHooks): void {
  Object.assign(frameHooks, hooks);
}

export function teardownFramesIfLoaded(): void {
  frameHooks.teardown?.();
}

export function closeShownFrameImmediate(keepRetiringEdit = false): void {
  frameHooks.closeShownImmediate?.(keepRetiringEdit);
}

export function syncSpareWithAppsIfLoaded(listed: readonly App[]): void {
  frameHooks.syncSpare?.(listed);
}

export function cancelOpeningsIfLoaded(): void {
  frameHooks.cancelColdOpenings?.();
  frameHooks.cancelOpenings?.();
}

export function notifyDrawnClosedIfLoaded(): void {
  frameHooks.notifyDrawnClosed?.();
}

export function refuseOpeningIfLoaded(): void {
  frameHooks.refuseOpening?.();
}

export function hasPendingEditFocus(): boolean {
  return frameHooks.hasPendingEditFocus?.() === true || frameHooks.hasColdPendingEditFocus?.() === true;
}

export function adoptPendingEditOrigin(el: Element): void {
  frameHooks.adoptPendingEditOrigin?.(el);
  frameHooks.adoptColdPendingEditOrigin?.(el);
}

/** Lazy hooks registered by `atoms-store.ts` so Home and `live-sync-apps.ts` never eagerly pull Atoms store code (SH4). */
export interface AtomsStoreHooks {
  onReadRevision?: (atom: AtomSeen) => void;
  onEmbeddedGone?: (atom: AtomSeen) => void;
  onEmbeddedAppRevoked?: (atom: AtomSeen, message: string) => void;
}
export const atomsStoreHooks: AtomsStoreHooks = {};

/** Lazy hooks registered by `names.ts` so Home never eagerly pulls `names.ts`/`kinds.ts` (SH4). */
export const nameHooks: { nameOf?: (atom: AtomSeen) => string; forget?: () => void } = {};

/** Tracks whether the user clicked or tabbed into the active embedded reading iframe since it opened. */
let frameInteracted = false;
export function markFrameInteracted(yes: boolean): void {
  frameInteracted = yes;
}
export function wasFrameInteracted(): boolean {
  return frameInteracted;
}

let visit = 0;
const visitHooks = new Set<() => void>();

/** Current navigation visit number, incremented on every `show()` and sign-out (`forgetTrail()`). */
export function currentVisit(): number {
  return visit;
}

/** Subscribes to visit changes (navigation or sign-out). */
export function onVisitChange(fn: () => void): () => void {
  visitHooks.add(fn);
  return () => {
    visitHooks.delete(fn);
  };
}

/** Advances the navigation visit counter and returns the new value. */
export function bumpVisit(): number {
  const next = ++visit;
  for (const fn of visitHooks) fn();
  return next;
}

/**
 * PA7, UX4: remembers the opener of a sheet across `inert={modal}` commits (e.g. `Consent`,
 * `StopAllAgents`) and menu-to-sheet handoffs (`Rename`, `Move`, `Delete`).
 * State rule: set by `Shell` synchronously before `inert={modal}` commits (or when a menu opens
 * a sheet); consumed and cleared by `Sheet` on mount (or cleared when `modal` closes unconsumed);
 * always cleared on sign-out in `forget()` so a DOM reference never outlives a session.
 */
export const sheetOpener: { current: Element | null } = { current: null };

/**
 * PA7, UX4: remembers where focus stood when a navigation began so late focus only yields to a
 * move the person made *after* starting navigation (not where focus sat before Back/Forward).
 * State rule: set at the start of `show()` in `address.ts`; cleared on sign-out in `forget()`.
 */
export const lateFocusOrigin: { current: Element | null } = { current: null };

/** Forgets all of who was signed in: nothing of one user is drawn for the next in the same tab. */
export function forget(): void {
  lateFocusOrigin.current = null;
  sheetOpener.current = null;
  frameHooks.cancelColdOpenings?.();
  frameHooks.cancelOpenings?.();
  frameHooks.teardown?.();
  nameHooks.forget?.();
  me.value = null;
  place.value = "home";
  way.value = [];
  chosenId.value = null;
  chosenAtom.value = null;
  atomsOpen.value = false;
  atomsBin.value = false;
  deletedWhileEditing.value = null;
  changedWhileReading.value = null;
  embeddedExplorerActive.value = false;
  pendingFocusChosen.value = false;
  pendingFocusViewBtn.value = null;
  homeWatchedAtomIds.value = [];
  pendingOpenMode.value = null;
  frameInteracted = false;
  watchedFolderIds.value = [];
  site.value = null;
  gatewayId.value = null;
  activity.value = { tab: "runs", id: null };
  activityTitle.value = null;
  vaultSecret.value = null;
  youAgent.value = null;
  youAgentTitle.value = null;
  youEntry.value = null;
  settingsEntry.value = null;
  pendingFocusListDetail.value = false;
  updateDot.value = false;
  meaningNoticePending.value = false;
  stopAllOpen.value = false;
  commandSheet.value = null;
  inspecting.value = false;
  looking.value = false;
  opened.value = null;
  hasSpare.value = false;
  frameLeft.value = null;
  editFrameActive.value = false;
  asking.value = null;
  apps.value = null;
  finding.value = false;
  beforeFind = null;
  chosenApp.value = null;
  seeking.value = false;
  notice.value = null;
  scrollTo.value = null;
}

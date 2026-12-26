// SC1 to SC3: the shell's addresses. A view has an address, written into the browser's history
// as one goes; back, forward, a reload and a link show the view their address says, asked of
// the API anew. An app open on an atom, the inspector of a folder where Atoms is a stack, and
// the list inside a document there (UX13), are steps of the history at the atom's address:
// back closes them. Going up a stack by its
// way back takes the step the browser's back would, and never adds one.

import { activeAsk, activeAskGone, asksList, loadAsks, waitingId } from "./asks";
import { waitingTitle } from "./held-title";
import { movedBanner, sheetOpen } from "./announce";
import { drop, move, settle, type Move } from "./motion";
import { scrolled, scrollsOf, type Scrolls } from "./panes";
import { atomsWide, sideBar } from "./ui/layout";
import { activity, activityTitle, adoptPendingEditOrigin, asking, atomsBin, atomsOpen, cancelOpeningsIfLoaded, changedWhileReading, chosenApp, chosenAtom, chosenId, embeddedExplorerActive, finding, hasPendingEditFocus, inspecting, looking, me, nameHooks, notice, notifyDrawnClosedIfLoaded, opened, pendingFocusChosen, pendingFocusListDetail, pendingOpenMode, place, scrollTo, seeking, settingsEntry, site, tries, vaultSecret, way, youAgent, youAgentTitle, youEntry, type ActivityTab, type AtomSeen, type SettingsEntryId, type YouEntryId } from "./state";
import { NETWORK_FAILED } from "./common-words";
import { chunkFailureMessage, classifyChunkFailure } from "./stale-build";

/** A view an address says. */
export type View =
  | { place: "home" }
  | { place: "you"; entry?: YouEntryId | null; agent?: string | null }
  | { place: "settings"; entry?: SettingsEntryId | null }
  | { place: "waiting"; id: string | null }
  | { place: "atoms"; id: string | null; bin?: boolean }
  | { place: "sites"; id: string | null }
  | { place: "activity"; tab: ActivityTab; id: string | null }
  | { place: "vault"; name: string | null };

const YOU_ENTRIES: readonly YouEntryId[] = ["account", "sessions", "agents", "shares"];
const SETTINGS_ENTRIES: readonly SettingsEntryId[] = ["updates", "notifications", "apps", "storage", "advanced"];

const YOU_ENTRY_TITLES: Record<YouEntryId, string> = {
  account: "Who you are",
  sessions: "Where you are signed in",
  agents: "Who works for you",
  shares: "What you share, and with whom",
};

const SETTINGS_ENTRY_TITLES: Record<SettingsEntryId, string> = {
  updates: "Updates",
  notifications: "Notifications",
  apps: "Apps",
  storage: "Storage",
  advanced: "Advanced",
};

/** What a step of the history holds beside its address. */
export interface Step {
  /** Where Atoms is a stack, the atom's inspector is shown over its own view. */
  about?: boolean;
  /** Where Atoms is a stack, the list inside a document is shown (UX13). */
  inside?: boolean;
  /** What the inspector was opened over, said by its way back: an app's name (UX13). */
  over?: string;
  /** The atom is open in this app (its id). */
  app?: string;
  /** SC1: the chosen atom id in the current Atoms folder (lives in history entry). */
  chosen?: string | null;
  /** UX1, SC1: Open reading/editing surface (tree hidden on desktop/tablet, reading screen on phone). */
  open?: boolean;
  /** The address of the step this one was gone to from, by the shell. */
  from?: string;
  /** Where each pane was scrolled when it was left, the page on a phone (UX5, UX20). */
  scroll?: Scrolls;
  /** How far into the history this step is: back is to a smaller one, forward to a larger (UX18). */
  pos?: number;
  /** This step was come to by going down a stack: back from it slides up, forward to it down (UX18). */
  down?: boolean;
}

/** SH4: registered by lazily loaded `first-level.ts` once Atoms has been loaded. */
let isMineOnly = (): boolean => false;
export function registerMineOnly(fn: () => boolean): void {
  isMineOnly = fn;
}

/** The view an address says; null where it says none (SC1). An address says ids, never names. */
export function viewOf(path: string): View | null {
  const parts = path.replace(/\/+$/, "").split("/").slice(1);
  if (parts.length === 0) return { place: "home" };
  if (parts.length === 1 && parts[0] === "you") return { place: "you", entry: null, agent: null };
  if (parts.length === 2 && parts[0] === "you" && (YOU_ENTRIES as readonly string[]).includes(parts[1]!)) {
    return { place: "you", entry: parts[1] as YouEntryId, agent: null };
  }
  if (parts.length === 3 && parts[0] === "you" && parts[1] === "agents") {
    try {
      const id = decodeURIComponent(parts[2]!);
      return id === "" ? null : { place: "you", entry: "agents", agent: id };
    } catch {
      return null;
    }
  }
  if (parts[0] === "settings") {
    if (parts.length === 1) return { place: "settings", entry: null };
    if (parts.length === 2 && (SETTINGS_ENTRIES as readonly string[]).includes(parts[1]!)) {
      return { place: "settings", entry: parts[1] as SettingsEntryId };
    }
    return null;
  }
  if (parts[0] === "activity") {
    if (parts.length === 1) return { place: "activity", tab: "runs", id: null };
    if (parts.length === 2 && (parts[1] === "triggers" || parts[1] === "agents" || parts[1] === "processes")) return { place: "activity", tab: parts[1], id: null };
    if (parts.length === 3 && (parts[1] === "runs" || parts[1] === "triggers" || parts[1] === "agents")) {
      try {
        const id = decodeURIComponent(parts[2]!);
        return id === "" ? null : { place: "activity", tab: parts[1], id };
      } catch {
        return null;
      }
    }
    return null;
  }
  if (parts[0] === "vault" && parts.length <= 2) {
    if (parts.length === 1) return { place: "vault", name: null };
    try {
      const name = decodeURIComponent(parts[1]!);
      return name === "" ? null : { place: "vault", name };
    } catch {
      return null;
    }
  }
  if ((parts[0] !== "atoms" && parts[0] !== "sites" && parts[0] !== "waiting") || parts.length > 2) return null;
  const kind = parts[0];
  if (parts.length === 1) return { place: kind, id: null };
  try {
    const id = decodeURIComponent(parts[1]!);
    if (id === "") return null;
    // MK7, UX9: `/atoms/bin` is reserved for the Bin place (kernel `newId()` is always 12 chars and can never equal "bin").
    if (kind === "atoms" && id === "bin") return { place: "atoms", id: null, bin: true };
    return { place: kind, id };
  } catch {
    return null;
  }
}

/** The address of a view: one's own directory is `/atoms` where it is all the first level holds (UX9). */
export function addressOf(view: View): string {
  if (view.place === "home") return "/";
  if (view.place === "you") {
    if (view.agent) return `/you/agents/${encodeURIComponent(view.agent)}`;
    return view.entry ? `/you/${view.entry}` : "/you";
  }
  if (view.place === "settings") {
    return view.entry ? `/settings/${view.entry}` : "/settings";
  }
  if (view.place === "activity") {
    if (view.tab === "processes") return "/activity/processes";
    if (view.tab === "triggers") return view.id === null ? "/activity/triggers" : `/activity/triggers/${encodeURIComponent(view.id)}`;
    if (view.tab === "agents") return view.id === null ? "/activity/agents" : `/activity/agents/${encodeURIComponent(view.id)}`;
    return view.id === null ? "/activity" : `/activity/runs/${encodeURIComponent(view.id)}`;
  }
  if (view.place === "vault") return view.name === null ? "/vault" : `/vault/${encodeURIComponent(view.name)}`;
  if (view.place === "atoms" && view.bin === true) return "/atoms/bin";
  if (view.place === "atoms" && view.id !== null && view.id === me.value?.directory && isMineOnly()) return "/atoms";
  return view.id === null ? `/${view.place}` : `/${view.place}/${encodeURIComponent(view.id)}`;
}

/** The view shown now. */
export function here(): View {
  if (place.value === "waiting") return { place: "waiting", id: activeAsk.value !== null ? waitingId(activeAsk.value) : null };
  if (place.value === "atoms") return atomsBin.value ? { place: "atoms", id: null, bin: true } : { place: "atoms", id: way.value.at(-1)?.id ?? null };
  if (place.value === "sites") return { place: "sites", id: site.value?.id ?? null };
  if (place.value === "activity") return { place: "activity", tab: activity.value.tab, id: activity.value.id };
  if (place.value === "vault") return { place: "vault", name: vaultSecret.value };
  if (place.value === "you") return { place: "you", entry: youEntry.value, agent: youAgent.value };
  if (place.value === "settings") return { place: "settings", entry: settingsEntry.value };
  return { place: place.value };
}

const stepOf = (state: unknown): Step => (state !== null && typeof state === "object" ? (state as Step) : {});
const same = (a: Step, b: Step) =>
  (a.about === true) === (b.about === true) &&
  (a.inside === true) === (b.inside === true) &&
  (a.open === true) === (b.open === true) &&
  a.app === b.app;
/** How far into the history the step shown is (UX18). */
let position = 0;
/** The step shown: how far into the history, and whether it was come to by going down a stack. */
let current: Step = {};
/** In-memory trail of visited history positions, used by LV7 to step back cleanly without leaving gone entries behind. */
const trail = new Map<number, { path: string; stepped: boolean }>();
/** One-shot polite status notice carried across a programmatic `history.go(-delta)` step-up (LV7). */
let pendingLiveNotice: string | null = null;
/** One-shot flag suppressing stack View Transitions on live-update `history.back()`/`go()` (UX18, LV7). */
let suppressNextMove = false;
/** One-shot replacement after stepping back over consecutive gone entries to replace the earliest gone entry (LV7). */
let pendingReplace: { target: View; message: string; nextWay?: AtomSeen[] } | null = null;

function recordTrail(pos: number, path: string, step: Step): void {
  trail.set(pos, { path, stepped: stepped(step) });
  // Prune any forward positions truncated by a new push or replace.
  for (const key of trail.keys()) {
    if (key > pos) trail.delete(key);
  }
}

/**
 * UX18: back from a step come to by going down a stack slides up, and forward to one slides
 * down; any other back or forward (a place, an app, an ⓘ, an atom opened from ⌘K) is at once.
 */
function moveOf(to: Step): Move | null {
  if (current.pos === undefined || to.pos === undefined || to.pos === current.pos) return null;
  if (to.pos < current.pos) return current.down === true ? "up" : null;
  return to.down === true ? "down" : null;
}

/** Whether a step is over the view its address says: back closes it. */
const stepped = (step: Step) => step.about === true || step.inside === true || step.open === true || step.app !== undefined;

/** SC1: updates fields (such as `chosen`, `scroll`, or clearing `app`) in the current history entry without pushing a new step. */
export function replaceStepState(patch: Partial<Step>): void {
  const now = stepOf(history.state);
  const next: Step = { ...now, ...patch };
  for (const key of Object.keys(patch) as (keyof Step)[]) {
    if (patch[key] === undefined) delete next[key];
  }
  history.replaceState(next, "", location.pathname + location.search + location.hash);
  current = stepOf(history.state);
  recordTrail(current.pos ?? position, location.pathname, current);
}

/**
 * Goes to a view: its address is written into the history, unless it is the one shown now.
 * `focus` false keeps the focus where it is: a row chosen in a column stays the focus (UX4).
 * `direction`: a move down or up a stack (UX18). `scroll`: where the view left was scrolled,
 * kept for the way back to it (UX5). `before`: what changes with the view, made inside the move,
 * so that what slides away is the view as it was before the press (UX18).
 */
export function go(view: View, step: Step = {}, focus = true, direction: Move | null = null, scroll: Scrolls = scrolled(), before?: () => void): void {
  // A change not drawn yet is made at the address it was for, before the address changes.
  settle();
  const address = addressOf(view);
  const now = stepOf(history.state);
  if (address === location.pathname && same(now, step)) {
    history.replaceState({ ...now, ...step }, "", address);
  } else {
    // Where this step was scrolled, kept for the way back to it (UX5).
    history.replaceState({ ...now, scroll }, "", location.pathname);
    history.pushState({ ...step, from: location.pathname, pos: ++position, ...(direction === "down" ? { down: true } : {}) }, "", address);
  }
  current = stepOf(history.state);
  recordTrail(current.pos ?? position, address, current);
  move(direction, () => {
    before?.();
    return show(view, step, focus);
  });
}

/** Replaces the current history step with `view` without pushing a new Back entry (e.g. arrow-key browsing in List-Detail). */
export function replaceView(view: View, step: Step = {}, focus = false): void {
  settle();
  const address = addressOf(view);
  const now = stepOf(history.state);
  const next: Step = { ...now, ...step };
  history.replaceState(next, "", address);
  current = stepOf(history.state);
  recordTrail(current.pos ?? position, address, current);
  void show(view, step, focus);
}

/**
 * Goes up, to a view above the one shown: back, where the shell came from there, so that the
 * browser's back and the shell's agree; else the step shown now becomes that view.
 */
export function up(view: View, slide?: boolean): void {
  settle();
  const address = addressOf(view);
  const now = stepOf(history.state);
  if (now.from === address && !stepped(now)) {
    history.back();
    return;
  }
  history.replaceState({ pos: position }, "", address);
  current = stepOf(history.state);
  recordTrail(current.pos ?? position, address, current);
  const upSlide = slide ?? (view.place === "atoms" || view.place === "waiting" || view.place === "activity" || view.place === "vault" || view.place === "you" || view.place === "settings");
  move(upSlide ? "up" : null, () => show(view, {}));
}

/** Goes back a step where this one is of the history, else to the view with no such step. */
export function closeStep(): void {
  settle();
  cancelOpeningsIfLoaded();
  if (stepped(stepOf(history.state))) history.back();
  else {
    replaceStepState({ chosen: null });
    void show(here(), {});
  }
}

let showing = 0;
let cachedRoutes: typeof import("./address-routes") | null = null;

/** Current navigation visit number, incremented on every `show()` and sign-out (`forgetTrail()`). */
export function currentVisit(): number {
  return showing;
}

/** SH4, SH22: loads a lazy chunk and handles stale/offline/failed errors consistently. */
export async function loadChunk<T>(
  load: () => Promise<T>,
  now: number,
  who: string | null,
  first: boolean,
  finish: (skipFocus: boolean) => void,
  opts?: {
    onFail?: () => void;
    classify?: typeof classifyChunkFailure;
  },
): Promise<T | null> {
  seeking.value = true;
  let loaded: T;
  try {
    loaded = await load();
  } catch {
    if (!_nav.isCurrent(now) || me.value?.id !== who) return null;
    pendingFocus = false;
    seeking.value = false;
    opts?.onFail?.();
    const kind = await (opts?.classify ? opts.classify() : classifyChunkFailure());
    if (!_nav.isCurrent(now) || me.value?.id !== who) return null;
    if (kind !== "signed_out" && kind !== "updated") {
      notice.value = { text: chunkFailureMessage(kind), tone: "failure" };
    }
    finish(first);
    return null;
  }
  if (!_nav.isCurrent(now) || me.value?.id !== who) return null;
  return loaded;
}

/** SH4: loads `address-routes.ts` once (synchronous once cached so UX18 slides never flicker). */
async function loadRoutes(now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void, onFail?: () => void): Promise<typeof import("./address-routes") | null> {
  if (cachedRoutes !== null) return cachedRoutes;
  const loaded = await loadChunk(() => import("./address-routes").then(m => (cachedRoutes = m)), now, who, first, finish, { onFail });
  if (loaded === null) return null;
  seeking.value = false;
  return cachedRoutes;
}

/**
 * Shows the view an address says, with what its step holds. What it shows is asked anew (SC2):
 * an atom and each atom above it; one that is not there, or that the one who signed in may not
 * see, or under one they may not see, shows Atoms' first level, saying so, with the same words.
 * Where Atom cannot be reached, it says that instead, and keeps the address.
 */
export async function show(view: View | null, step: Step = {}, focus = true, fromPop = false): Promise<void> {
  const now = ++showing;
  const who = me.value?.id ?? null;
  const first = now === 1 || !focus;
  pendingFocus = false;
  seeking.value = false;
  if (asking.value !== null) {
    // UX11: leaving a consent question ends the question and cancels its opening.
    asking.value = null;
    cancelOpeningsIfLoaded();
  }
  finding.value = false;
  notice.value = null;
  if (pendingOpenMode.value !== null && (view?.place !== "atoms" || view.bin === true || view.id !== pendingOpenMode.value.id)) {
    pendingOpenMode.value = null;
  }
  if (view?.place !== "settings" || view.entry !== "apps") chosenApp.value = null;
  const leavingOpen = atomsOpen.value && step.open !== true;
  if (view?.place !== "atoms" || view.bin === true) {
    chosenId.value = null;
    chosenAtom.value = null;
    atomsOpen.value = false;
    changedWhileReading.value = null;
    pendingFocusChosen.value = false;
  }
  atomsBin.value = view?.place === "atoms" && view.bin === true;
  if (
    view?.place === "atoms" &&
    view.bin !== true &&
    atomsWide.value &&
    step.open !== true &&
    step.about !== true &&
    step.inside !== true &&
    step.app === undefined &&
    (now === 1 || fromPop || leavingOpen)
  ) {
    // Desktop/tablet reload, Back/Forward, or leaving Open: move keyboard focus into the active Atoms view.
    pendingFocusChosen.value = true;
  } else if (view?.place === "atoms" && view.bin !== true && focus) {
    // Explicit title-focusing navigation (breadcrumb click, live step-up, sidebar Atoms): do not retain stale row focus.
    pendingFocusChosen.value = false;
  }
  if (step.app === undefined || opened.value?.app.id !== step.app) {
    if (step.app === undefined) {
      // SH8, SH10: only keep an embedded frame alive when the destination still renders that
      // embedded surface (entering Open/PhoneRead, or staying in Explorer on the same atom).
      // Never retain a standalone `.app-view` (`embedded !== true`) when stepping back to a step without `app`.
      const inEmbeddedStep =
        view?.place === "atoms" &&
        step.about !== true &&
        step.inside !== true &&
        !leavingOpen &&
        (step.open === true || embeddedExplorerActive.value);
      const keepEmbedded =
        opened.value?.embedded === true &&
        inEmbeddedStep &&
        (step.open === true || step.chosen === opened.value.atom.id);
      if (!keepEmbedded) {
        if (!(inEmbeddedStep && opened.value === null)) {
          cancelOpeningsIfLoaded();
        }
        opened.value = null;
        notifyDrawnClosedIfLoaded();
        changedWhileReading.value = null;
      }
    } else {
      // UX11: when reopening a history step's app, leave the drawn frame and pane in place until
      // the new frame actually opens.
    }
  }
  if (view === null) {
    history.replaceState({ pos: position }, "", "/");
    view = { place: "home" };
  }
  // MK6: a move's Banner goes when the view changes.
  if (movedBanner.value !== null && view !== null && movedBanner.value.at !== addressOf(view)) movedBanner.value = null;
  const carriedNotice = pendingLiveNotice;
  pendingLiveNotice = null;
  place.value = view.place;
  inspecting.value = step.about === true;
  looking.value = step.inside === true;
  scrollTo.value = scrollsOf(step.scroll);
  const finish = (skipFocus: boolean) => {
    if (carriedNotice !== null && notice.value === null) notice.value = { text: carriedNotice, tone: "info" };
    shown(skipFocus);
  };
  if (view?.place !== "you" && view?.place !== "settings") {
    pendingFocusListDetail.value = false;
  }
  if (view?.place === "you") {
    site.value = null;
    activeAsk.value = null;
    activeAskGone.value = false;
    activityTitle.value = null;
    vaultSecret.value = null;
    settingsEntry.value = null;
    const nextAgent = view.agent ?? null;
    const nextEntry = nextAgent !== null ? "agents" : (view.entry ?? null);
    if (youAgent.value !== nextAgent) youAgentTitle.value = null;
    youAgent.value = nextAgent;
    youEntry.value = nextEntry;
    if (sideBar.value && nextAgent === null && (now === 1 || fromPop)) {
      pendingFocusListDetail.value = true;
    } else if (focus) {
      pendingFocusListDetail.value = false;
    }
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    finish(first);
    return;
  }
  youAgent.value = null;
  youAgentTitle.value = null;
  youEntry.value = null;
  if (view?.place === "settings") {
    site.value = null;
    activeAsk.value = null;
    activeAskGone.value = false;
    activityTitle.value = null;
    vaultSecret.value = null;
    settingsEntry.value = view.entry ?? null;
    if (sideBar.value && (now === 1 || fromPop)) {
      pendingFocusListDetail.value = true;
    } else if (focus) {
      pendingFocusListDetail.value = false;
    }
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    finish(first);
    return;
  }
  settingsEntry.value = null;
  if (view.place === "vault") {
    site.value = null;
    activeAsk.value = null;
    activeAskGone.value = false;
    activityTitle.value = null;
    vaultSecret.value = view.name;
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    finish(first);
    return;
  }
  vaultSecret.value = null;
  if (view.place === "activity") {
    site.value = null;
    activeAsk.value = null;
    activeAskGone.value = false;
    if (activity.value.tab !== view.tab || activity.value.id !== view.id) activityTitle.value = null;
    activity.value = { tab: view.tab, id: view.id };
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    finish(first);
    return;
  }
  activityTitle.value = null;
  if (view.place === "waiting") {
    site.value = null;
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    if (view.id === null) {
      activeAsk.value = null;
      activeAskGone.value = false;
      if (asksList.value === null) void loadAsks();
      finish(first);
      return;
    }
    const existing = asksList.value?.find(a => waitingId(a) === view.id);
    if (existing !== undefined) {
      activeAsk.value = existing;
      activeAskGone.value = false;
      finish(first);
      return;
    }
    activeAsk.value = null;
    activeAskGone.value = false;
    const routes = cachedRoutes ?? (await loadRoutes(now, who, first, finish));
    if (routes === null || me.value === null) return;
    await routes.showWaitingDetail(view.id, now, who, first, finish);
    return;
  }
  activeAsk.value = null;
  activeAskGone.value = false;
  if (view.place === "sites") {
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    if (view.id === null) {
      site.value = null;
      finish(first);
      return;
    }
    const routes = cachedRoutes ?? (await loadRoutes(now, who, first, finish, () => { site.value = null; }));
    if (routes === null || me.value === null) return;
    await routes.showSiteDetail(view.id, now, who, first, finish);
    return;
  }
  site.value = null;
  if (view.place === "atoms") {
    const routes = cachedRoutes ?? (await loadRoutes(now, who, first, finish, () => { way.value = []; }));
    if (routes === null) return;
    await routes.showAtoms(view, step, now, who, first, finish);
    return;
  }
  if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
  finish(first);
}

/** Truncates plain-text `say` cleanly for `document.title` (AS11). */
function titleSay(say: string): string {
  const clean = say.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim();
  const chars = [...clean];
  return chars.length <= 60 ? clean : `${chars.slice(0, 59).join("")}…`;
}

/** Updates `document.title` to match the currently displayed view or renamed atom/host (UX4, LV7, AS11). */
export function syncDocumentTitle(): void {
  const last = way.value.at(-1);
  const name =
    place.value === "home"
      ? "Home"
      : place.value === "waiting"
        ? activeAsk.value !== null
          ? titleSay(waitingTitle(activeAsk.value, me.value?.directory))
          : "Waiting"
        : place.value === "activity"
          ? activity.value.id !== null && activityTitle.value !== null
            ? activityTitle.value
            : activity.value.tab === "triggers"
              ? "Triggers – Activity"
              : activity.value.tab === "agents"
                ? "Agents – Activity"
                : activity.value.tab === "processes"
                  ? "Processes – Activity"
                  : "Activity"
          : place.value === "vault"
            ? vaultSecret.value !== null
              ? `${titleSay(vaultSecret.value)} – Vault`
              : "Vault"
            : place.value === "you"
              ? youAgent.value !== null && youAgentTitle.value !== null
                ? `${titleSay(youAgentTitle.value)} – You`
                : youEntry.value !== null
                  ? `${YOU_ENTRY_TITLES[youEntry.value]} – You`
                  : "You"
              : place.value === "settings"
                ? settingsEntry.value !== null
                  ? `${SETTINGS_ENTRY_TITLES[settingsEntry.value]} – Settings`
                  : "Settings"
            : place.value === "sites"
              ? (site.value?.name ?? "Sites")
              : atomsBin.value
                ? "Bin"
                : atomsOpen.value && chosenAtom.value !== null
                  ? (nameHooks.nameOf?.(chosenAtom.value) ?? (me.value?.directory === chosenAtom.value.id ? "My Atoms" : chosenAtom.value.name))
                  : last === undefined
                    ? "Atoms"
                    : (nameHooks.nameOf?.(last) ?? (me.value?.directory === last.id ? "My Atoms" : last.name));
  document.title = `${name} – avioos`;
}

let pendingFocus = false;

/** Cancels any deferred title focus so programmatic row focus after failed Forward or Don't allow wins. */
export function clearPendingFocus(): void {
  pendingFocus = false;
}

/** Focuses the active view title once a lazy-loaded view mounts after navigation (UX4, SH4). */
export function refocusPending(): void {
  if (!pendingFocus) return;
  if (pendingFocusChosen.value || pendingFocusListDetail.value || pendingOpenMode.value?.mode === "edit") {
    pendingFocus = false;
    return;
  }
  const target =
    document.querySelector<HTMLElement>(".main .home-title, .main .ask-title, .main .activity-title, .main .vault-title, .main .agent-title, .main .phone-folder-title") ??
    document.querySelector<HTMLElement>(".main h1.top-bar-title");
  if (hasPendingEditFocus() || opened.value?.mode === "edit") {
    const cur = document.activeElement;
    if (target && (cur === null || cur === document.body || cur === document.documentElement)) {
      target.focus({ preventScroll: true });
      if (hasPendingEditFocus() && document.activeElement === target) adoptPendingEditOrigin(target);
    }
    pendingFocus = false;
    return;
  }
  if (target) {
    pendingFocus = false;
    target.focus({ preventScroll: true });
  }
}

/**
 * UX4: the view is named in the page's title (and so in the history's list), and, gone to by a
 * person rather than loaded, a screen reader is told of it: the focus goes to its title.
 */
function shown(first: boolean): void {
  syncDocumentTitle();
  if (!first && !pendingFocusChosen.value && !pendingFocusListDetail.value && pendingOpenMode.value?.mode !== "edit") {
    pendingFocus = true;
    setTimeout(refocusPending);
  } else {
    pendingFocus = false;
  }
}

/** Returns true when the immediately preceding in-tab history entry matches `pathname` (non-stepped). */
export function canGoBackTo(pathname: string): boolean {
  const nowPos = current.pos ?? position;
  const prev = trail.get(nowPos - 1);
  return prev !== undefined && prev.path === pathname && !prev.stepped;
}

/** Replaces the current history pathname while keeping `trail` in sync (used for LV7 `mineOnly` and AS13/AS14). */
export function replacePath(pathname: string, cleanStep = false): void {
  const now = stepOf(history.state);
  const nowPos = current.pos ?? position;
  const next: Step = cleanStep ? { pos: nowPos } : now;
  history.replaceState(next, "", pathname);
  current = stepOf(history.state);
  recordTrail(nowPos, pathname, current);
}

/** Internal bridge for lazily loaded `address-routes.ts` (SH4). */
export const _nav = {
  trail,
  stepOf,
  recordTrail,
  position: () => position,
  nowPos: () => current.pos ?? position,
  syncCurrent: () => (current = stepOf(history.state)),
  isCurrent: (now: number) => now === showing,
  clearPendingFocus: () => {
    pendingFocus = false;
  },
  setPendingLiveNotice: (msg: string | null) => {
    pendingLiveNotice = msg;
  },
  setSuppressNextMove: (v: boolean) => {
    suppressNextMove = v;
  },
  setPendingReplace: (r: { target: View; message: string; nextWay?: AtomSeen[] } | null) => {
    pendingReplace = r;
  },
};

/** Shows again the view of the address shown now, asked anew: a way to try again. */
export const again = (): Promise<void> => {
  tries.value++;
  return show(viewOf(location.pathname), stepOf(history.state));
};

/** Back and forward show the view their address says, once someone signed in (SC3 keeps it till then). */
export function follow(): void {
  // The shell puts a list back where it was once its atoms are there again (UX5).
  history.scrollRestoration = "manual";
  // UX18: where this page's history starts counting.
  const first = stepOf(history.state);
  if (first.pos === undefined) history.replaceState({ ...first, pos: 0 }, "", location.pathname + location.search + location.hash);
  position = first.pos ?? 0;
  current = stepOf(history.state);
  recordTrail(position, location.pathname, current);
  window.addEventListener("popstate", event => {
    // A change a slide has not drawn yet was for the address left: this one's view is drawn instead.
    drop();
    // A sheet open over the view left goes with it (MK11: nothing changed).
    sheetOpen.value = null;
    const step = stepOf(event.state);
    position = step.pos ?? position;
    const noSlide = suppressNextMove || pendingLiveNotice !== null;
    suppressNextMove = false;
    const replace = pendingReplace;
    pendingReplace = null;
    if (replace !== null) {
      const targetAddress = addressOf(replace.target);
      history.replaceState({ pos: position }, "", targetAddress);
      current = stepOf(history.state);
      recordTrail(position, targetAddress, current);
      if (me.value === null) return;
      if (replace.target.place === "sites") site.value = null;
      else if (replace.target.place === "activity") {
        activity.value = { tab: replace.target.tab, id: replace.target.id };
        activityTitle.value = null;
      } else if (replace.target.place === "atoms" && replace.nextWay !== undefined) way.value = replace.nextWay;
      pendingLiveNotice = replace.message;
      move(null, () => show(replace.target, {}));
      return;
    }
    // A way back the browser drew itself (a swipe) is not drawn again (UX18).
    const drawn = (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true;
    const direction = drawn || noSlide ? null : moveOf(step);
    current = step;
    trail.set(position, { path: location.pathname, stepped: stepped(step) });
    if (me.value === null) return;
    const isLiveStepUp = pendingLiveNotice !== null;
    const view = viewOf(location.pathname);
    const nextStep = isLiveStepUp && view?.place === "atoms" ? { ...step, chosen: null, open: false } : step;
    move(direction, () => show(view, nextStep, true, !isLiveStepUp));
  });
}

/** Clears the in-memory history trail and invalidates any in-flight `show`/`reopen` on sign-out (SC3). */
export function forgetTrail(): void {
  showing++;
  cancelOpeningsIfLoaded();
  trail.clear();
  pendingLiveNotice = null;
  suppressNextMove = false;
  pendingReplace = null;
  pendingFocus = false;
}

/** The view of the address the page was opened at, with its step. */
export const showAddress = (): Promise<void> => show(viewOf(location.pathname), stepOf(history.state));

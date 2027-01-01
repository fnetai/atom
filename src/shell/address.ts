// SC1 to SC3: the shell's addresses. A view has an address, written into the browser's history
// as one goes; back, forward, a reload and a link show the view their address says, asked of
// the API anew. An app open on an atom, the inspector of a folder where Atoms is a stack, and
// the list inside a document there (UX13), are steps of the history at the atom's address:
// back closes them. Going up a stack by its
// way back takes the step the browser's back would, and never adds one.

import { batch, signal } from "@preact/signals";
import { activeAsk, activeAskGone, asksList, loadAsks, waitingId } from "./asks";
import { announce, asShown, movedBanner, sheetOpen } from "./announce";
import { focusedAtomOn, focusHead, focusInside, focusLoading, focusOn, readStoredFocus, setFocus, validFocus, type FocusPair } from "./focus";
import { drop, move, settle, type Move } from "./motion";
import { scrolled, scrollsOf, type Scrolls } from "./panes";
import { atomsWide, sideBar } from "./ui/layout";
import { activity, activityTitle, adoptPendingEditOrigin, asking, atomsBin, atomsOpen, bumpVisit, cancelOpeningsIfLoaded, changedWhileReading, chosenApp, chosenAtom, chosenId, commandSheet, currentVisit, embeddedExplorerActive, finding, findViewTitle, hasPendingEditFocus, inspecting, lateFocusOrigin, looking, me, nameHooks, notice, notifyDrawnClosedIfLoaded, opened, pendingFocusChosen, pendingFocusListDetail, pendingFocusViewBtn, pendingOpenMode, place, scrollTo, seeking, settingsEntry, site, tries, vaultSecret, way, youAgent, youAgentTitle, youEntry, type ActivityTab, type AtomSeen, type SettingsEntryId, type YouEntryId } from "./state";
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
const SETTINGS_ENTRIES: readonly SettingsEntryId[] = ["updates", "meaning", "notifications", "apps", "storage", "advanced"];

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
  /** Focus folder and signed-in person's id (`[folderId, userId]`). */
  focus?: FocusPair;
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

/** Input accepted by navigation writers (`focus: null` explicitly clears Focus instead of carrying it). */
export type StepInput = Omit<Step, "focus"> & { focus?: FocusPair | null };

/** SH4: registered by lazily loaded `first-level.ts` once Atoms has been loaded. */
let isMineOnly = (): boolean => false;
export function registerMineOnly(fn: () => boolean): void {
  isMineOnly = fn;
}

/** The view an address says; null where it says none (SC1). An address says ids, never names. */
function viewOf(path: string): View | null {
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

const hereUrl = () => location.pathname + location.search + location.hash;
const stepFocus = (step: StepInput, now: Step): FocusPair | null => (step.focus !== undefined ? step.focus : (now.focus ?? null));
const stepOf = (state: unknown): Step => (state !== null && typeof state === "object" ? (state as Step) : {});
const same = (a: StepInput, b: StepInput) =>
  (a.about === true) === (b.about === true) &&
  (a.inside === true) === (b.inside === true) &&
  (a.open === true) === (b.open === true) &&
  a.app === b.app &&
  (a.focus?.[0] ?? "") === (b.focus?.[0] ?? "") &&
  (a.focus?.[1] ?? "") === (b.focus?.[1] ?? "");
/** How far into the history the step shown is (UX18). */
let position = 0;
/** The step shown: how far into the history, and whether it was come to by going down a stack. */
let current: Step = {};
/** In-memory trail of visited history positions, used by LV7 to step back cleanly without leaving gone entries behind. */
const trail = new Map<number, { path: string; stepped: boolean; focus: string | null }>();
/** One-shot polite status notice carried across a programmatic `history.go(-delta)` step-up (LV7). */
let pendingLiveNotice: string | null = null;
/** One-shot flag suppressing stack View Transitions on live-update `history.back()`/`go()` (UX18, LV7). */
let suppressNextMove = false;
/** One-shot replacement after stepping back over consecutive gone entries to replace the earliest gone entry (LV7). */
let pendingReplace: { target: View; message: string; nextWay?: AtomSeen[]; focus?: FocusPair | null } | null = null;

function recordTrail(pos: number, path: string, step: Step): void {
  trail.set(pos, { path, stepped: stepped(step), focus: step.focus?.[0] ?? null });
  // Prune any forward positions truncated by a new push or replace.
  for (const key of trail.keys()) {
    if (key > pos) trail.delete(key);
  }
}

/** Single history step-writer: carries `focus` unless explicitly set or cleared (`null`). */
export function writeStep(mode: "replace" | "push", path: string, step: StepInput, url = path, scroll?: Scrolls): Step {
  const now = stepOf(history.state);
  const carry = stepFocus(step, now);
  const next: Step = { ...step } as Step;
  if (carry) next.focus = carry;
  else delete next.focus;
  for (const k in next) if (next[k as keyof Step] === undefined) delete next[k as keyof Step];
  if (mode === "push") {
    history.replaceState(scroll !== undefined ? { ...now, scroll } : now, "", location.pathname);
    history.pushState(next, "", url);
  } else {
    history.replaceState(next, "", url);
  }
  current = stepOf(history.state);
  recordTrail(current.pos ?? position, path, current);
  return current;
}

/**
 * UX18: back from a step come to by going down a stack slides up, and forward to one slides
 * down; any other back or forward (a place, an app, an ⓘ, an atom opened from ⌘K) is at once.
 */
function moveOf(to: Step): Move | null {
  if (current.pos === undefined || to.pos === undefined || to.pos === current.pos) return null;
  if ((current.focus?.[0] ?? null) !== (to.focus?.[0] ?? null)) return "focus";
  if (to.pos < current.pos) return current.down === true ? "up" : null;
  return to.down === true ? "down" : null;
}

/** Whether a step is over the view its address says: back closes it. */
const stepped = (step: Step) => step.about === true || step.inside === true || step.open === true || step.app !== undefined;

/** SC1: updates fields (such as `chosen`, `scroll`, or clearing `app`) in the current history entry without pushing a new step. */
export function replaceStepState(patch: Partial<StepInput>): void {
  writeStep("replace", location.pathname, { ...stepOf(history.state), ...patch }, hereUrl());
}

/**
 * Goes to a view: its address is written into the history, unless it is the one shown now.
 * `focus` false keeps the focus where it is: a row chosen in a column stays the focus (UX4).
 * `direction`: a move down or up a stack (UX18). `scroll`: where the view left was scrolled,
 * kept for the way back to it (UX5). `before`: what changes with the view, made inside the move,
 * so that what slides away is the view as it was before the press (UX18).
 */
export function go(view: View, step: StepInput = {}, focus = true, direction: Move | null = null, scroll: Scrolls = scrolled(), before?: () => void, forcePush = false): void {
  // A change not drawn yet is made at the address it was for, before the address changes.
  settle();
  const now = stepOf(history.state);
  const f = stepFocus(step, now);
  const next: StepInput = { ...step, focus: f };
  if (view.place === "atoms" && view.id === null && view.bin !== true && f !== null) {
    const last = focusInside.current?.id === f[0] ? focusInside.current.place : null;
    view = { place: "atoms", id: last?.id ?? f[0] };
    if (last && next.chosen === undefined && next.open === undefined) {
      if (last.chosen !== undefined) next.chosen = last.chosen;
      if (last.open !== undefined) next.open = last.open;
    }
  }
  const address = addressOf(view);
  if (!forcePush && address === location.pathname && same(now, next)) {
    writeStep("replace", address, { ...now, ...next });
  } else {
    const sameF = (now.focus?.[0] ?? null) === (f?.[0] ?? null);
    writeStep("push", address, { ...next, ...(sameF ? { from: location.pathname } : {}), pos: ++position, ...(direction === "down" ? { down: true } : {}) }, address, scroll);
  }
  move(direction, () => {
    before?.();
    return show(view, next as Step, focus);
  });
}

/** Replaces the current history step with `view` without pushing a new Back entry (e.g. arrow-key browsing in List-Detail). */
export function replaceView(view: View, step: StepInput = {}, focus = false): void {
  settle();
  const address = addressOf(view);
  writeStep("replace", address, { ...stepOf(history.state), ...step });
  void show(view, step as Step, focus);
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
  writeStep("replace", address, { pos: position });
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

let cachedRoutes: typeof import("./address-routes") | null = null;

export { currentVisit } from "./state";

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

function syncPath(view: View): void {
  const a = addressOf(view);
  if (a !== location.pathname) writeStep("replace", a, stepOf(history.state));
}

function resolveStepFocus(who: string | null, fromPop: boolean, fromLoad: boolean): FocusPair | null {
  const st = stepOf(history.state);
  const has = "focus" in st && st.focus !== undefined;
  const next = has ? validFocus(st.focus, who) : !fromPop && fromLoad ? readStoredFocus(who) : null;
  if ((has && next === null) || (!has && next !== null)) {
    writeStep("replace", location.pathname, { ...st, focus: next }, hereUrl());
  }
  return next;
}

/**
 * Shows the view an address says, with what its step holds. What it shows is asked anew (SC2):
 * an atom and each atom above it; one that is not there, or that the one who signed in may not
 * see, or under one they may not see, shows Atoms' first level, saying so, with the same words.
 * Where Atom cannot be reached, it says that instead, and keeps the address.
 */
export async function show(view: View | null, step: Step = {}, focus = true, fromPop = false, fromLoad = false): Promise<void> {
  navMoved = false;
  watchUserMove();
  const fa = place.value === "atoms" && !atomsBin.value ? focusedAtomOn(way.value) : null;
  if (fa !== null) {
    focusInside.current = { id: fa.id, place: { id: way.value.at(-1)!.id, chosen: chosenId.value, open: atomsOpen.value } };
  }
  const now = bumpVisit();
  const who = me.value?.id ?? null;
  const prevFocusId = focusOn.value?.id ?? null;
  const suppressAnnounce = fromPop && suppressPopFocusAnnounce;
  if (fromPop) suppressPopFocusAnnounce = false;
  const nextFocus = resolveStepFocus(who, fromPop, fromLoad);
  // Hold the unfocused page only when Atoms is not yet drawn or the Focus head chunk is still missing.
  const keepDrawnAtoms = place.value === "atoms" && !atomsBin.value && way.value.length > 0 && cachedRoutes !== null && focusHead.value !== null;
  focusLoading.value = view?.place === "atoms" && view.bin !== true && nextFocus !== null && !keepDrawnAtoms;
  try {
    await runShow(view, step, focus, fromPop, now, who, nextFocus, prevFocusId);
    if (fromPop && !suppressAnnounce && currentVisit() === now) {
      const afterFocusId = focusOn.value?.id ?? null;
      if (afterFocusId !== prevFocusId) {
        if (afterFocusId !== null) {
          const focused = focusedAtomOn(way.value);
          if (focused !== null) {
            const name = nameHooks.nameOf?.(focused) ?? (me.value?.directory === focused.id ? "My Atoms" : focused.name);
            announce(`Focus on ${asShown(name)}`);
          }
        } else if (notice.value === null) {
          announce("Left Focus");
        }
      }
    }
  } finally {
    if (currentVisit() === now) focusLoading.value = false;
  }
}

async function runShow(
  view: View | null,
  step: Step,
  focus: boolean,
  fromPop: boolean,
  now: number,
  who: string | null,
  nextFocus: FocusPair | null,
  prevFocusId: string | null,
): Promise<void> {
  if (view?.place !== "atoms" || view.bin === true) setFocus(nextFocus);
  const first = now === 1 || !focus;
  lateFocusOrigin.current = typeof document !== "undefined" ? document.activeElement : null;
  pendingFocusViewBtn.value = null;
  pendingFocus = false;
  seeking.value = false;
  if (asking.value !== null) {
    // UX11: leaving a consent question ends the question and cancels its opening.
    asking.value = null;
    cancelOpeningsIfLoaded();
  }
  finding.value = false;
  commandSheet.value = null;
  stepPopPending.value = false;
  if (pendingLiveNotice === null || notice.value?.text !== pendingLiveNotice || notice.value.tone !== "info" || notice.value.action !== undefined) {
    notice.value = null;
  }
  if (
    pendingOpenMode.value !== null &&
    (view?.place !== "atoms" || view.bin === true || (view.id !== pendingOpenMode.value.id && step.chosen !== pendingOpenMode.value.id))
  ) {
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
  const focusChanged = prevFocusId !== (nextFocus?.[0] ?? null);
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
    pendingFocusChosen.value = fromPop && focusChanged && typeof step.chosen !== "string" ? false : {};
  } else if (view?.place === "atoms" && view.bin !== true && focus) {
    // Explicit title-focusing navigation (breadcrumb click, live step-up, sidebar Atoms): do not retain stale row focus.
    pendingFocusChosen.value = false;
  }
  if (view === null) {
    writeStep("replace", "/", { pos: position });
    view = { place: "home" };
  }
  const leaveOpened =
    (step.app === undefined || opened.value?.app.id !== step.app) &&
    step.app === undefined &&
    !(
      opened.value?.embedded === true &&
      view.place === "atoms" &&
      step.about !== true &&
      step.inside !== true &&
      !leavingOpen &&
      (step.open === true || embeddedExplorerActive.value) &&
      (step.open === true || step.chosen === opened.value.atom.id)
    );
  const inEmbeddedStep =
    view.place === "atoms" &&
    step.about !== true &&
    step.inside !== true &&
    !leavingOpen &&
    (step.open === true || embeddedExplorerActive.value);
  if (leaveOpened && !(inEmbeddedStep && opened.value === null)) {
    cancelOpeningsIfLoaded();
  }
  // MK6: a move's Banner goes when the view changes.
  if (movedBanner.value !== null && movedBanner.value.at !== addressOf(view)) movedBanner.value = null;
  const carriedNotice = pendingLiveNotice;
  pendingLiveNotice = null;
  // Paired with the visit check in `stale()` (`src/shell/live-sync.ts`): known-way steps leave
  // `seeking` false so `atoms-store` keeps unwatched listings; `stale()` re-queues overtaken runs.
  const needSeek =
    view.place === "atoms" &&
    view.bin !== true &&
    !(cachedRoutes !== null && view.id !== null && step.app === undefined && way.value.some(a => a.id === view.id));
  batch(() => {
    seeking.value = needSeek;
    place.value = view.place;
    inspecting.value = step.about === true;
    looking.value = step.inside === true;
    scrollTo.value = scrollsOf(step.scroll);
    if (leaveOpened) {
      opened.value = null;
      notifyDrawnClosedIfLoaded();
      changedWhileReading.value = null;
    }
  });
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
    const prevAgent = youAgent.value;
    const nextAgent = view.agent ?? null;
    const nextEntry = nextAgent !== null ? "agents" : (view.entry ?? null);
    if (prevAgent !== nextAgent) youAgentTitle.value = null;
    youAgent.value = nextAgent;
    youEntry.value = nextEntry;
    if (nextAgent !== null && !first && focus && (!sideBar.value || !fromPop)) {
      pendingFocusListDetail.value = { kind: "agent-title", id: nextAgent };
    } else if (prevAgent !== null && nextAgent === null && nextEntry === "agents" && !first && focus) {
      pendingFocusListDetail.value = { kind: "agent-row", id: prevAgent };
    } else if (sideBar.value && (now === 1 || fromPop)) {
      pendingFocusListDetail.value = true;
    } else if (focus) {
      pendingFocusListDetail.value = false;
    }
    syncPath(view);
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
    syncPath(view);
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
    syncPath(view);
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
    syncPath(view);
    finish(first);
    return;
  }
  activityTitle.value = null;
  if (view.place === "waiting") {
    site.value = null;
    syncPath(view);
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
    syncPath(view);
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
    await routes.showAtoms(view, step, now, who, first, finish, nextFocus);
    return;
  }
  syncPath(view);
  finish(first);
}

/** Updates `document.title` for the current view (UX4, LV7, AS11); non-Home titles live in `address-routes.ts` (SH4). */
export function syncDocumentTitle(): void {
  if (place.value === "home") {
    document.title = "Home – avioos";
    return;
  }
  if (cachedRoutes !== null) {
    document.title = cachedRoutes.titleOf();
    return;
  }
  const now = currentVisit();
  const who = me.value?.id ?? null;
  void import("./address-routes").then(
    m => {
      cachedRoutes = m;
      if (_nav.isCurrent(now) && me.value?.id === who) document.title = m.titleOf();
    },
    () => {
      if (_nav.isCurrent(now) && me.value?.id === who) document.title = "avioos";
    },
  );
}

let pendingFocus = false;
let navMoved = false;
let listeningMove = false;

function onUserMove(ev: Event): void {
  if (!ev.isTrusted) return;
  if (ev.type === "keydown" && (ev as KeyboardEvent).key !== "Tab") return;
  navMoved = true;
}

function watchUserMove(): void {
  if (listeningMove || typeof document === "undefined") return;
  listeningMove = true;
  document.addEventListener("keydown", onUserMove, true);
  document.addEventListener("pointerdown", onUserMove, true);
}

/** Cancels any deferred title focus so programmatic row focus after failed Forward or Don't allow wins. */
export function clearPendingFocus(): void {
  pendingFocus = false;
}

/** UX4: a title that had the focus is about to be replaced (a waiting view's): the title drawn in its place takes it. */
export function passTitleFocusOn(): void {
  const active = document.activeElement;
  if (active === null || active === document.body || active !== findViewTitle()) return;
  navMoved = false;
  watchUserMove();
  pendingFocus = true;
  setTimeout(refocusPending);
}

/** Focuses the active view title once a lazy-loaded view mounts after navigation (UX4, SH4). */
export function refocusPending(): void {
  if (!pendingFocus) return;
  if (pendingFocusChosen.value || pendingFocusListDetail.value || pendingOpenMode.value?.mode === "edit") {
    pendingFocus = false;
    return;
  }
  const target = findViewTitle();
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
    const at = document.activeElement;
    const kept =
      navMoved &&
      at !== null &&
      at !== document.body &&
      at !== document.documentElement &&
      at !== lateFocusOrigin.current &&
      !at.matches(".pane");
    pendingFocus = false;
    if (!kept) target.focus({ preventScroll: true });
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

/** Current history entry position index. */
export const currentPos = (): number => current.pos ?? position;

/** True when Back returns immediately from Focus entry to a non-Focus history step. */
export const canBackLeaveFocus = (entryPos: number): boolean => {
  const p = current.pos ?? position;
  if (p !== entryPos) return false;
  const prev = trail.get(p - 1);
  return prev !== undefined && prev.focus === null;
};

/** Returns true when the immediately preceding in-tab history entry matches `pathname` (non-stepped, same Focus). */
export function canGoBackTo(pathname: string): boolean {
  const nowPos = current.pos ?? position;
  const prev = trail.get(nowPos - 1);
  return prev !== undefined && prev.path === pathname && !prev.stepped && prev.focus === (current.focus?.[0] ?? null);
}

/** Replaces the current history pathname while keeping `trail` in sync (used for LV7 `mineOnly` and AS13/AS14). */
export function replacePath(pathname: string, cleanStep = false): void {
  const now = stepOf(history.state);
  const nowPos = current.pos ?? position;
  writeStep("replace", pathname, cleanStep ? { pos: nowPos } : now);
}

/** True while `stepUpFromGone`'s programmatic `history.go(...)` is waiting for its `popstate` event (LV7). */
export const stepPopPending = signal(false);

/** Internal bridge for lazily loaded `address-routes.ts` (SH4). */
export const _nav = {
  trail,
  stepOf,
  position: () => position,
  nowPos: () => current.pos ?? position,
  isCurrent: (now: number) => now === currentVisit(),
  clearPendingFocus: () => {
    pendingFocus = false;
  },
  setPendingLiveNotice: (msg: string | null) => {
    pendingLiveNotice = msg;
  },
  setSuppressNextMove: (v: boolean) => {
    suppressNextMove = v;
  },
  setPendingReplace: (r: { target: View; message: string; nextWay?: AtomSeen[]; focus?: FocusPair | null } | null) => {
    pendingReplace = r;
  },
  setStepPopPending: (v: boolean) => {
    stepPopPending.value = v;
  },
  suppressNextPopFocusAnnounce: () => {
    suppressPopFocusAnnounce = true;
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
  if (first.pos === undefined) writeStep("replace", location.pathname, { ...first, pos: 0 }, hereUrl());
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
      writeStep("replace", targetAddress, { pos: position, ...(replace.focus !== undefined ? { focus: replace.focus } : {}) });
      if (me.value === null) {
        stepPopPending.value = false;
        return;
      }
      if (replace.target.place === "sites") site.value = null;
      else if (replace.target.place === "activity") {
        activity.value = { tab: replace.target.tab, id: replace.target.id };
        activityTitle.value = null;
      } else if (replace.target.place === "atoms" && replace.nextWay !== undefined) way.value = replace.nextWay;
      pendingLiveNotice = replace.message;
      move(null, () => show(replace.target, {}));
      stepPopPending.value = false;
      return;
    }
    // A way back the browser drew itself (a swipe) is not drawn again (UX18).
    const drawn = (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true;
    const direction = drawn || noSlide ? null : moveOf(step);
    current = step;
    trail.set(position, { path: location.pathname, stepped: stepped(step), focus: step.focus?.[0] ?? null });
    if (me.value === null) {
      stepPopPending.value = false;
      return;
    }
    const isLiveStepUp = pendingLiveNotice !== null;
    const view = viewOf(location.pathname);
    const nextStep = isLiveStepUp && view?.place === "atoms" ? { ...step, chosen: null, open: false } : step;
    move(direction, () => show(view, nextStep, true, !isLiveStepUp));
    stepPopPending.value = false;
  });
}

let suppressPopFocusAnnounce = false;

/** Clears the in-memory history trail and invalidates any in-flight `show`/`reopen` on sign-out (SC3). */
export function forgetTrail(): void {
  bumpVisit();
  drop();
  cancelOpeningsIfLoaded();
  trail.clear();
  pendingLiveNotice = null;
  suppressNextMove = false;
  suppressPopFocusAnnounce = false;
  pendingReplace = null;
  stepPopPending.value = false;
  pendingFocus = false;
}

/** The view of the address the page was opened at, with its step. */
export const showAddress = (): Promise<void> => show(viewOf(location.pathname), stepOf(history.state), true, false, true);

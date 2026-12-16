// SC1 to SC3: the shell's addresses. A view has an address, written into the browser's history
// as one goes; back, forward, a reload and a link show the view their address says, asked of
// the API anew. An app open on an atom, the inspector of a folder where Atoms is a stack, and
// the list inside a document there (UX13), are steps of the history at the atom's address:
// back closes them. Going up a stack by its
// way back takes the step the browser's back would, and never adds one.

import { api } from "./api";
import { activeAsk, activeAskGone, asksList, clearAskDraftsForRun, fetchAskById, loadAsks } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { focusViewTitle } from "./live";
import { nameOf } from "./names";
import { movedBanner, sheetOpen } from "./announce";
import { drop, move, settle, type Move } from "./motion";
import { scrolled, scrollsOf, type Scrolls } from "./panes";
import { activity, activityTitle, asking, chosenApp, finding, gatewayId, inspecting, looking, me, notice, opened, place, scrollTo, seeking, site, tries, way, type ActivityTab, type AtomSeen } from "./state";
import { ASK_LINK_GONE, LINK_GONE, said } from "./words";

/** A view an address says. */
export type View =
  | { place: "home" }
  | { place: "you" }
  | { place: "waiting"; id: string | null }
  | { place: "atoms"; id: string | null }
  | { place: "sites"; id: string | null }
  | { place: "activity"; tab: ActivityTab; id: string | null };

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
  /** The address of the step this one was gone to from, by the shell. */
  from?: string;
  /** Where each pane was scrolled when it was left, the page on a phone (UX5, UX20). */
  scroll?: Scrolls;
  /** How far into the history this step is: back is to a smaller one, forward to a larger (UX18). */
  pos?: number;
  /** This step was come to by going down a stack: back from it slides up, forward to it down (UX18). */
  down?: boolean;
}

/** The view an address says; null where it says none (SC1). An address says ids, never names. */
export function viewOf(path: string): View | null {
  const parts = path.replace(/\/+$/, "").split("/").slice(1);
  if (parts.length === 0) return { place: "home" };
  if (parts.length === 1 && parts[0] === "you") return { place: "you" };
  if (parts[0] === "activity") {
    if (parts.length === 1) return { place: "activity", tab: "runs", id: null };
    if (parts.length === 2 && (parts[1] === "triggers" || parts[1] === "processes")) return { place: "activity", tab: parts[1], id: null };
    if (parts.length === 3 && (parts[1] === "runs" || parts[1] === "triggers")) {
      try {
        const id = decodeURIComponent(parts[2]!);
        return id === "" ? null : { place: "activity", tab: parts[1], id };
      } catch {
        return null;
      }
    }
    return null;
  }
  if ((parts[0] !== "atoms" && parts[0] !== "sites" && parts[0] !== "waiting") || parts.length > 2) return null;
  const kind = parts[0];
  if (parts.length === 1) return { place: kind, id: null };
  try {
    const id = decodeURIComponent(parts[1]!);
    return id === "" ? null : { place: kind, id };
  } catch {
    return null;
  }
}

/** The address of a view: one's own directory is `/atoms` where it is all the first level holds (UX9). */
export function addressOf(view: View): string {
  if (view.place === "home") return "/";
  if (view.place === "you") return "/you";
  if (view.place === "activity") {
    if (view.tab === "processes") return "/activity/processes";
    if (view.tab === "triggers") return view.id === null ? "/activity/triggers" : `/activity/triggers/${encodeURIComponent(view.id)}`;
    return view.id === null ? "/activity" : `/activity/runs/${encodeURIComponent(view.id)}`;
  }
  if (view.place === "atoms" && view.id !== null && view.id === me.value?.directory && mineOnly.value) return "/atoms";
  return view.id === null ? `/${view.place}` : `/${view.place}/${encodeURIComponent(view.id)}`;
}

/** The view shown now. */
export function here(): View {
  if (place.value === "waiting") return { place: "waiting", id: activeAsk.value?.run.id ?? null };
  if (place.value === "atoms") return { place: "atoms", id: way.value.at(-1)?.id ?? null };
  if (place.value === "sites") return { place: "sites", id: site.value?.id ?? null };
  if (place.value === "activity") return { place: "activity", tab: activity.value.tab, id: activity.value.id };
  return { place: place.value };
}

const stepOf = (state: unknown): Step => (state !== null && typeof state === "object" ? (state as Step) : {});
const same = (a: Step, b: Step) => (a.about === true) === (b.about === true) && (a.inside === true) === (b.inside === true) && a.app === b.app;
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
const stepped = (step: Step) => step.about === true || step.inside === true || step.app !== undefined;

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
  const upSlide = slide ?? (view.place === "atoms" || view.place === "waiting" || view.place === "activity");
  move(upSlide ? "up" : null, () => show(view, {}));
}

/** Goes back a step where this one is of the history, else to the view with no such step. */
export function closeStep(): void {
  settle();
  if (stepped(stepOf(history.state))) history.back();
  else void show(here(), {});
}

let showing = 0;

/**
 * Shows the view an address says, with what its step holds. What it shows is asked anew (SC2):
 * an atom and each atom above it; one that is not there, or that the one who signed in may not
 * see, or under one they may not see, shows Atoms' first level, saying so, with the same words.
 * Where Atom cannot be reached, it says that instead, and keeps the address.
 */
export async function show(view: View | null, step: Step = {}, focus = true): Promise<void> {
  const now = ++showing;
  const who = me.value?.id ?? null;
  const first = now === 1 || !focus;
  pendingFocus = false;
  seeking.value = false;
  asking.value = null;
  finding.value = false;
  notice.value = null;
  if (view?.place !== "home") chosenApp.value = null;
  if (step.app === undefined || opened.value?.app.id !== step.app) opened.value = null;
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
    const existing = asksList.value?.find(a => a.run.id === view.id);
    if (existing !== undefined) {
      activeAsk.value = existing;
      activeAskGone.value = false;
      finish(first);
      return;
    }
    // AS5, AS13, AS14: deep link past page 1 (or cold open) fetches single ask via GET /api/v1/me/asks/<id>.
    activeAsk.value = null;
    activeAskGone.value = false;
    seeking.value = true;
    const found = await fetchAskById(view.id);
    if (now !== showing || me.value === null || me.value.id !== who) return;
    pendingFocus = false;
  seeking.value = false;
    if (found === "unreachable") {
      // AS14, SC2: keep `/waiting/<id>` URL when Atom is unreachable so "Try again" retries the link.
      notice.value = { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
    if (found === null) {
      // AS14, SC2: stale deep link replaces URL with `/waiting`, clears any draft, and shows one calm info banner.
      clearAskDraftsForRun(view.id);
      history.replaceState({ pos: position }, "", "/waiting");
      current = stepOf(history.state);
      recordTrail(current.pos ?? position, "/waiting", current);
      if (asksList.value === null) void loadAsks();
      notice.value = { text: ASK_LINK_GONE, tone: "info" };
      finish(first);
      return;
    }
    activeAsk.value = found;
    activeAskGone.value = false;
    finish(first);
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
    if (site.value?.id !== view.id) {
      seeking.value = true;
      const found = await siteTo(view.id);
      if (now !== showing || me.value === null || me.value.id !== who) return;
      pendingFocus = false;
  seeking.value = false;
      if (found === "unreachable" || found === null) {
        site.value = null;
        if (found === null) history.replaceState({ pos: position }, "", "/sites");
        notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
        finish(first);
        return;
      }
      site.value = found;
    }
    finish(first);
    return;
  }
  site.value = null;
  // UX9: Atoms' first level, asked anew where it is shown, and once before an atom of it; the way
  // to that atom asked with it, not after it (UX5).
  let early: Promise<AtomSeen[] | null | "unreachable"> | undefined;
  if (view.place === "atoms" && (view.id === null || levels.value === null)) {
    seeking.value = true;
    if (view.id !== null && way.value.every(atom => atom.id !== view.id)) early = wayTo(view.id);
    const got = await firstLevel();
    if (now !== showing || me.value?.id !== who) return;
    pendingFocus = false;
  seeking.value = false;
    if (got === "unreachable") {
      way.value = [];
      notice.value = { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
  }
  if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
  if (view.place !== "atoms") {
    finish(first);
    return;
  }
  if (view.id === null) {
    // My Atoms alone: `/atoms` is what is in it.
    way.value = mineOnly.value ? [levels.value!.mine!] : [];
    finish(first);
    return;
  }
  const id = view.id;
  const known = way.value.findIndex(atom => atom.id === id);
  if (known !== -1) way.value = way.value.slice(0, known + 1);
  else {
    seeking.value = true;
    const found = await (early ?? wayTo(id));
    // A later showing (another click, back again), or another who signed in, is the one drawn.
    if (now !== showing || me.value?.id !== who) return;
    pendingFocus = false;
  seeking.value = false;
    if (found === "unreachable" || found === null) {
      // The first level, saying so: where it is My Atoms alone, what is in it (UX9).
      way.value = found === null && mineOnly.value ? [levels.value!.mine!] : [];
      inspecting.value = false;
      looking.value = false;
      if (found === null) history.replaceState({ pos: position }, "", "/atoms");
      notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
    way.value = found;
  }
  finish(first);
  if (step.app !== undefined) await import("./opening").then(m => m.reopen(step.app!, way.value.at(-1)!, () => now === showing));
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
          ? titleSay(activeAsk.value.say)
          : "Waiting"
        : place.value === "activity"
          ? activity.value.id !== null && activityTitle.value !== null
            ? activityTitle.value
            : activity.value.tab === "triggers"
              ? "Triggers – Activity"
              : activity.value.tab === "processes"
                ? "Processes – Activity"
                : "Activity"
          : place.value === "you"
            ? "You"
            : place.value === "sites"
              ? (site.value?.name ?? "Sites")
              : last === undefined
                ? "Atoms"
                : nameOf(last);
  document.title = `${name} – Atom`;
}

let pendingFocus = false;

/** Focuses the active view title once a lazy-loaded view mounts after navigation (UX4, SH4). */
export function refocusPending(): void {
  if (!pendingFocus) return;
  const target =
    document.querySelector<HTMLElement>(".main .home-title, .main .ask-title, .main .activity-title") ??
    document.querySelector<HTMLElement>(".main h1.top-bar-title");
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
  if (!first) {
    pendingFocus = true;
    setTimeout(refocusPending);
  } else {
    pendingFocus = false;
  }
}

/**
 * SC4, SC5: a host under `gateway` that the one who signed in may get; null where none is there,
 * it is not a host under `gateway`, or it may not be seen; "unreachable" where Atom was not.
 */
async function siteTo(id: string): Promise<AtomSeen | null | "unreachable"> {
  const [root, atom] = await Promise.all([api<AtomSeen>("/api/v1/urn/gateway"), api<AtomSeen & { parent_id: string | null }>(`/api/v1/atoms/${encodeURIComponent(id)}`)]);
  if (root.status === 0 || atom.status === 0) return "unreachable";
  if (root.ok && root.data !== null) gatewayId.value = root.data.id;
  if (!root.ok || root.data === null || !atom.ok || atom.data === null) return null;
  if (atom.data.parent_id !== root.data.id) return null;
  return atom.data;
}

/**
 * The way to an atom, from a root down, or from one's own directory for an atom in it (UX9:
 * what is above it is neither drawn nor asked): the atom asked first, for its path, then each
 * above it, together. Null where one is not there or not to be seen; "unreachable" where Atom
 * was not.
 */
export async function wayTo(id: string, passive = false): Promise<AtomSeen[] | null | "unreachable"> {
  const opts = passive ? { passive: true } : {};
  const atom = await api<AtomSeen & { path: string[] }>(`/api/v1/atoms/${encodeURIComponent(id)}`, opts);
  // LV6: passive refreshes treat only 404/403 as gone; transient 429/401/5xx/0 leave the view untouched.
  if (atom.status === 0 || atom.status >= 500 || (passive && atom.status !== 404 && atom.status !== 403 && !atom.ok)) return "unreachable";
  if (!atom.ok || atom.data === null) return null;
  const own = me.value?.directory ?? null;
  const from = own === null ? 0 : Math.max(0, atom.data.path.indexOf(own));
  const above = await Promise.all(atom.data.path.slice(from, -1).map(each => api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(each)}`, opts)));
  if (above.some(one => one.status === 0 || one.status >= 500 || (passive && one.status !== 404 && one.status !== 403 && !one.ok))) return "unreachable";
  if (above.some(one => !one.ok || one.data === null)) return null;
  return [...above.map(one => one.data!), atom.data];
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

/**
 * LV7: steps up cleanly when the viewed atom or host disappears or loses access, without leaving
 * the gone entry, any skipped dead ancestors, or any overlay over it behind in Back history.
 */
export function stepUpFromGone(target: View, gone: string | readonly string[], message: string, nextWay?: AtomSeen[]): void {
  const targetAddress = addressOf(target);
  const goneSet = new Set(typeof gone === "string" ? [gone] : gone);
  const nowPos = current.pos ?? position;
  // Walk back over consecutive gone entries to see if we arrived straight from `targetAddress`,
  // or how many consecutive gone entries lie directly behind the current position.
  let delta = 0;
  let goneSteps = 0;
  for (let p = nowPos - 1; p >= 0; p--) {
    const entry = trail.get(p);
    if (!entry) break;
    if (goneSet.has(entry.path)) {
      goneSteps++;
      continue;
    }
    if (entry.path === targetAddress && !entry.stepped) {
      delta = nowPos - p;
    }
    break;
  }
  inspecting.value = false;
  looking.value = false;
  opened.value = null;
  asking.value = null;
  if (target.place === "sites") {
    site.value = null;
  } else if (target.place === "activity") {
    activity.value = { tab: target.tab, id: target.id };
    activityTitle.value = null;
  } else if (target.place === "atoms" && nextWay !== undefined) {
    way.value = nextWay;
  }
  if (delta > 0) {
    pendingLiveNotice = message;
    suppressNextMove = true;
    history.go(-delta);
    return;
  }
  if (goneSteps > 0) {
    // Step back to the earliest consecutive gone entry and replace it with `targetAddress` on popstate
    // so neither the gone atom/ancestor nor any overlay over it remains one step behind in Back history.
    pendingReplace = { target, message, nextWay };
    suppressNextMove = true;
    history.go(-goneSteps);
    return;
  }
  if (target.place === "atoms" && nextWay === undefined) {
    way.value = target.id === null && mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
  }
  history.replaceState({ pos: nowPos }, "", targetAddress);
  current = stepOf(history.state);
  recordTrail(nowPos, targetAddress, current);
  notice.value = { text: message, tone: "info" };
  syncDocumentTitle();
  focusViewTitle();
}

/**
 * LV7, SH16: closes an open app whose app was revoked or no longer opens its atom, returning to
 * the atom's view without leaving the app step behind in Back history.
 */
export function leaveRevokedApp(atom: AtomSeen, message: string): void {
  const atomAddress = addressOf({ place: "atoms", id: atom.id });
  const now = stepOf(history.state);
  const nowPos = current.pos ?? position;
  const prev = trail.get(nowPos - 1);
  opened.value = null;
  inspecting.value = false;
  looking.value = false;
  if (now.app !== undefined && prev !== undefined && prev.path === atomAddress && !prev.stepped) {
    pendingLiveNotice = message;
    suppressNextMove = true;
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.app;
  history.replaceState(clean, "", atomAddress);
  current = stepOf(history.state);
  recordTrail(nowPos, atomAddress, current);
  notice.value = { text: message, tone: "info" };
  syncDocumentTitle();
  focusViewTitle();
}

/** LV7: leaves a stack document's `{ inside: true }` list calmly to its inspector when its last child is removed. */
export function leaveEmptyDocumentList(atom: AtomSeen): void {
  const atomAddress = addressOf({ place: "atoms", id: atom.id });
  const now = stepOf(history.state);
  const nowPos = current.pos ?? position;
  const prev = trail.get(nowPos - 1);
  looking.value = false;
  if (now.inside === true && prev !== undefined && prev.path === atomAddress && !prev.stepped) {
    // UX18, LV7: suppress stack slide transition on a live update.
    suppressNextMove = true;
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.inside;
  history.replaceState(clean, "", atomAddress);
  current = stepOf(history.state);
  recordTrail(nowPos, atomAddress, current);
}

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
    const view = viewOf(location.pathname);
    move(direction, () => show(view, step));
  });
}

/** Clears the in-memory history trail and invalidates any in-flight `show`/`reopen` on sign-out (SC3). */
export function forgetTrail(): void {
  showing++;
  trail.clear();
  pendingLiveNotice = null;
  suppressNextMove = false;
  pendingReplace = null;
  pendingFocus = false;
}

/** The view of the address the page was opened at, with its step. */
export const showAddress = (): Promise<void> => show(viewOf(location.pathname), stepOf(history.state));

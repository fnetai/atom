// SC1 to SC3: the shell's addresses. A view has an address, written into the browser's history
// as one goes; back, forward, a reload and a link show the view their address says, asked of
// the API anew. An app open on an atom, the inspector of a folder where Atoms is a stack, and
// the list inside a document there (UX13), are steps of the history at the atom's address:
// back closes them. Going up a stack by its
// way back takes the step the browser's back would, and never adds one.

import { api } from "./api";
import { firstLevel, levels, mineOnly } from "./first-level";
import { nameOf } from "./names";
import { drop, move, settle, type Move } from "./motion";
import { reopen } from "./opening";
import { asking, chosenApp, finding, inspecting, looking, me, notice, opened, place, scrollTo, seeking, site, tries, way, type AtomSeen } from "./state";
import { LINK_GONE, said } from "./words";

/** A view an address says. */
export type View = { place: "home" } | { place: "you" } | { place: "atoms"; id: string | null } | { place: "sites"; id: string | null };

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
  /** Where the page was scrolled when it was left (UX5). */
  scroll?: number;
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
  if ((parts[0] !== "atoms" && parts[0] !== "sites") || parts.length > 2) return null;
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
  if (view.place === "atoms" && view.id !== null && view.id === me.value?.directory && mineOnly.value) return "/atoms";
  return view.id === null ? `/${view.place}` : `/${view.place}/${encodeURIComponent(view.id)}`;
}

/** The view shown now. */
export function here(): View {
  if (place.value === "atoms") return { place: "atoms", id: way.value.at(-1)?.id ?? null };
  if (place.value === "sites") return { place: "sites", id: site.value?.id ?? null };
  return { place: place.value };
}

const stepOf = (state: unknown): Step => (state !== null && typeof state === "object" ? (state as Step) : {});
const same = (a: Step, b: Step) => (a.about === true) === (b.about === true) && (a.inside === true) === (b.inside === true) && a.app === b.app;
/** How far into the history the step shown is (UX18). */
let position = 0;
/** The step shown: how far into the history, and whether it was come to by going down a stack. */
let current: Step = {};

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
export function go(view: View, step: Step = {}, focus = true, direction: Move | null = null, scroll = window.scrollY, before?: () => void): void {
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
  move(direction, () => {
    before?.();
    return show(view, step, focus);
  });
}

/**
 * Goes up, to a view above the one shown: back, where the shell came from there, so that the
 * browser's back and the shell's agree; else the step shown now becomes that view.
 */
export function up(view: View): void {
  settle();
  const address = addressOf(view);
  const now = stepOf(history.state);
  if (now.from === address && !stepped(now)) {
    history.back();
    return;
  }
  history.replaceState({ pos: position }, "", address);
  current = stepOf(history.state);
  move(view.place === "atoms" ? "up" : null, () => show(view, {}));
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
  place.value = view.place;
  inspecting.value = step.about === true;
  looking.value = step.inside === true;
  scrollTo.value = step.scroll ?? 0;
  if (view.place === "sites") {
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
    if (view.id === null) {
      site.value = null;
      shown(first);
      return;
    }
    if (site.value?.id !== view.id) {
      seeking.value = true;
      const found = await siteTo(view.id);
      if (now !== showing || me.value === null || me.value.id !== who) return;
      seeking.value = false;
      if (found === "unreachable" || found === null) {
        site.value = null;
        if (found === null) history.replaceState({ pos: position }, "", "/sites");
        notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
        shown(first);
        return;
      }
      site.value = found;
    }
    shown(first);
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
    seeking.value = false;
    if (got === "unreachable") {
      way.value = [];
      notice.value = { text: said("network.failed"), tone: "failure" };
      shown(first);
      return;
    }
  }
  if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
  if (view.place !== "atoms") {
    shown(first);
    return;
  }
  if (view.id === null) {
    // My Atoms alone: `/atoms` is what is in it.
    way.value = mineOnly.value ? [levels.value!.mine!] : [];
    shown(first);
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
    seeking.value = false;
    if (found === "unreachable" || found === null) {
      // The first level, saying so: where it is My Atoms alone, what is in it (UX9).
      way.value = found === null && mineOnly.value ? [levels.value!.mine!] : [];
      inspecting.value = false;
      looking.value = false;
      if (found === null) history.replaceState({ pos: position }, "", "/atoms");
      notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
      shown(first);
      return;
    }
    way.value = found;
  }
  shown(first);
  if (step.app !== undefined) await reopen(step.app, way.value.at(-1)!, () => now === showing);
}

/**
 * UX4: the view is named in the page's title (and so in the history's list), and, gone to by a
 * person rather than loaded, a screen reader is told of it: the focus goes to its title.
 */
function shown(first: boolean): void {
  const last = way.value.at(-1);
  const name = place.value === "home" ? "Home" : place.value === "you" ? "You" : place.value === "sites" ? (site.value?.name ?? "Sites") : last === undefined ? "Atoms" : nameOf(last);
  document.title = `${name} – Atom`;
  if (!first) setTimeout(() => document.querySelector<HTMLElement>(".main .home-title, .main .top-bar-title")?.focus({ preventScroll: true }));
}

/**
 * SC4, SC5: a host under `gateway` that the one who signed in may get; null where none is there,
 * it is not a host under `gateway`, or it may not be seen; "unreachable" where Atom was not.
 */
async function siteTo(id: string): Promise<AtomSeen | null | "unreachable"> {
  const [root, atom] = await Promise.all([api<AtomSeen>("/api/v1/urn/gateway"), api<AtomSeen & { parent_id: string | null }>(`/api/v1/atoms/${encodeURIComponent(id)}`)]);
  if (root.status === 0 || atom.status === 0) return "unreachable";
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
async function wayTo(id: string): Promise<AtomSeen[] | null | "unreachable"> {
  const atom = await api<AtomSeen & { path: string[] }>(`/api/v1/atoms/${encodeURIComponent(id)}`);
  if (atom.status === 0) return "unreachable";
  if (!atom.ok || atom.data === null) return null;
  const own = me.value?.directory ?? null;
  const from = own === null ? 0 : Math.max(0, atom.data.path.indexOf(own));
  const above = await Promise.all(atom.data.path.slice(from, -1).map(each => api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(each)}`)));
  if (above.some(one => one.status === 0)) return "unreachable";
  if (above.some(one => !one.ok || one.data === null)) return null;
  return [...above.map(one => one.data!), atom.data];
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
  window.addEventListener("popstate", event => {
    // A change a slide has not drawn yet was for the address left: this one's view is drawn instead.
    drop();
    const step = stepOf(event.state);
    position = step.pos ?? position;
    // A way back the browser drew itself (a swipe) is not drawn again (UX18).
    const drawn = (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true;
    const direction = drawn ? null : moveOf(step);
    current = step;
    if (me.value === null) return;
    const view = viewOf(location.pathname);
    move(direction, () => show(view, step));
  });
}

/** The view of the address the page was opened at, with its step. */
export const showAddress = (): Promise<void> => show(viewOf(location.pathname), stepOf(history.state));

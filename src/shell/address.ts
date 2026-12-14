// SC1 to SC3: the shell's addresses. A view has an address, written into the browser's history
// as one goes; back, forward, a reload and a link show the view their address says, asked of
// the API anew. An app open on an atom, and a phone's inspector of an atom with atoms below
// it, are steps of the history at the atom's address: back closes them.

import { api } from "./api";
import { reopen } from "./opening";
import { asking, inspecting, me, notice, opened, place, seeking, way, type AtomSeen } from "./state";
import { LINK_GONE } from "./words";

/** A view an address says. */
export type View = { place: "home" } | { place: "you" } | { place: "atoms"; id: string | null };

/** What a step of the history holds beside its address. */
export interface Step {
  /** A phone shows the atom's inspector. */
  about?: boolean;
  /** The atom is open in this app (its id). */
  app?: string;
}

/** The view an address says; null where it says none (SC1). An address says ids, never names. */
export function viewOf(path: string): View | null {
  const parts = path.replace(/\/+$/, "").split("/").slice(1);
  if (parts.length === 0) return { place: "home" };
  if (parts.length === 1 && parts[0] === "you") return { place: "you" };
  if (parts[0] !== "atoms" || parts.length > 2) return null;
  if (parts.length === 1) return { place: "atoms", id: null };
  try {
    const id = decodeURIComponent(parts[1]!);
    return id === "" ? null : { place: "atoms", id };
  } catch {
    return null;
  }
}

/** The address of a view. */
export function addressOf(view: View): string {
  if (view.place === "home") return "/";
  if (view.place === "you") return "/you";
  return view.id === null ? "/atoms" : `/atoms/${encodeURIComponent(view.id)}`;
}

/** The view shown now. */
export function here(): View {
  if (place.value === "atoms") return { place: "atoms", id: way.value.at(-1)?.id ?? null };
  return { place: place.value };
}

const stepOf = (state: unknown): Step => (state !== null && typeof state === "object" ? (state as Step) : {});
const same = (a: Step, b: Step) => (a.about === true) === (b.about === true) && a.app === b.app;

/** Goes to a view: its address is written into the history, unless it is the one shown now. */
export function go(view: View, step: Step = {}): void {
  const address = addressOf(view);
  if (address === location.pathname && same(stepOf(history.state), step)) history.replaceState(step, "", address);
  else history.pushState(step, "", address);
  void show(view, step);
}

/** Goes back a step where this one is of the history, else to the view with no such step. */
export function closeStep(): void {
  const step = stepOf(history.state);
  if (step.about === true || step.app !== undefined) history.back();
  else void show(here(), {});
}

let showing = 0;

/**
 * Shows the view an address says, with what its step holds. What it shows is asked anew (SC2):
 * an atom and each atom above it, from the root; one that is not there, or that the one who
 * signed in may not see, shows Atoms at the roots, saying so, with the same words for both.
 */
export async function show(view: View | null, step: Step = {}): Promise<void> {
  const now = ++showing;
  seeking.value = false;
  asking.value = null;
  notice.value = null;
  if (step.app === undefined || opened.value?.app.id !== step.app) opened.value = null;
  if (view === null) {
    history.replaceState(null, "", "/");
    view = { place: "home" };
  } else if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
  place.value = view.place;
  inspecting.value = step.about === true;
  if (view.place !== "atoms") return;
  if (view.id === null) {
    way.value = [];
    return;
  }
  const id = view.id;
  const known = way.value.findIndex(atom => atom.id === id);
  if (known !== -1) {
    way.value = way.value.slice(0, known + 1);
    if (step.app !== undefined) await reopen(step.app, way.value.at(-1)!, () => now === showing);
    return;
  }
  seeking.value = true;
  const found = await wayTo(id);
  // A later showing (another click, back again) is the one drawn.
  if (now !== showing) return;
  seeking.value = false;
  if (found === null) {
    way.value = [];
    inspecting.value = false;
    history.replaceState(null, "", "/atoms");
    notice.value = LINK_GONE;
    return;
  }
  way.value = found;
  if (step.app !== undefined) await reopen(step.app, found.at(-1)!, () => now === showing);
}

/** The way to an atom, from a root down, each asked one by one; null where one is not there or not to be seen. */
async function wayTo(id: string): Promise<AtomSeen[] | null> {
  const atom = await api<AtomSeen & { path: string[] }>(`/api/v1/atoms/${encodeURIComponent(id)}`);
  if (!atom.ok || atom.data === null) return null;
  const above: AtomSeen[] = [];
  for (const each of atom.data.path.slice(0, -1)) {
    const one = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(each)}`);
    if (!one.ok || one.data === null) return null;
    above.push(one.data);
  }
  return [...above, atom.data];
}

/** Back and forward show the view their address says, once someone signed in (SC3 keeps it till then). */
export function follow(): void {
  window.addEventListener("popstate", event => {
    if (me.value !== null) void show(viewOf(location.pathname), stepOf(event.state));
  });
}

/** The view of the address the page was opened at, with its step. */
export const showAddress = (): Promise<void> => show(viewOf(location.pathname), stepOf(history.state));

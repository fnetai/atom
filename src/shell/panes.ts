// UX5, UX20: where each pane was scrolled, kept in a step of the history and put back on the
// way back to it; and the keys that scroll, which scroll a view's main pane on a wide screen,
// where the page itself does not scroll. On a phone, and in a window too short for the side
// bar, the page scrolls as one, and what is kept is where the page was scrolled.

import { scrollTo } from "./state";
import { sideBar } from "./ui/layout";

/** Where the panes of a view were scrolled, by the name of each (`Pane`'s `id`); `page` on a phone. */
export type Scrolls = Record<string, number>;

const PAGE = "page";

/** The panes of the view shown: each `Pane` of the main part of the shell. */
const panes = () => document.querySelectorAll<HTMLElement>(".main [data-pane]");

/** Where the view shown is scrolled now: each pane scrolled on a wide screen, the page on a phone. */
export function scrolled(): Scrolls {
  if (!sideBar.value) return { [PAGE]: window.scrollY };
  const at: Scrolls = {};
  for (const pane of panes()) if (pane.scrollTop > 0) at[pane.dataset.pane!] = pane.scrollTop;
  return at;
}

/** What a step of the history kept of where it was scrolled: a number (the page) before UX20. */
export function scrollsOf(kept: unknown): Scrolls {
  if (typeof kept === "number") return { [PAGE]: kept };
  if (kept === null || typeof kept !== "object") return {};
  const at: Scrolls = {};
  for (const [name, top] of Object.entries(kept)) if (typeof top === "number" && Number.isFinite(top)) at[name] = top;
  return at;
}

/** Puts each pane back where it was scrolled; a pane not said is left where it is (a column still shown keeps its place). */
export function putBack(scrolls: Scrolls): void {
  if (!sideBar.value) {
    window.scrollTo(0, scrolls[PAGE] ?? 0);
    return;
  }
  for (const pane of panes()) {
    const top = scrolls[pane.dataset.pane!];
    if (top !== undefined) pane.scrollTop = top;
  }
}

/** The view's main pane: Atoms' last column, a list beside its detail, Home, a stack's one pane. */
export function mainPane(): HTMLElement | null {
  const main = document.querySelector<HTMLElement>(".main [data-main]");
  if (main?.dataset.main !== "last") return main;
  // Panes side by side whose last is the main one: Atoms' columns.
  const all = main.querySelectorAll<HTMLElement>(":scope > [data-pane]");
  return all[all.length - 1] ?? null;
}

/**
 * UX5, UX20: a pane whose list came after the view was shown (a column of Atoms) goes back to
 * where it was scrolled once its list is there, and the place kept for it is used once.
 */
export function putBackPane(pane: HTMLElement | null): void {
  const kept = scrollTo.value;
  if (kept === null) return;
  if (!sideBar.value) {
    if (kept[PAGE] === undefined) return;
    window.scrollTo(0, kept[PAGE]!);
    const rest = { ...kept };
    delete rest[PAGE];
    scrollTo.value = rest;
    return;
  }
  if (pane === null) return;
  const name = pane.dataset.pane!;
  if (kept[name] === undefined) return;
  pane.scrollTop = kept[name]!;
  const rest = { ...kept };
  delete rest[name];
  scrollTo.value = rest;
}

/** How far a key scrolls: a line, and a page less a little of it, as the browser's own keys do. */
const LINE = 40;
const PAGE_KEPT = 0.875;

/** Whether the focus is on the view's title or on nothing: there the keys that scroll scroll its main pane. */
function onTitle(): boolean {
  const focus = document.activeElement;
  return focus === null || focus === document.body || focus === document.documentElement || focus.matches(".top-bar-title, .home-title, .ask-title, .activity-title");
}

/** Where a key that scrolls takes the pane; null where the key is not one. */
function scrolledBy(event: KeyboardEvent, pane: HTMLElement): number | null {
  const page = pane.clientHeight * PAGE_KEPT;
  if (event.key === " ") return pane.scrollTop + (event.shiftKey ? -page : page);
  if (event.shiftKey) return null;
  if (event.key === "PageDown") return pane.scrollTop + page;
  if (event.key === "PageUp") return pane.scrollTop - page;
  if (event.key === "Home") return 0;
  if (event.key === "End") return pane.scrollHeight;
  if (event.key === "ArrowDown") return pane.scrollTop + LINE;
  if (event.key === "ArrowUp") return pane.scrollTop - LINE;
  return null;
}

/**
 * UX20: on a wide screen, the keys that scroll (Space, Page Up and Down, Home, End, the arrows)
 * scroll the view's main pane where the focus is on its title or on nothing, as they scrolled
 * the page. Answers how to stop listening.
 */
export function scrollKeys(): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (!sideBar.value || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !onTitle()) return;
    const pane = mainPane();
    if (pane === null) return;
    const top = scrolledBy(event, pane);
    if (top === null) return;
    event.preventDefault();
    pane.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

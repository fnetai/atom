// UX1, UX20, UX21: how the shell is laid out, as signals. A phone, or a window less than 700
// CSS pixels wide, or less than 500 tall where it is touched (a phone on its side), is a stack
// with the tab bar; from there a side bar, whole or a rail; Atoms (and every view split in
// panes) in columns where its pane, not the window, is 62.5 rem wide or more. Each is a query of
// the browser's media, kept up to date as the window turns or its text is made larger, and
// held as the screen has them while the page is printed (UX20).

import { computed, signal, type Signal } from "@preact/signals";
import { focusShown } from "../focus";

/** Whether the page is being printed: laid out at the paper's width, which is not the screen's. */
const printing = window.matchMedia("print");
let printed = false;
/** Each query and its signal, read again once printing is done. */
const queries: [MediaQueryList, Signal<boolean>][] = [];

/**
 * A query of the screen as a signal. While the page is printed, the paper's width is not the
 * screen's: the frame is held as the screen has it, so that the view printed is the view seen,
 * never a stack redrawn for the paper and printed before its rows come back.
 */
function matching(query: string): Signal<boolean> {
  const list = window.matchMedia(query);
  const matches = signal(list.matches);
  list.addEventListener("change", event => {
    if (!printed && !printing.matches) matches.value = event.matches;
  });
  queries.push([list, matches]);
  return matches;
}

window.addEventListener("beforeprint", () => (printed = true));
/** Reads each query again as the screen has it: at once, and on the next frame, where a browser tells the paper's width going after `afterprint`. */
function readAgain(): void {
  for (const [list, matches] of queries) matches.value = list.matches;
}
window.addEventListener("afterprint", () => {
  printed = false;
  readAgain();
  requestAnimationFrame(readAgain);
});

/**
 * A length of the design system (tokens.css, written in rem), as rem; `rems` where it is not
 * read. A media query's em is the browser's text size, a rem of the page (no stylesheet sets the
 * root's size), so that a query of these lengths follows a larger text as the page does.
 */
function token(name: string, rems: number): number {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)) || rems;
}

/** Where a view is split in panes: its pane 62.5 rem wide or more (UX1). */
const SPLIT = 62.5;
/** UX1: Explorer needs 16.25 rem tree + 26.25 rem content = 42.5 rem; below that tree folds away. */
const EXPLORER_SPLIT = 42.5;
const SIDE = token("--side-width", 15);
const RAIL = token("--rail-width", token("--touch", 2.75) + 2 * token("--space-3", 0.75));
// Width-independent wide token so a page opened on a phone and widened keeps the desk Focus room.
const FOCUS_ROOM = 2 * token("--focus-room-wide", 1.25);

/**
 * 700 CSS pixels wide, in a window at least 500 tall or with a fine pointer that hovers: a side bar holds
 * the places (UX1). A short window on a desk keeps the frame; a phone on its side, the tab bar.
 */
export const sideBar = matching("(min-width: 43.75em) and ((min-height: 31.25em) or ((hover: hover) and (pointer: fine)))");

/** UX3: primary pointer is fine & hovers (desktop density vs touch targets). */
export const finePointer = matching("(hover: hover) and (pointer: fine)");

/** Wide enough that the whole side bar leaves Atoms' pane 62.5 rem: with no choice made, the side bar is whole (UX21). */
const roomForWhole = matching(`(min-width: ${SPLIT + SIDE}em)`);
const roomBesideRail = matching(`(min-width: ${SPLIT + RAIL}em)`);
const roomInFocus = matching(`(min-width: ${SPLIT + FOCUS_ROOM}em)`);
const roomAlone = matching(`(min-width: ${SPLIT}em)`);
const explorerWhole = matching(`(min-width: ${EXPLORER_SPLIT + SIDE}em)`);
const explorerRail = matching(`(min-width: ${EXPLORER_SPLIT + RAIL}em)`);
const explorerInFocus = matching(`(min-width: ${EXPLORER_SPLIT + FOCUS_ROOM}em)`);

/** Where the browser keeps the choice of the side bar: this browser's, never sent (UX21). */
const KEPT_AS = "atom.side-bar";

/** The choice of the side bar kept in this browser, if any; none where the storage is refused. */
function keptChoice(): "rail" | "whole" | null {
  try {
    const kept = localStorage.getItem(KEPT_AS);
    return kept === "rail" || kept === "whole" ? kept : null;
  } catch {
    return null;
  }
}

/** The choice made of the side bar: read before the shell is first drawn, so that it never moves at a reload. */
const choice = signal(keptChoice());

/** UX21: the side bar is a rail: a choice made holds at every width; with none, where whole it would leave Atoms' pane narrower than 62.5 rem; never in Focus. */
export const rail = computed(() => sideBar.value && !focusShown.value && (choice.value === null ? !roomForWhole.value : choice.value === "rail"));

/** Makes the side bar a rail, or whole again, and keeps the choice where the browser lets it (UX21). */
export function chooseRail(yes: boolean): void {
  choice.value = yes ? "rail" : "whole";
  try {
    localStorage.setItem(KEPT_AS, choice.value);
  } catch {
    // Kept for this page alone, until it is left.
  }
}

/**
 * UX1, UX20: a view is split in panes (Atoms' columns and inspector, Sites' hosts beside a host,
 * a list beside what is chosen in it) where its pane is 62.5 rem wide or more: the window less
 * the side bar or the rail, decided here (no stylesheet asks it of a container).
 */
export const columns = computed(() =>
  focusShown.value ? roomInFocus.value : !sideBar.value ? roomAlone.value : rail.value ? roomBesideRail.value : roomForWhole.value,
);

/** UX1: Atoms uses the four desktop/tablet views whenever the side bar is present (including tablet). */
export const atomsWide = sideBar;

/** UX1: Explorer shows tree (16.25 rem) beside content (>= 26.25 rem) only when the pane fits both. */
export const explorerCanSplit = computed(() =>
  sideBar.value ? (focusShown.value ? explorerInFocus.value : rail.value ? explorerRail.value : explorerWhole.value) : false,
);

/** UX1: List opens the trailing Information panel by default when its pane is at least 68.75 rem (1,100 CSS px). */
const LIST_PANEL_MIN = 68.75;
const listPanelWhole = matching(`(min-width: ${LIST_PANEL_MIN + SIDE}em)`);
const listPanelRail = matching(`(min-width: ${LIST_PANEL_MIN + RAIL}em)`);
const listPanelInFocus = matching(`(min-width: ${LIST_PANEL_MIN + FOCUS_ROOM}em)`);
export const listPanelDefault = computed(() =>
  sideBar.value ? (focusShown.value ? listPanelInFocus.value : rail.value ? listPanelRail.value : listPanelWhole.value) : false,
);

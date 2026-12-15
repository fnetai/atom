// UX1, UX20, UX21: how the shell is laid out, as signals. A phone, or a window less than 700
// CSS pixels wide or 500 tall, is a stack with the tab bar; from there a side bar, whole or a
// rail; Atoms (and every view split in panes) in columns where its pane, not the window, is
// 62.5 em wide or more. Read from the browser's media queries and the window's width, kept up
// to date as the window or the phone turns.

import { computed, signal, type Signal } from "@preact/signals";

function matching(query: string): Signal<boolean> {
  const list = window.matchMedia(query);
  const matches = signal(list.matches);
  list.addEventListener("change", event => (matches.value = event.matches));
  return matches;
}

/** 700 CSS pixels wide, in a window at least 500 tall: a side bar holds the places (UX1). */
export const sideBar = matching("(min-width: 43.75em) and (min-height: 31.25em)");

/** With no choice made, the side bar is a rail below 1,000 CSS pixels and whole from 1,000 (UX21). */
const wideWindow = matching("(min-width: 62.5em)");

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

/** UX21: the side bar is a rail: a choice made holds at every width; with none, below 1,000 pixels. */
export const rail = computed(() => sideBar.value && (choice.value === null ? !wideWindow.value : choice.value === "rail"));

/** Makes the side bar a rail, or whole again, and keeps the choice where the browser lets it (UX21). */
export function chooseRail(yes: boolean): void {
  choice.value = yes ? "rail" : "whole";
  try {
    localStorage.setItem(KEPT_AS, choice.value);
  } catch {
    // Kept for this page alone, until it is left.
  }
}

/** The width of what the window shows, without its scroll bar: the side bar and the view share it. */
const shown = signal(document.documentElement.clientWidth);
window.addEventListener("resize", () => (shown.value = document.documentElement.clientWidth));

/** The root's font size: a rem, in CSS pixels. */
const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

/** A length of the design system (tokens.css, written in rem), in CSS pixels; `rems` where it is not read. */
const token = (name: string, rems: number) => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)) || rems) * rem();

/**
 * UX1, UX20: a view is split in panes (Atoms' columns and inspector, Sites' hosts beside a host,
 * a list beside what is chosen in it) where its pane is 62.5 em wide or more: the window less
 * the side bar or the rail, as the container query of `.main` says it in the stylesheets (62.5rem:
 * an em of a container query is the container's, which is not the root's).
 */
export const columns = computed(() => {
  const side = !sideBar.value ? 0 : rail.value ? token("--touch", 2.75) + 2 * token("--space-3", 0.75) : token("--side-width", 15);
  return shown.value - side >= 62.5 * rem();
});

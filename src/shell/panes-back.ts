// UX5, UX20: restoring saved pane/page scroll positions, kept apart from `panes.ts` so Home's
// entry chunk does not pull in scroll-restoration helpers it never calls (SH4).

import type { Scrolls } from "./panes";
import { scrollTo } from "./state";
import { sideBar } from "./ui/layout";

const PAGE = "page";

/** The panes of the view shown: each `Pane` of the main part of the shell. */
const panes = () => document.querySelectorAll<HTMLElement>(".main [data-pane]");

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

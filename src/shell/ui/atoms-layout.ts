// UX1, UX3: Atoms-only responsive layout signals, split from `ui/layout.ts` so Home's entry chunk
// never carries Explorer, List, or fine-pointer queries it does not use (SH4).

import { computed } from "@preact/signals";
import { focusShown } from "../focus";
import { FOCUS_ROOM, matching, RAIL, rail, SIDE, sideBar } from "./layout";

/** UX1: Explorer needs 16.25 rem tree + 26.25 rem content = 42.5 rem; below that tree folds away. */
const EXPLORER_SPLIT = 42.5;
const explorerWhole = matching(`(min-width: ${EXPLORER_SPLIT + SIDE}em)`);
const explorerRail = matching(`(min-width: ${EXPLORER_SPLIT + RAIL}em)`);
const explorerInFocus = matching(`(min-width: ${EXPLORER_SPLIT + FOCUS_ROOM}em)`);

/** UX3: primary pointer is fine & hovers (desktop density vs touch targets). */
export const finePointer = matching("(hover: hover) and (pointer: fine)");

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

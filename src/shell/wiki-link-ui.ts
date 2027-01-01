// GR4, d7: lazy-route-only UI state for reader wiki-links (Create sheet offer + quiet bottom status).
// Kept outside `announce.ts` and `shell.tsx` so Home's compiled entry payload stays unchanged (SH4).

import { signal } from "@preact/signals";
import { announce, onSignOutClean } from "./announce";

/** Pending confirmation offer to create a missing sibling note from a reader wiki-link press. */
export interface WikiLinkOfferState {
  atomId: string;
  parentId: string;
  key: string;
  name: string;
}
export const wikiLinkOffer = signal<WikiLinkOfferState | null>(null);

/** Quiet non-shifting bottom status shown for unresolved/incomplete reader wiki-link presses. */
export interface WikiLinkStatusState {
  text: string;
  seq: number;
}
export const wikiLinkStatus = signal<WikiLinkStatusState | null>(null);

export const WIKI_LINK_STATUS_MS = 5_000;
let wikiLinkStatusSeq = 0;
let wikiLinkStatusTimer: ReturnType<typeof setTimeout> | null = null;
let wikiLinkStatusPaused = false;

function clearWikiLinkStatusTimer(): void {
  if (wikiLinkStatusTimer !== null) {
    clearTimeout(wikiLinkStatusTimer);
    wikiLinkStatusTimer = null;
  }
}

function scheduleWikiLinkStatusDismiss(): void {
  clearWikiLinkStatusTimer();
  if (wikiLinkStatusPaused || wikiLinkStatus.value === null) return;
  wikiLinkStatusTimer = setTimeout(() => {
    wikiLinkStatusTimer = null;
    wikiLinkStatus.value = null;
  }, WIKI_LINK_STATUS_MS);
}

/** Shows a quiet non-shifting bottom status line for a reader wiki-link and announces it once politely. */
export function showWikiLinkStatus(text: string): void {
  wikiLinkOffer.value = null;
  wikiLinkStatusPaused = false;
  wikiLinkStatus.value = { text, seq: ++wikiLinkStatusSeq };
  announce(text);
  scheduleWikiLinkStatusDismiss();
}

/** Pauses or resumes auto-dismissal of the wiki-link bottom status line while hovered. */
export function pauseWikiLinkStatus(paused: boolean): void {
  wikiLinkStatusPaused = paused;
  if (paused) clearWikiLinkStatusTimer();
  else scheduleWikiLinkStatusDismiss();
}

/** Clears any visible wiki-link bottom status line and cancels its timer. */
export function clearWikiLinkStatus(): void {
  clearWikiLinkStatusTimer();
  wikiLinkStatusPaused = false;
  wikiLinkStatus.value = null;
}

/** Clears both the wiki-link Create offer sheet state and bottom status line. */
export function clearWikiLinkUi(): void {
  wikiLinkOffer.value = null;
  clearWikiLinkStatus();
}

onSignOutClean(clearWikiLinkUi);

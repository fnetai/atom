// MK6, MK9, MK13: shared shell-level live status signals and BiDi/control-character sanitization,
// kept separate from atom-mutation requests (`changing.ts`) so Home's entry chunk stays small (SH4).

import { signal } from "@preact/signals";

/** MK13: replaces C0/C1 control and BiDi override/isolate marks with visible glyphs, without outer FSI/PDI (for use inside `<bdi dir="auto">`). */
export function plainShown(name: string): string {
  const signs = name.replace(/[\u0000-\u001f\u007f]/g, char => String.fromCodePoint(char === "\u007f" ? 0x2421 : 0x2400 + char.codePointAt(0)!));
  return signs.replace(/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, char => `\u2039U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u203a`);
}

/**
 * MK13: a name as a sheet says it: someone's text, never the sheet's own words. Its control
 * characters are shown as signs, and it is isolated from the words around it.
 */
export function asShown(name: string): string {
  return `\u2068${plainShown(name)}\u2069`;
}

/** What the shell says of a change it made to a reader of the screen: a polite status, read once. */
export const announced = signal<{ text: string; seq: number } | null>(null);
let announcedSeq = 0;

/** Says `text` to a reader of the screen. */
export function announce(text: string): void {
  announced.value = { text, seq: ++announcedSeq };
}

/** MK6: what a moved atom's Banner says and shows, while its address is the one it was said at. */
export const movedBanner = signal<{ text: string; at: string; show: () => void } | null>(null);

/**
 * Which change sheet is open, and for which atom: kept beside the views, so that a view drawn
 * again (a live update, a list asked anew) does not close a sheet a person is typing in.
 */
export const sheetOpen = signal<{ sheet: "more" | "new" | "rename" | "move" | "delete"; of: string } | null>(null);

const cleanups = new Set<() => void>();

/** Registers a sign-out cleanup from lazily loaded modules (such as `changing.ts`). */
export function onSignOutClean(fn: () => void): void {
  cleanups.add(fn);
}

/** Clears shared shell-level notice signals and invokes any registered lazy-module cleanups on sign-out (SC3). */
export function forgetShellNotices(): void {
  movedBanner.value = null;
  announced.value = null;
  sheetOpen.value = null;
  for (const fn of cleanups) fn();
}

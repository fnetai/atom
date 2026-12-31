// PA7, UX4: shared late-focus guard for views that focus an entry after async loading finishes
// (Atoms, ListDetail, and future Focus mode). One list of exceptions so late focus never steals
// focus from a dialog, an editable field, or a control the person moved to after navigation began.

import { sheetOpen } from "./announce";
import { asking, finding, lateFocusOrigin } from "./state";

/** True when `target` is an editable control (`<input>`, `<textarea>`, `<select>`, or contenteditable). */
export function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

export interface LateFocusOptions {
  /** Extra elements where focus may still safely move from (e.g. a view's own toolbar/container). */
  allowed?: (active: HTMLElement) => boolean;
  /** Elements that always refuse late focus even if focus started there (e.g. the entry's detail pane). */
  blocked?: (active: HTMLElement) => boolean;
  /** When true (default), allows moving focus if it is still on the exact element focused when navigation began. */
  fromStart?: boolean;
  /** Returns true if the person scrolled with keys during this visit while focus rested on body/title. */
  scrolledByKeys?: () => boolean;
}

/**
 * Returns the active modal overlay over the page: `true` for ⌘K Find, Consent `asking`, or
 * `sheetOpen`; the open `<dialog>` element when a dialog is open; or `false` when none is open.
 */
export function overlayOverPage(): boolean | Element {
  return finding.value || asking.value !== null || sheetOpen.value !== null
    ? true
    : typeof document !== "undefined" && (document.querySelector("dialog[open]") ?? false);
}

/**
 * Returns true if a deferred focus request may still move focus now.
 * Refuses when any of these three exceptions hold:
 * 1. A dialog or modal sheet is open (`dialog[open]`, ⌘K Find, Consent `asking`, or `sheetOpen`).
 * 2. Focus is inside an editable field (or a caller's `blocked` region such as the entry's detail).
 * 3. The person deliberately moved focus after navigation began to something outside `allowed` (or scrolled with keys).
 */
export function canApplyLateFocus(opts: LateFocusOptions = {}): boolean {
  if (typeof document === "undefined" || overlayOverPage()) return false;
  const active = document.activeElement as HTMLElement | null;
  if (isEditableTarget(active)) return false;
  if (!active || active === document.body || active === document.documentElement) return !opts.scrolledByKeys?.();
  if (opts.blocked?.(active)) return false;
  if (opts.allowed?.(active)) return true;
  return opts.fromStart !== false && lateFocusOrigin.current !== null && active === lateFocusOrigin.current;
}

/**
 * Records that an overlay surface (ActionMenu popover/dialog, Sheet, or ⌘K) returned focus to
 * `returned` as it closed. If a route step started while focus was inside `surface` (so
 * `lateFocusOrigin.current` points inside `surface`), adopting `returned` as
 * `lateFocusOrigin.current` lets `canApplyLateFocus` treat that automatic return as the step's
 * origin rather than a deliberate move by the person. A detached surface still contains its nodes,
 * while an unrelated disconnected origin from before the overlay opened must not adopt focus.
 */
export function adoptReturnedFocusOrigin(
  surface: Element | null,
  returned: Element | null = typeof document !== "undefined" ? document.activeElement : null,
): void {
  const origin = lateFocusOrigin.current;
  if (origin === null) return;
  if (returned === null || returned === document.body || returned === document.documentElement) return;
  if (origin === returned) return;
  if (surface !== null && surface.contains(origin)) {
    lateFocusOrigin.current = returned;
  }
}

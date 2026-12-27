// PT7, UX4: shared late-focus guard for views that focus an entry after async loading finishes
// (Atoms, ListDetail, and future Focus mode). One list of exceptions so late focus never steals
// focus from a dialog, an editable field, or a control the person moved to meanwhile.

import { sheetOpen } from "./announce";
import { asking, finding } from "./state";

/** True when `target` is an editable control (`<input>`, `<textarea>`, `<select>`, or contenteditable). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface LateFocusOptions {
  /** Extra elements where focus may still safely move from (e.g. a view's own toolbar/container). */
  allowed?: (active: HTMLElement) => boolean;
  /** Returns true if the person scrolled with keys during this visit while focus rested on body/title. */
  scrolledByKeys?: () => boolean;
}

/**
 * Returns true if a deferred focus request may still move focus now.
 * Refuses when any of these three exceptions hold:
 * 1. A dialog or modal sheet is open (`dialog[open]`, ⌘K Find, Consent `asking`, or `sheetOpen`).
 * 2. Focus is inside an editable field.
 * 3. The person deliberately moved focus somewhere outside `allowed` (or scrolled with keys).
 */
export function canApplyLateFocus(opts: LateFocusOptions = {}): boolean {
  if (typeof document === "undefined") return false;
  if (finding.value || asking.value !== null || sheetOpen.value !== null) return false;
  if (document.querySelector("dialog[open]") !== null) return false;
  const active = document.activeElement as HTMLElement | null;
  if (isEditableTarget(active)) return false;
  if (active === null || active === document.body || active === document.documentElement) {
    return !(opts.scrolledByKeys?.() ?? false);
  }
  return opts.allowed?.(active) === true;
}

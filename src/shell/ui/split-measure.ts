// Shared CSS-length resolution, width bounds, drag state, and ARIA synchronization for Split dividers.
// Used by both eager `split.tsx` and lazy `split-drag.ts` so limits, drag lock, and ARIA live in one place.

import { notifyPanesChanged } from "../panes";
import { clamp, type SplitLimits } from "./split-state";

const activeDragOwners = new Set<symbol>();

export function acquireBodyDrag(owner: symbol): void {
  activeDragOwners.add(owner);
  document.body?.classList.add("split-dragging");
}

export function releaseBodyDrag(owner: symbol): void {
  activeDragOwners.delete(owner);
  if (activeDragOwners.size === 0) {
    document.body?.classList.remove("split-dragging");
  }
}

export function restoreFocusAfterDrag(prevFocus: HTMLElement | null | undefined, handleEl: HTMLElement): void {
  if (document.activeElement !== handleEl) return;
  if (
    prevFocus !== null &&
    prevFocus !== undefined &&
    prevFocus.isConnected &&
    prevFocus !== document.body &&
    prevFocus !== document.documentElement
  ) {
    prevFocus.focus({ preventScroll: true });
  } else {
    handleEl.blur();
  }
}

export function rootFontSizePx(): number {
  const size = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : 16;
}

/** Resolves a CSS length expression (`var(...)`, `calc(...)`, `rem`, `px`) once in pixels. */
export function resolveCssLengthPx(expr: string, host: HTMLElement): number {
  const trimmed = expr.trim();
  const remMatch = trimmed.match(/^([0-9.]+)rem$/);
  if (remMatch) return parseFloat(remMatch[1]!) * rootFontSizePx();
  const pxMatch = trimmed.match(/^([0-9.]+)px$/);
  if (pxMatch) return parseFloat(pxMatch[1]!);
  const probe = document.createElement("div");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.height = "0";
  probe.style.width = trimmed;
  probe.setAttribute("aria-hidden", "true");
  host.appendChild(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return Number.isFinite(width) && width >= 0 ? width : 0;
}

/** Computes minimum and maximum pane widths in CSS pixels, reserving `restMin` inside `containerEl`. */
export function measureLimits(opts: {
  containerEl: HTMLElement;
  min: string;
  restMin?: string;
}): SplitLimits {
  const rootPx = rootFontSizePx();
  const minPx = resolveCssLengthPx(opts.min, opts.containerEl);
  const containerWidth = opts.containerEl.getBoundingClientRect().width;
  let maxPx = containerWidth;
  if (opts.restMin !== undefined) {
    const restMinPx = resolveCssLengthPx(opts.restMin, opts.containerEl);
    maxPx = Math.min(maxPx, containerWidth - restMinPx);
  }
  if (!Number.isFinite(maxPx) || maxPx < minPx) maxPx = minPx;
  return { minPx, maxPx, rootPx };
}

/** Updates separator ARIA values in whole CSS pixels (called on mount/focus/resize/drag end, never per frame). */
export function syncHandleAria(handleEl: HTMLElement, paneEl: HTMLElement, limits: SplitLimits, overridePx?: number): void {
  const curPx = overridePx !== undefined ? overridePx : paneEl.getBoundingClientRect().width;
  const now = Math.round(clamp(curPx, limits.minPx, limits.maxPx));
  const min = Math.round(limits.minPx);
  const max = Math.round(limits.maxPx);
  handleEl.setAttribute("aria-valuemin", String(min));
  handleEl.setAttribute("aria-valuemax", String(max));
  handleEl.setAttribute("aria-valuenow", String(now));
  handleEl.setAttribute("aria-valuetext", `${now} pixels`);
  if (max <= min) handleEl.setAttribute("aria-disabled", "true");
  else handleEl.removeAttribute("aria-disabled");
}

/** Restores a pane's inline `--split-w` target, syncs ARIA to the width now shown, notifies frames, and cancels hold. */
export function restorePaneTarget(opts: {
  paneEl: HTMLElement;
  handleEl: HTMLElement;
  containerEl: HTMLElement;
  min: string;
  restMin?: string;
  targetInline: string;
  onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
}): void {
  const { paneEl, handleEl, containerEl, min, restMin, targetInline, onHold } = opts;
  if (targetInline) paneEl.style.setProperty("--split-w", targetInline);
  else paneEl.style.removeProperty("--split-w");
  const limits = measureLimits({ containerEl, min, restMin });
  const shownPx = paneEl.getBoundingClientRect().width;
  syncHandleAria(handleEl, paneEl, limits, shownPx);
  notifyPanesChanged();
  onHold?.("cancel");
}

// Shared CSS-length resolution, width bounds calculation, and ARIA synchronization for Split dividers.
// Used by both eager `split.tsx` and lazy `split-drag.ts` so limits and ARIA stay defined in one place.

import { clamp, type SplitLimits } from "./split-state";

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
  max?: string;
}): SplitLimits {
  const rootPx = rootFontSizePx();
  const minPx = resolveCssLengthPx(opts.min, opts.containerEl);
  const containerWidth = opts.containerEl.getBoundingClientRect().width;
  let maxPx = opts.max !== undefined ? resolveCssLengthPx(opts.max, opts.containerEl) : containerWidth;
  if (opts.restMin !== undefined) {
    const restMinPx = resolveCssLengthPx(opts.restMin, opts.containerEl);
    maxPx = Math.min(maxPx, containerWidth - restMinPx);
  }
  if (!Number.isFinite(maxPx) || maxPx < minPx) maxPx = minPx;
  return { minPx, maxPx, rootPx };
}

/** Updates separator ARIA values in whole CSS pixels (called on mount/focus/drag end, never per frame). */
export function syncHandleAria(handleEl: HTMLElement, paneEl: HTMLElement, limits: SplitLimits, overridePx?: number): void {
  const curPx = overridePx !== undefined ? overridePx : paneEl.getBoundingClientRect().width;
  const now = Math.round(clamp(curPx, limits.minPx, limits.maxPx));
  const min = Math.round(limits.minPx);
  const max = Math.round(limits.maxPx);
  handleEl.setAttribute("aria-valuemin", String(min));
  handleEl.setAttribute("aria-valuemax", String(max));
  handleEl.setAttribute("aria-valuenow", String(now));
  handleEl.setAttribute("aria-valuetext", `${now} pixels`);
}

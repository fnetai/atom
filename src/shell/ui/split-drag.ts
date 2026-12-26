// UX1, UX4, UX20: lazy drag, keyboard, and auto-fit engine for Split dividers.
// Loaded only when a person presses, focuses a key on, or double-clicks a divider.

import { measureLimits, resolveCssLengthPx, rootFontSizePx, syncHandleAria } from "./split-measure";
import {
  applyDragDelta,
  clamp,
  createDebouncedWriter,
  roundRem,
  writePaneWidth,
  type DebouncedWriter,
  type SplitLimits,
} from "./split-state";

export {
  applyDragDelta,
  createDebouncedWriter,
  measureLimits,
  resolveCssLengthPx,
  rootFontSizePx,
  syncHandleAria,
  writePaneWidth,
  type DebouncedWriter,
  type SplitLimits,
};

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

function isRtl(el: HTMLElement): boolean {
  return getComputedStyle(el).direction === "rtl";
}

/** Sets a pane width as CSS variable `--split-w` (and returns rounded rem). */
export function applyPaneWidthPx(paneEl: HTMLElement, px: number, rootPx: number): number {
  const rem = roundRem(px / rootPx);
  paneEl.style.setProperty("--split-w", `${rem}rem`);
  return rem;
}

export function restoreFocusAfterDrag(prevFocus: HTMLElement | null | undefined, handleEl: HTMLElement): void {
  if (prevFocus !== null && prevFocus !== undefined && prevFocus.isConnected && document.activeElement === handleEl) {
    prevFocus.focus({ preventScroll: true });
  }
}

export interface DragController {
  end(commit: boolean): void;
}

export function beginPointerDrag(opts: {
  owner: symbol;
  handleEl: HTMLElement;
  paneEl: HTMLElement;
  containerEl: HTMLElement;
  side: "start" | "end";
  pointerId: number;
  startX: number;
  lastX: number;
  prevFocus?: HTMLElement | null;
  min: string;
  restMin?: string;
  max?: string;
  onCommitRem?: (rem: number) => void;
  onDone: () => void;
}): DragController {
  const { owner, handleEl, paneEl, containerEl, side, pointerId, startX, prevFocus, onCommitRem, onDone } = opts;
  const limits = measureLimits({ containerEl, min: opts.min, restMin: opts.restMin, max: opts.max });
  const rtl = isRtl(containerEl);
  const startPx = paneEl.getBoundingClientRect().width;
  const originalInline = paneEl.style.getPropertyValue("--split-w");
  let pendingX = opts.lastX;
  let moved = pendingX !== startX;
  let currentPx = applyDragDelta(startPx, pendingX, startX, side, limits, rtl);
  let rafId: number | null = null;
  let finished = false;

  acquireBodyDrag(owner);
  handleEl.classList.add("dragging");

  const paint = () => {
    rafId = null;
    currentPx = applyDragDelta(startPx, pendingX, startX, side, limits, rtl);
    paneEl.style.setProperty("--split-w", `${(currentPx / limits.rootPx).toFixed(4)}rem`);
  };

  if (moved) {
    paint();
  }

  const onPointerMove = (ev: PointerEvent) => {
    if (finished || ev.pointerId !== pointerId) return;
    pendingX = ev.clientX;
    if (ev.clientX !== startX) moved = true;
    if (moved && rafId === null) {
      rafId = requestAnimationFrame(paint);
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (ev.clientX !== startX) moved = true;
    pendingX = ev.clientX;
    end(moved);
  };

  const onPointerCancel = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    end(false);
  };

  const onLostCapture = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    end(false);
  };

  const onBlur = () => end(false);

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    }
  };

  const end = (commit: boolean) => {
    if (finished) return;
    finished = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    handleEl.removeEventListener("pointermove", onPointerMove);
    handleEl.removeEventListener("pointerup", onPointerUp);
    handleEl.removeEventListener("pointercancel", onPointerCancel);
    handleEl.removeEventListener("lostpointercapture", onLostCapture);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("keydown", onKeyDown, true);
    try {
      if (handleEl.hasPointerCapture?.(pointerId)) {
        handleEl.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture may already be released by the browser.
    }
    handleEl.classList.remove("dragging");
    releaseBodyDrag(owner);
    if (commit && moved) {
      currentPx = applyDragDelta(startPx, pendingX, startX, side, limits, rtl);
      const rem = applyPaneWidthPx(paneEl, currentPx, limits.rootPx);
      syncHandleAria(handleEl, paneEl, limits, currentPx);
      onCommitRem?.(rem);
    } else if (moved) {
      if (originalInline) paneEl.style.setProperty("--split-w", originalInline);
      else paneEl.style.removeProperty("--split-w");
      syncHandleAria(handleEl, paneEl, limits, startPx);
    }
    restoreFocusAfterDrag(prevFocus, handleEl);
    onDone();
  };

  handleEl.addEventListener("pointermove", onPointerMove);
  handleEl.addEventListener("pointerup", onPointerUp);
  handleEl.addEventListener("pointercancel", onPointerCancel);
  handleEl.addEventListener("lostpointercapture", onLostCapture);
  window.addEventListener("blur", onBlur);
  window.addEventListener("keydown", onKeyDown, true);

  return { end };
}

export function handleSplitKey(
  key: string,
  opts: {
    handleEl: HTMLElement;
    paneEl: HTMLElement;
    containerEl: HTMLElement;
    side: "start" | "end";
    min: string;
    restMin?: string;
    max?: string;
    onScheduleRem: (rem: number) => void;
    onAutoFit: () => void;
  },
): boolean {
  if (key === "Enter") {
    opts.onAutoFit();
    return true;
  }
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") {
    return false;
  }
  const limits = measureLimits({ containerEl: opts.containerEl, min: opts.min, restMin: opts.restMin, max: opts.max });
  const rtl = isRtl(opts.containerEl);
  const currentPx = opts.paneEl.getBoundingClientRect().width;
  const step = limits.rootPx;
  let nextPx = currentPx;
  if (key === "Home") {
    nextPx = limits.minPx;
  } else if (key === "End") {
    nextPx = limits.maxPx;
  } else {
    const dir = key === "ArrowRight" ? 1 : -1;
    const signed = (opts.side === "end" ? -dir : dir) * (rtl ? -1 : 1);
    nextPx = clamp(currentPx + signed * step, limits.minPx, limits.maxPx);
  }
  const rem = applyPaneWidthPx(opts.paneEl, nextPx, limits.rootPx);
  syncHandleAria(opts.handleEl, opts.paneEl, limits);
  opts.onScheduleRem(rem);
  return true;
}

function animatePaneOnce(paneEl: HTMLElement): void {
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  if (reduced) return;
  paneEl.classList.add("split-animating");
  let done = false;
  const clear = () => {
    if (done) return;
    done = true;
    paneEl.classList.remove("split-animating");
    paneEl.removeEventListener("transitionend", clear);
  };
  paneEl.addEventListener("transitionend", clear, { once: true });
  setTimeout(clear, 260);
}

/**
 * Measures the longest name among the rows currently drawn (visible) in the pane with Canvas and
 * fits the pane width to it, or resets to default when already fitted or when no rows are drawn.
 */
export function autoFitSplit(opts: {
  handleEl: HTMLElement;
  paneEl: HTMLElement;
  containerEl: HTMLElement;
  own: string;
  min: string;
  restMin?: string;
  max?: string;
  measureSelector?: string;
  nameSelector?: string;
  hasStoredWidth: boolean;
  onScheduleRem: (rem: number | null) => void;
}): void {
  const { handleEl, paneEl, containerEl, own, measureSelector, nameSelector, hasStoredWidth, onScheduleRem } = opts;
  const limits = measureLimits({ containerEl, min: opts.min, restMin: opts.restMin, max: opts.max });
  const currentPx = paneEl.getBoundingClientRect().width;
  const resetToDefault = () => {
    animatePaneOnce(paneEl);
    paneEl.style.removeProperty("--split-w");
    const ownPx = resolveCssLengthPx(own, containerEl);
    syncHandleAria(handleEl, paneEl, limits, ownPx);
    onScheduleRem(null);
  };

  if (!measureSelector || !nameSelector) {
    resetToDefault();
    return;
  }

  const rows = [...paneEl.querySelectorAll<HTMLElement>(measureSelector)];
  if (rows.length === 0) {
    resetToDefault();
    return;
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    resetToDefault();
    return;
  }

  let widestPx = 0;
  for (const row of rows) {
    const nameEl = row.querySelector<HTMLElement>(nameSelector);
    if (nameEl === null) continue;
    const text = nameEl.textContent?.trim() ?? "";
    if (!text) continue;
    const cs = getComputedStyle(nameEl);
    ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const textW = ctx.measureText(text).width;
    const rowRect = row.getBoundingClientRect();
    const nameRect = nameEl.getBoundingClientRect();
    const paneRect = paneEl.getBoundingClientRect();
    const rowChrome = Math.max(0, rowRect.width - nameRect.width);
    const paneChrome = Math.max(0, paneRect.width - rowRect.width);
    const total = Math.ceil(textW + rowChrome + paneChrome + limits.rootPx * 0.5);
    if (total > widestPx) widestPx = total;
  }

  if (widestPx <= 0) {
    resetToDefault();
    return;
  }

  const fitPx = clamp(widestPx, limits.minPx, limits.maxPx);
  if (Math.abs(currentPx - fitPx) <= 2 && hasStoredWidth) {
    resetToDefault();
    return;
  }
  animatePaneOnce(paneEl);
  const rem = applyPaneWidthPx(paneEl, fitPx, limits.rootPx);
  syncHandleAria(handleEl, paneEl, limits, fitPx);
  onScheduleRem(rem);
}

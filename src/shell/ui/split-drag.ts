// UX1, UX4, UX23: lazy drag, keyboard, and auto-fit engine for Split dividers.
// Loaded only when a person presses, focuses a key on, or double-clicks a divider.

import { notifyPanesChanged } from "../panes";
import {
  acquireBodyDrag,
  measureLimits,
  releaseBodyDrag,
  resolveCssLengthPx,
  restoreFocusAfterDrag,
  restorePaneTarget,
  rootFontSizePx,
  syncHandleAria,
} from "./split-measure";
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
  acquireBodyDrag,
  applyDragDelta,
  createDebouncedWriter,
  measureLimits,
  releaseBodyDrag,
  resolveCssLengthPx,
  restoreFocusAfterDrag,
  rootFontSizePx,
  syncHandleAria,
  writePaneWidth,
  type DebouncedWriter,
  type SplitLimits,
};

const DRAG_THRESHOLD_PX = 2;
const runningAnimations = new WeakMap<HTMLElement, (freeze?: boolean) => string | undefined>();

export function cancelPaneAnimation(paneEl: HTMLElement, freeze = false): string | undefined {
  const stop = runningAnimations.get(paneEl);
  if (stop !== undefined) {
    runningAnimations.delete(paneEl);
    return stop(freeze);
  }
  return undefined;
}

function isRtl(el: HTMLElement): boolean {
  return getComputedStyle(el).direction === "rtl";
}

/** Sets a pane width as CSS variable `--split-w` (and returns rounded rem). */
export function applyPaneWidthPx(paneEl: HTMLElement, px: number, rootPx: number): number {
  const rem = roundRem(px / rootPx);
  paneEl.style.setProperty("--split-w", `${rem}rem`);
  notifyPanesChanged();
  return rem;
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
  frozenTarget?: string;
  onCommitRem?: (rem: number) => void;
  onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
  onDone: () => void;
}): DragController {
  const { owner, handleEl, paneEl, containerEl, side, pointerId, startX, prevFocus, onCommitRem, onHold, onDone } = opts;
  const frozenFromBegin = cancelPaneAnimation(paneEl, true);
  const hadFreeze = opts.frozenTarget !== undefined || frozenFromBegin !== undefined;
  const limits = measureLimits({ containerEl, min: opts.min, restMin: opts.restMin });
  const rtl = isRtl(containerEl);
  const startPx = paneEl.getBoundingClientRect().width;
  const originalInline =
    opts.frozenTarget !== undefined
      ? opts.frozenTarget
      : frozenFromBegin !== undefined
        ? frozenFromBegin
        : paneEl.style.getPropertyValue("--split-w");
  let pendingX = opts.lastX;
  let engaged = Math.abs(pendingX - startX) > DRAG_THRESHOLD_PX;
  let currentPx = applyDragDelta(startPx, pendingX, startX, side, limits, rtl);
  let rafId: number | null = null;
  let finished = false;

  acquireBodyDrag(owner);
  handleEl.classList.add("dragging");

  const paint = () => {
    rafId = null;
    cancelPaneAnimation(paneEl);
    currentPx = applyDragDelta(startPx, pendingX, startX, side, limits, rtl);
    paneEl.style.setProperty("--split-w", `${(currentPx / limits.rootPx).toFixed(4)}rem`);
    onHold?.("move", currentPx);
    notifyPanesChanged();
  };

  if (engaged) {
    paint();
  }

  const onPointerMove = (ev: PointerEvent) => {
    if (finished || ev.pointerId !== pointerId) return;
    pendingX = ev.clientX;
    if (!engaged && Math.abs(ev.clientX - startX) > DRAG_THRESHOLD_PX) engaged = true;
    if (engaged && rafId === null) {
      rafId = requestAnimationFrame(paint);
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    pendingX = ev.clientX;
    if (!engaged && Math.abs(pendingX - startX) > DRAG_THRESHOLD_PX) engaged = true;
    end(engaged);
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
    const nextPx = commit && engaged ? applyDragDelta(startPx, pendingX, startX, side, limits, rtl) : startPx;
    if (commit && engaged && Math.abs(nextPx - startPx) > 0.5) {
      currentPx = nextPx;
      const rem = applyPaneWidthPx(paneEl, currentPx, limits.rootPx);
      onHold?.("move", currentPx);
      syncHandleAria(handleEl, paneEl, limits, currentPx);
      onCommitRem?.(rem);
      onHold?.("end");
    } else if (engaged || hadFreeze) {
      restorePaneTarget({ paneEl, handleEl, containerEl, min: opts.min, restMin: opts.restMin, targetInline: originalInline, onHold });
    } else {
      onHold?.("cancel");
    }
    if (engaged) restoreFocusAfterDrag(prevFocus, handleEl);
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
    onScheduleRem: (rem: number) => void;
    onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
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
  const limits = measureLimits({ containerEl: opts.containerEl, min: opts.min, restMin: opts.restMin });
  if (Math.round(limits.maxPx) <= Math.round(limits.minPx)) {
    syncHandleAria(opts.handleEl, opts.paneEl, limits);
    return true;
  }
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
  if (Math.abs(nextPx - currentPx) <= 0.5) {
    syncHandleAria(opts.handleEl, opts.paneEl, limits, currentPx);
    return true;
  }
  cancelPaneAnimation(opts.paneEl);
  opts.onHold?.("start");
  const rem = applyPaneWidthPx(opts.paneEl, nextPx, limits.rootPx);
  opts.onHold?.("move", nextPx);
  syncHandleAria(opts.handleEl, opts.paneEl, limits, nextPx);
  opts.onScheduleRem(rem);
  opts.onHold?.("end");
  return true;
}

/**
 * Brings the pane's own running width transition to its end. Taking `split-animating` away does not
 * stop it (a transition's initial value, `all 0s`, still names the property), so what is measured
 * right after would be a width on its way.
 */
function finishPaneTransition(paneEl: HTMLElement): void {
  for (const running of paneEl.getAnimations?.() ?? []) {
    const property = (running as CSSTransition).transitionProperty;
    if (property === "flex-basis" || property === "width") running.finish();
  }
}

function animatePaneOnce(paneEl: HTMLElement, onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void): void {
  cancelPaneAnimation(paneEl);
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  if (reduced) {
    onHold?.("end");
    return;
  }
  paneEl.classList.add("split-animating");
  let done = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const detach = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    paneEl.classList.remove("split-animating");
    paneEl.removeEventListener("transitionend", onTransitionEnd);
    paneEl.removeEventListener("transitioncancel", onTransitionEnd);
  };
  const stop = (freeze?: boolean): string | undefined => {
    if (done) return undefined;
    done = true;
    let frozenTarget: string | undefined;
    if (freeze) {
      frozenTarget = paneEl.style.getPropertyValue("--split-w");
      const curPx = paneEl.getBoundingClientRect().width;
      const rootPx = rootFontSizePx();
      paneEl.style.setProperty("--split-w", `${roundRem(curPx / rootPx)}rem`);
    }
    detach();
    return frozenTarget;
  };
  const clear = () => {
    if (done) return;
    done = true;
    if (runningAnimations.get(paneEl) === stop) runningAnimations.delete(paneEl);
    finishPaneTransition(paneEl);
    detach();
    notifyPanesChanged();
    onHold?.("end");
  };
  const onTransitionEnd = (ev: TransitionEvent) => {
    if (ev.target !== paneEl) return;
    clear();
  };
  const tick = () => {
    if (done) return;
    notifyPanesChanged();
    onHold?.("move");
    rafId = requestAnimationFrame(tick);
  };
  runningAnimations.set(paneEl, stop);
  paneEl.addEventListener("transitionend", onTransitionEnd);
  paneEl.addEventListener("transitioncancel", onTransitionEnd);
  rafId = requestAnimationFrame(tick);
  timerId = setTimeout(clear, 260);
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
  measureSelector?: string;
  nameSelector?: string;
  measureExtra?: (row: HTMLElement, rootPx: number, measureText: (el: HTMLElement) => number) => number;
  listRow?: boolean;
  nameLines?: number;
  hasStoredWidth: boolean;
  onScheduleRem: (rem: number | null) => void;
  onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
}): void {
  const { handleEl, paneEl, containerEl, own, measureSelector, nameSelector, measureExtra, listRow, nameLines = 1, hasStoredWidth, onScheduleRem, onHold } = opts;
  cancelPaneAnimation(paneEl);
  const limits = measureLimits({ containerEl, min: opts.min, restMin: opts.restMin });
  if (Math.round(limits.maxPx) <= Math.round(limits.minPx)) {
    syncHandleAria(handleEl, paneEl, limits);
    return;
  }
  const currentPx = paneEl.getBoundingClientRect().width;
  const resetToDefault = () => {
    onHold?.("start");
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    if (!reduced) paneEl.classList.add("split-animating");
    paneEl.style.removeProperty("--split-w");
    const ownPx = resolveCssLengthPx(own, containerEl);
    onHold?.("move", reduced ? ownPx : undefined);
    syncHandleAria(handleEl, paneEl, limits, ownPx);
    notifyPanesChanged();
    onScheduleRem(null);
    animatePaneOnce(paneEl, onHold);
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

  const measureText = (el: HTMLElement): number => {
    const t = el.textContent?.trim() ?? "";
    if (!t) return 0;
    const cs = getComputedStyle(el);
    ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    return ctx.measureText(t).width;
  };

  const widthForLines = (el: HTMLElement, maxLines: number): number => {
    const text = el.textContent?.trim() ?? "";
    if (!text) return 0;
    const cs = getComputedStyle(el);
    ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const singleW = ctx.measureText(text).width;
    if (maxLines <= 1) return singleW;
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length <= 1) return singleW;
    const spaceW = ctx.measureText(" ").width;
    const wordWidths = words.map(w => ctx.measureText(w).width);
    const fits = (w: number): boolean => {
      let lines = 1;
      let cur = wordWidths[0]!;
      for (let i = 1; i < wordWidths.length; i++) {
        const next = cur + spaceW + wordWidths[i]!;
        if (next <= w + 0.01) {
          cur = next;
        } else {
          lines++;
          if (lines > maxLines) return false;
          cur = wordWidths[i]!;
        }
      }
      return true;
    };
    let lo = Math.max(...wordWidths);
    let hi = singleW;
    if (fits(lo)) return lo;
    for (let i = 0; i < 20 && hi - lo > 0.5; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  };

  let widestPx = 0;
  for (const row of rows) {
    if (listRow && nameSelector) {
      const nameEl = row.querySelector<HTMLElement>(nameSelector);
      if (nameEl === null) continue;
      const titleW = widthForLines(nameEl, nameLines);
      if (titleW <= 0) continue;
      const rowRect = row.getBoundingClientRect();
      const paneRect = paneEl.getBoundingClientRect();
      const paneChrome = Math.max(0, paneRect.width - rowRect.width);
      const textCol = row.querySelector<HTMLElement>(".ld-entry-text, .row-text");
      const outsideText = textCol !== null ? Math.max(0, rowRect.width - textCol.getBoundingClientRect().width) : 0;
      const scopeEl = row.querySelector<HTMLElement>(".ld-entry-scope");
      const scopeW = scopeEl !== null ? scopeEl.getBoundingClientRect().width + limits.rootPx * 0.5 : 0;
      const total = Math.ceil(paneChrome + outsideText + titleW + scopeW + limits.rootPx * 0.5);
      if (total > widestPx) widestPx = total;
      continue;
    }
    const nameEl = row.querySelector<HTMLElement>(nameSelector!);
    if (nameEl === null) continue;
    const textW = measureText(nameEl);
    if (textW <= 0) continue;
    const rowRect = row.getBoundingClientRect();
    const nameRect = nameEl.getBoundingClientRect();
    const paneRect = paneEl.getBoundingClientRect();
    const rowChrome = Math.max(0, rowRect.width - nameRect.width);
    const paneChrome = Math.max(0, paneRect.width - rowRect.width);
    const extra = measureExtra ? measureExtra(row, limits.rootPx, measureText) : limits.rootPx * 0.5;
    const total = Math.ceil(textW + rowChrome + paneChrome + extra);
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
  onHold?.("start");
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  if (!reduced) paneEl.classList.add("split-animating");
  const rem = applyPaneWidthPx(paneEl, fitPx, limits.rootPx);
  onHold?.("move", reduced ? fitPx : undefined);
  syncHandleAria(handleEl, paneEl, limits, fitPx);
  onScheduleRem(rem);
  animatePaneOnce(paneEl, onHold);
}

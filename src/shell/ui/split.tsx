// UX1, UX4, UX23: shared Split pane wrapper and accessible vertical divider.
// Drag/keyboard/auto-fit/storage logic lives in lazy `split-drag.ts` (loaded on interaction).
// A complete press-and-release before `split-drag.ts` arrives ends cleanly without resizing.

import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { notifyPanesChanged } from "../panes";
import type { DragController } from "./split-drag";
import {
  acquireBodyDrag,
  measureLimits,
  releaseBodyDrag,
  restoreFocusAfterDrag,
  syncHandleAria,
} from "./split-measure";
import { readPaneWidth, type DebouncedWriter } from "./split-state";

export { readPaneWidth };

let splitDragPromise: Promise<typeof import("./split-drag")> | null = null;
let loadedSplitDrag: typeof import("./split-drag") | null = null;

function loadSplitDrag(): Promise<typeof import("./split-drag")> {
  if (splitDragPromise === null) {
    splitDragPromise = import("./split-drag")
      .then(mod => {
        loadedSplitDrag = mod;
        return mod;
      })
      .catch(err => {
        splitDragPromise = null;
        throw err;
      });
  }
  return splitDragPromise;
}

interface PendingPress {
  pointerId: number;
  startX: number;
  lastX: number;
  prevFocus: HTMLElement | null;
  ended: boolean;
  detach: () => void;
}

export interface SplitHandleProps {
  /** Storage key inside `localStorage["atom.panes"]`; omit for unpersisted overflow panes. */
  name?: string;
  /** Which side of the container the resizable pane sits on (sign flip stays inside Split). */
  side: "start" | "end";
  /** Default pane width CSS expression (e.g. `var(--tree-width)`). */
  own: string;
  /** Minimum pane width CSS expression (e.g. `var(--pane-min)`). */
  min: string;
  /** Minimum width reserved for the remaining sibling area (e.g. `var(--content-min)`). */
  restMin?: string;
  /** Accessible separator name (e.g. `"Width of the folders"`). */
  label: string;
  /** ID of the pane element controlled by this separator. */
  controlsId?: string;
  /** Element whose `--split-w` CSS variable and measured width are resized. */
  paneRef: RefObject<HTMLElement | null>;
  /** Outer container whose width bounds `restMin`. */
  containerRef: RefObject<HTMLElement | null>;
  /** Optional row selector for auto-fit measurement on Enter / double-click (measures drawn rows). */
  measureSelector?: string;
  /** Optional name text selector inside each measured row. */
  nameSelector?: string;
  /** Optional extra trailing room (in px) reserved beyond a row's measured chrome during auto-fit. */
  measureExtra?: (row: HTMLElement, rootPx: number, measureText: (el: HTMLElement) => number) => number;
  /** Optional class added to the separator element. */
  class?: string;
  /** Roving tabIndex override. */
  tabIndex?: number;
  /** Optional callback when handle receives focus. */
  onFocus?: () => void;
  /** Optional lifecycle callback while a divider is held, moved, released, or cancelled. */
  onHold?: (event: "start" | "move" | "end" | "cancel", panePx?: number) => void;
}

/** Accessible vertical pane divider with lazy drag, keyboard, auto-fit, and storage. */
export function SplitHandle({
  name,
  side,
  own,
  min,
  restMin,
  label,
  controlsId,
  paneRef,
  containerRef,
  measureSelector,
  nameSelector,
  measureExtra,
  class: className,
  tabIndex = 0,
  onFocus,
  onHold,
}: SplitHandleProps) {
  const handleRef = useRef<HTMLDivElement>(null);
  const ownerRef = useRef(Symbol("split-divider"));
  const unmountedRef = useRef(false);
  const pendingRef = useRef<PendingPress | null>(null);
  const activeDragRef = useRef<DragController | null>(null);
  const writerRef = useRef<DebouncedWriter | null>(null);
  const hasStoredRef = useRef(readPaneWidth(name) !== null);

  const syncAriaOnce = () => {
    const handleEl = handleRef.current;
    const paneEl = paneRef.current;
    const containerEl = containerRef.current;
    if (handleEl === null || paneEl === null || containerEl === null) return;
    const limits = measureLimits({ containerEl, min, restMin });
    syncHandleAria(handleEl, paneEl, limits);
  };

  useLayoutEffect(() => {
    syncAriaOnce();
  }, [name, min, restMin]);

  useEffect(() => {
    const containerEl = containerRef.current;
    if (containerEl === null || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => syncAriaOnce());
    obs.observe(containerEl);
    return () => obs.disconnect();
  }, [name, min, restMin]);

  useLayoutEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const pending = pendingRef.current;
      if (pending !== null) {
        pending.ended = true;
        pending.detach();
        pendingRef.current = null;
        handleRef.current?.classList.remove("dragging");
        releaseBodyDrag(ownerRef.current);
        try {
          const el = handleRef.current;
          if (el?.hasPointerCapture?.(pending.pointerId)) el.releasePointerCapture(pending.pointerId);
        } catch {}
        onHold?.("cancel");
      }
      if (activeDragRef.current !== null) {
        activeDragRef.current.end(false);
        activeDragRef.current = null;
      }
      if (writerRef.current !== null) {
        writerRef.current.flush();
        writerRef.current = null;
      }
    };
  }, [name]);

  const schedulePersist = (mod: typeof import("./split-drag"), rem: number | null) => {
    hasStoredRef.current = rem !== null;
    if (!name) return;
    if (writerRef.current === null) {
      writerRef.current = mod.createDebouncedWriter(name, 300);
    }
    writerRef.current.schedule(rem);
  };

  const commitPersistNow = (mod: typeof import("./split-drag"), rem: number) => {
    hasStoredRef.current = true;
    if (!name) return;
    if (writerRef.current !== null) writerRef.current.cancel();
    mod.writePaneWidth(name, rem);
  };

  const handlePointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0 || ev.pointerType === "touch") return;
    if (pendingRef.current !== null || activeDragRef.current !== null) return;
    const handleEl = handleRef.current;
    const paneEl = paneRef.current;
    const containerEl = containerRef.current;
    if (handleEl === null || paneEl === null || containerEl === null) return;

    const limits = measureLimits({ containerEl, min, restMin });
    if (Math.round(limits.maxPx) <= Math.round(limits.minPx)) {
      ev.preventDefault();
      syncHandleAria(handleEl, paneEl, limits);
      return;
    }

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ev.preventDefault();
    loadedSplitDrag?.cancelPaneAnimation(paneEl, true);
    onHold?.("start");
    acquireBodyDrag(ownerRef.current);
    handleEl.classList.add("dragging");
    handleEl.focus({ preventScroll: true });
    try {
      handleEl.setPointerCapture?.(ev.pointerId);
    } catch {
      // Some synthetic environments omit pointer capture.
    }

    const onMove = (me: PointerEvent) => {
      if (me.pointerId === pending.pointerId) pending.lastX = me.clientX;
    };
    const cancelPending = () => {
      if (pending.ended) return;
      pending.ended = true;
      pending.detach();
      if (pendingRef.current === pending) pendingRef.current = null;
      handleEl.classList.remove("dragging");
      releaseBodyDrag(ownerRef.current);
      try {
        if (handleEl.hasPointerCapture?.(pending.pointerId)) handleEl.releasePointerCapture(pending.pointerId);
      } catch {}
      onHold?.("cancel");
      restoreFocusAfterDrag(pending.prevFocus, handleEl);
    };
    const onUp = (ue: PointerEvent) => {
      if (ue.pointerId === pending.pointerId) cancelPending();
    };
    const onKeyDownPending = (ke: KeyboardEvent) => {
      if (ke.key === "Escape") {
        ke.preventDefault();
        ke.stopPropagation();
        cancelPending();
      }
    };
    const detach = () => {
      handleEl.removeEventListener("pointermove", onMove);
      handleEl.removeEventListener("pointerup", onUp);
      handleEl.removeEventListener("pointercancel", onUp);
      handleEl.removeEventListener("lostpointercapture", onUp);
      window.removeEventListener("blur", cancelPending);
      window.removeEventListener("keydown", onKeyDownPending, true);
    };
    const pending: PendingPress = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      lastX: ev.clientX,
      prevFocus,
      ended: false,
      detach,
    };
    pendingRef.current = pending;
    handleEl.addEventListener("pointermove", onMove);
    handleEl.addEventListener("pointerup", onUp);
    handleEl.addEventListener("pointercancel", onUp);
    handleEl.addEventListener("lostpointercapture", onUp);
    window.addEventListener("blur", cancelPending);
    window.addEventListener("keydown", onKeyDownPending, true);

    void loadSplitDrag().then(
      mod => {
        if (pending.ended || unmountedRef.current || pendingRef.current !== pending) return;
        pending.detach();
        pendingRef.current = null;
        if (!handleEl.isConnected || !paneEl.isConnected || !containerEl.isConnected) {
          handleEl.classList.remove("dragging");
          releaseBodyDrag(ownerRef.current);
          try {
            if (handleEl.hasPointerCapture?.(pending.pointerId)) handleEl.releasePointerCapture(pending.pointerId);
          } catch {}
          onHold?.("cancel");
          restoreFocusAfterDrag(pending.prevFocus, handleEl);
          return;
        }
        activeDragRef.current = mod.beginPointerDrag({
          owner: ownerRef.current,
          handleEl,
          paneEl,
          containerEl,
          side,
          pointerId: pending.pointerId,
          startX: pending.startX,
          lastX: pending.lastX,
          prevFocus: pending.prevFocus,
          min,
          restMin,
          onCommitRem: rem => commitPersistNow(mod, rem),
          onHold,
          onDone: () => {
            activeDragRef.current = null;
          },
        });
      },
      () => {
        cancelPending();
      },
    );
  };

  const runAutoFit = () => {
    if (pendingRef.current !== null || activeDragRef.current !== null) return;
    const handleEl = handleRef.current;
    const paneEl = paneRef.current;
    const containerEl = containerRef.current;
    if (handleEl === null || paneEl === null || containerEl === null) return;
    void loadSplitDrag().then(
      mod => {
        if (unmountedRef.current || !handleEl.isConnected || !paneEl.isConnected || !containerEl.isConnected) return;
        if (pendingRef.current !== null || activeDragRef.current !== null) return;
        mod.autoFitSplit({
          handleEl,
          paneEl,
          containerEl,
          own,
          min,
          restMin,
          measureSelector,
          nameSelector,
          measureExtra,
          hasStoredWidth: hasStoredRef.current,
          onScheduleRem: rem => schedulePersist(mod, rem),
          onHold,
        });
      },
      () => {},
    );
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home" && ev.key !== "End" && ev.key !== "Enter") {
      return;
    }
    if (pendingRef.current !== null || activeDragRef.current !== null) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    const handleEl = handleRef.current;
    const paneEl = paneRef.current;
    const containerEl = containerRef.current;
    if (handleEl === null || paneEl === null || containerEl === null) return;
    ev.preventDefault();
    ev.stopPropagation();
    const key = ev.key;
    void loadSplitDrag().then(
      mod => {
        if (unmountedRef.current || !handleEl.isConnected || !paneEl.isConnected || !containerEl.isConnected) return;
        if (pendingRef.current !== null || activeDragRef.current !== null) return;
        mod.handleSplitKey(key, {
          handleEl,
          paneEl,
          containerEl,
          side,
          min,
          restMin,
          onScheduleRem: rem => schedulePersist(mod, rem),
          onHold,
          onAutoFit: () => {
            mod.autoFitSplit({
              handleEl,
              paneEl,
              containerEl,
              own,
              min,
              restMin,
              measureSelector,
              nameSelector,
              measureExtra,
              hasStoredWidth: hasStoredRef.current,
              onScheduleRem: rem => schedulePersist(mod, rem),
              onHold,
            });
          },
        });
      },
      () => {},
    );
  };

  return (
    <div
      ref={handleRef}
      class={className ? `split-handle ${className}` : "split-handle"}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controlsId}
      tabIndex={tabIndex}
      data-split-name={name}
      onPointerEnter={() => void loadSplitDrag().catch(() => {})}
      onMouseDown={ev => {
        if (ev.currentTarget.getAttribute("aria-disabled") === "true") ev.preventDefault();
      }}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDblClick={runAutoFit}
      onFocus={() => {
        void loadSplitDrag().catch(() => {});
        syncAriaOnce();
        onFocus?.();
      }}
    />
  );
}

export interface SplitProps {
  /** Storage key inside `localStorage["atom.panes"]`. */
  name: string;
  /** Which side of the container the resizable pane sits on. */
  side: "start" | "end";
  /** Default width CSS expression (e.g. `var(--tree-width)`). */
  own: string;
  /** Minimum width CSS expression (e.g. `var(--pane-min)`). */
  min: string;
  /** Minimum width reserved for the remaining area. */
  restMin?: string;
  /** Accessible name for the divider. */
  label: string;
  /** ID of the pane element controlled by the divider. */
  controlsId?: string;
  /** Optional class added to the outer `.split` container. */
  class?: string;
  /** Optional row selector for auto-fit measurement (measures rows currently drawn). */
  measureSelector?: string;
  /** Optional name text selector inside each measured row. */
  nameSelector?: string;
  /** Optional extra trailing room (in px) reserved beyond a row's measured chrome during auto-fit. */
  measureExtra?: (row: HTMLElement, rootPx: number, measureText: (el: HTMLElement) => number) => number;
  /** Whether the resizable pane should remain visible when printing (defaults to `false`). */
  print?: boolean;
  /** Layout mode for the optional pane (`"overlay"` hides divider and uses `display: contents` without remounting). */
  paneMode?: "split" | "overlay";
  /** Resizable pane content, or `null` when hidden (keeps `.split-rest` mounted in place). */
  pane: ComponentChildren | null;
  /** Remaining sibling content. */
  children: ComponentChildren;
}

/** Shared two-pane resizable layout keeping `.split-rest` and pane identity intact across toggles. */
export function Split({
  name,
  side,
  own,
  min,
  restMin,
  label,
  controlsId,
  class: className,
  measureSelector,
  nameSelector,
  measureExtra,
  print = false,
  paneMode = "split",
  pane,
  children,
}: SplitProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const wasSplitRef = useRef(false);
  const hasPane = pane !== null && pane !== undefined && pane !== false;
  const isOverlay = paneMode === "overlay";
  const isSplit = hasPane && !isOverlay;

  let splitW: string | undefined;
  if (isSplit) {
    if (wasSplitRef.current && paneRef.current !== null) {
      splitW = paneRef.current.style.getPropertyValue("--split-w") || undefined;
    } else {
      const stored = readPaneWidth(name);
      splitW = stored !== null ? `${stored}rem` : undefined;
    }
  }

  useLayoutEffect(() => {
    wasSplitRef.current = isSplit;
    notifyPanesChanged();
    const el = paneRef.current;
    if (!isSplit || el === null || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => notifyPanesChanged());
    obs.observe(el);
    return () => {
      obs.disconnect();
      notifyPanesChanged();
    };
  }, [name, isSplit]);

  const paneStyle: Record<string, string> = {
    "--split-min": min,
    "--split-own": own,
    "--split-rest-min": restMin ?? "0rem",
  };
  if (splitW !== undefined) paneStyle["--split-w"] = splitW;

  const paneEl = (
    <div
      key="pane"
      ref={paneRef}
      class={isOverlay ? "split-pane split-pane-overlay" : "split-pane"}
      data-split-print={print ? "" : undefined}
      style={paneStyle}
    >
      {pane}
    </div>
  );
  const handleEl = (
    <SplitHandle
      key="handle"
      name={name}
      side={side}
      own={own}
      min={min}
      restMin={restMin}
      label={label}
      controlsId={controlsId}
      paneRef={paneRef}
      containerRef={containerRef}
      measureSelector={measureSelector}
      nameSelector={nameSelector}
      measureExtra={measureExtra}
    />
  );
  const restEl = (
    <div key="rest" class="split-rest">
      {children}
    </div>
  );

  return (
    <div ref={containerRef} class={className ? `split ${className}` : "split"}>
      {side === "start" ? (
        <>
          {hasPane ? paneEl : null}
          {isSplit ? handleEl : null}
          {restEl}
        </>
      ) : (
        <>
          {restEl}
          {isSplit ? handleEl : null}
          {hasPane ? paneEl : null}
        </>
      )}
    </div>
  );
}

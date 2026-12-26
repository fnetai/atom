// UX1, UX4, UX20: shared Split pane wrapper and accessible vertical divider.
// Drag/keyboard/auto-fit/storage logic lives in lazy `split-drag.ts` (loaded on interaction).

import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { DragController } from "./split-drag";
import { measureLimits, syncHandleAria } from "./split-measure";
import { readPaneWidth, type DebouncedWriter } from "./split-state";

export { readPaneWidth };

let splitDragPromise: Promise<typeof import("./split-drag")> | null = null;

function loadSplitDrag(): Promise<typeof import("./split-drag")> {
  if (splitDragPromise === null) {
    splitDragPromise = import("./split-drag").catch(err => {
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
  /** Optional maximum width CSS expression for the pane itself. */
  max?: string;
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
  /** Roving tabIndex override (Columns keeps one tab stop across dividers). */
  tabIndex?: number;
  /** Optional callback when handle receives focus (e.g. Columns roving focus). */
  onFocus?: () => void;
}

/** Accessible vertical pane divider with lazy drag, keyboard, auto-fit, and storage. */
export function SplitHandle({
  name,
  side,
  own,
  min,
  restMin,
  max,
  label,
  controlsId,
  paneRef,
  containerRef,
  measureSelector,
  nameSelector,
  tabIndex = 0,
  onFocus,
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
    const limits = measureLimits({ containerEl, min, restMin, max });
    syncHandleAria(handleEl, paneEl, limits);
  };

  useLayoutEffect(() => {
    unmountedRef.current = false;
    syncAriaOnce();
    return () => {
      unmountedRef.current = true;
      const pending = pendingRef.current;
      if (pending !== null) {
        pending.ended = true;
        pending.detach();
        pendingRef.current = null;
        try {
          const el = handleRef.current;
          if (el?.hasPointerCapture?.(pending.pointerId)) el.releasePointerCapture(pending.pointerId);
        } catch {}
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

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ev.preventDefault();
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
      try {
        if (handleEl.hasPointerCapture?.(pending.pointerId)) handleEl.releasePointerCapture(pending.pointerId);
      } catch {}
      if (pending.prevFocus !== null && pending.prevFocus.isConnected && document.activeElement === handleEl) {
        pending.prevFocus.focus({ preventScroll: true });
      }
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
          try {
            if (handleEl.hasPointerCapture?.(pending.pointerId)) handleEl.releasePointerCapture(pending.pointerId);
          } catch {}
          mod.restoreFocusAfterDrag(pending.prevFocus, handleEl);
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
          max,
          onCommitRem: rem => commitPersistNow(mod, rem),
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
    const handleEl = handleRef.current;
    const paneEl = paneRef.current;
    const containerEl = containerRef.current;
    if (handleEl === null || paneEl === null || containerEl === null) return;
    void loadSplitDrag().then(
      mod => {
        if (unmountedRef.current || !handleEl.isConnected || !paneEl.isConnected || !containerEl.isConnected) return;
        mod.autoFitSplit({
          handleEl,
          paneEl,
          containerEl,
          own,
          min,
          restMin,
          max,
          measureSelector,
          nameSelector,
          hasStoredWidth: hasStoredRef.current,
          onScheduleRem: rem => schedulePersist(mod, rem),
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
        mod.handleSplitKey(key, {
          handleEl,
          paneEl,
          containerEl,
          side,
          min,
          restMin,
          max,
          onScheduleRem: rem => schedulePersist(mod, rem),
          onAutoFit: () => {
            mod.autoFitSplit({
              handleEl,
              paneEl,
              containerEl,
              own,
              min,
              restMin,
              max,
              measureSelector,
              nameSelector,
              hasStoredWidth: hasStoredRef.current,
              onScheduleRem: rem => schedulePersist(mod, rem),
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
      class="split-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controlsId}
      tabIndex={tabIndex}
      data-split-name={name}
      onPointerEnter={() => void loadSplitDrag().catch(() => {})}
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
  /** Optional maximum width CSS expression for the pane. */
  max?: string;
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
  max,
  label,
  controlsId,
  class: className,
  measureSelector,
  nameSelector,
  paneMode = "split",
  pane,
  children,
}: SplitProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const hasPane = pane !== null && pane !== undefined && pane !== false;
  const isOverlay = paneMode === "overlay";

  useLayoutEffect(() => {
    const el = paneRef.current;
    if (el === null) return;
    if (hasPane && !isOverlay) {
      const stored = readPaneWidth(name);
      if (stored !== null) el.style.setProperty("--split-w", `${stored}rem`);
      else el.style.removeProperty("--split-w");
    } else {
      el.style.removeProperty("--split-w");
    }
  }, [name, hasPane, isOverlay]);

  const paneEl = (
    <div
      key="pane"
      ref={paneRef}
      class={isOverlay ? "split-pane split-pane-overlay" : "split-pane"}
      style={
        {
          "--split-min": min,
          "--split-own": own,
          "--split-rest-min": restMin ?? "0rem",
        } as Record<string, string>
      }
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
      max={max}
      label={label}
      controlsId={controlsId}
      paneRef={paneRef}
      containerRef={containerRef}
      measureSelector={measureSelector}
      nameSelector={nameSelector}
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
          {hasPane && !isOverlay ? handleEl : null}
          {restEl}
        </>
      ) : (
        <>
          {restEl}
          {hasPane && !isOverlay ? handleEl : null}
          {hasPane ? paneEl : null}
        </>
      )}
    </div>
  );
}

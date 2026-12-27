// UX4, UX20: fixed-height window virtualizer for 1,000+ atom lists and trees.
// Renders only the visible slice (plus overscan) and always retains the focused row so
// keyboard navigation never drops focus, while emitting exact ARIA tree/grid/listbox roles.

import type { ComponentChildren, RefObject, VNode } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

const OVERSCAN = 8;

/** Returns the set of keys whose relative order stayed intact across the full list (O(N log N) patience LIS of new indices). */
function stableKeys(prevKeys: readonly string[], nextKeys: readonly string[]): Set<string> {
  const nextIndex = new Map<string, number>();
  for (let i = 0; i < nextKeys.length; i++) nextIndex.set(nextKeys[i]!, i);
  const candidates: Array<{ key: string; newIdx: number }> = [];
  for (let i = 0; i < prevKeys.length; i++) {
    const k = prevKeys[i]!;
    const ni = nextIndex.get(k);
    if (ni !== undefined) candidates.push({ key: k, newIdx: ni });
  }
  const n = candidates.length;
  if (n === 0) return new Set();
  const tails: number[] = [];
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const val = candidates[i]!.newIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tails[mid]!]!.newIdx < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const kept = new Set<string>();
  for (let cur = tails[tails.length - 1]!; cur !== -1; cur = prev[cur]!) {
    kept.add(candidates[cur]!.key);
  }
  return kept;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  keyOf: (item: T, index: number) => string;
  rowHeight: number;
  role: "tree" | "grid" | "listbox" | "list";
  ariaLabel: string;
  ariaRowCount?: number;
  className?: string;
  scrollRef?: RefObject<HTMLDivElement | null>;
  /** External scroll host (e.g. a `<Pane>`). Avoids a nested scroll container. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** True on Phone where `window` scrolls the page instead of an inner pane. */
  windowScroll?: boolean;
  focusedIndex?: number;
  /** Row key pinned under the pointer during a user action (e.g. toggling a folder in Explorer). */
  anchorKey?: string | null;
  /** Incrementing value that resets scroll to the top without anchoring (e.g. changing sort order). */
  resetScrollKey?: number;
  header?: ComponentChildren;
  footer?: ComponentChildren;
  onNearEnd?: () => void;
  onVisibleRangeChange?: (start: number, end: number) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  renderRow: (item: T, index: number) => ComponentChildren;
}

export function VirtualList<T>({
  items,
  keyOf,
  rowHeight,
  role,
  ariaLabel,
  ariaRowCount,
  className,
  scrollRef,
  scrollContainerRef,
  windowScroll = false,
  focusedIndex,
  anchorKey,
  resetScrollKey,
  header,
  footer,
  onNearEnd,
  onVisibleRangeChange,
  onKeyDown,
  renderRow,
}: VirtualListProps<T>) {
  const internalRef = useRef<HTMLDivElement>(null);
  const hostRef = scrollRef ?? internalRef;
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const [printing, setPrinting] = useState(() => (typeof matchMedia === "function" ? matchMedia("print").matches : false));
  const nearEndFiredForLen = useRef(-1);
  const anchorRef = useRef<{
    keys: string[];
    scrollTop: number;
    windowY: number;
    focusedIndex: number | undefined;
    viewportH: number;
    anchorKey: string | null | undefined;
    resetScrollKey: number | undefined;
  } | null>(null);
  const keys = useMemo(() => items.map((item, i) => keyOf(item, i)), [items]);

  useEffect(() => {
    setMeasuredHeight(null);
  }, [rowHeight]);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia("print");
    const sync = () => setPrinting(mq.matches);
    const onBefore = () => setPrinting(true);
    const onAfter = () => setPrinting(mq.matches);
    mq.addEventListener("change", sync);
    window.addEventListener("beforeprint", onBefore);
    window.addEventListener("afterprint", onAfter);
    return () => {
      mq.removeEventListener("change", sync);
      window.removeEventListener("beforeprint", onBefore);
      window.removeEventListener("afterprint", onAfter);
    };
  }, []);

  useLayoutEffect(() => {
    if (windowScroll) {
      const measure = () => {
        const el = hostRef.current;
        const offset = el !== null ? el.getBoundingClientRect().top + window.scrollY : 0;
        const vh = window.innerHeight || 600;
        const st = Math.max(0, window.scrollY - offset);
        if (anchorRef.current !== null) {
          anchorRef.current.scrollTop = st;
          anchorRef.current.windowY = window.scrollY;
          anchorRef.current.viewportH = vh;
        }
        setViewportH(vh);
        setScrollTop(st);
      };
      measure();
      window.addEventListener("scroll", measure, { passive: true });
      window.addEventListener("resize", measure, { passive: true });
      return () => {
        window.removeEventListener("scroll", measure);
        window.removeEventListener("resize", measure);
      };
    }
    const el = scrollContainerRef?.current ?? hostRef.current;
    if (el === null) return;
    const measure = () => {
      if (el.clientHeight > 0) {
        if (anchorRef.current !== null) anchorRef.current.viewportH = el.clientHeight;
        setViewportH(el.clientHeight);
      }
      if (anchorRef.current !== null) anchorRef.current.scrollTop = el.scrollTop;
      setScrollTop(el.scrollTop);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const onScroll = () => {
      if (anchorRef.current !== null) anchorRef.current.scrollTop = el.scrollTop;
      setScrollTop(el.scrollTop);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [hostRef, scrollContainerRef, windowScroll]);

  const count = items.length;

  // Measure one drawn row directly so spacer math always matches actual rendered row height
  // regardless of font metrics, text size, or platform density (`rowHeight` is only the first guess).
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null || count === 0) return;
    const sampleRow = (): HTMLElement | null => {
      const els = host.querySelectorAll<HTMLElement>(".vlist-body > .vlist-item");
      for (const el of els) {
        const child = el.firstElementChild as HTMLElement | null;
        if (child !== null && (child.classList.contains("tree-loading-row") || child.classList.contains("tree-more-row") || child.classList.contains("tree-failed-row"))) {
          continue;
        }
        return el;
      }
      return els[0] ?? null;
    };
    const updateHeight = () => {
      const sample = sampleRow();
      if (sample === null) return;
      const h = sample.getBoundingClientRect().height;
      if (h >= 16) {
        setMeasuredHeight(prev => (prev !== null && Math.abs(prev - h) <= 0.1 ? prev : h));
      }
    };
    updateHeight();
    const sample = sampleRow();
    if (sample === null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateHeight);
    ro.observe(sample);
    return () => ro.disconnect();
  }, [count, rowHeight, viewportH, printing]);

  const visibleRangeRef = useRef(onVisibleRangeChange);
  visibleRangeRef.current = onVisibleRangeChange;
  const nearEndRef = useRef(onNearEnd);
  nearEndRef.current = onNearEnd;

  const safeHeight = Math.max(1, measuredHeight ?? rowHeight);

  // LV6: keep what one presses under the pointer, or keep the first/focused row among visible rows
  // whose relative order did not change, when rows arrive or go above what is seen. A new order
  // (`resetScrollKey` change) jumps to the top without anchoring.
  useLayoutEffect(() => {
    const prev = anchorRef.current;
    const readCurScrollTop = () => {
      if (windowScroll) {
        const el = hostRef.current;
        const offset = el !== null ? el.getBoundingClientRect().top + window.scrollY : 0;
        return Math.max(0, window.scrollY - offset);
      }
      return (scrollContainerRef?.current ?? hostRef.current)?.scrollTop ?? 0;
    };

    const resetChanged = prev !== null && resetScrollKey !== undefined && prev.resetScrollKey !== resetScrollKey;
    if (resetChanged) {
      if (windowScroll) {
        window.scrollTo({ top: 0, left: window.scrollX, behavior: "instant" });
      } else {
        const el = scrollContainerRef?.current ?? hostRef.current;
        if (el !== null) el.scrollTop = 0;
      }
      setScrollTop(0);
      anchorRef.current = {
        keys,
        scrollTop: 0,
        windowY: 0,
        focusedIndex,
        viewportH,
        anchorKey,
        resetScrollKey,
      };
      return;
    }

    const keysChanged =
      prev !== null &&
      (prev.keys.length !== keys.length || prev.keys.some((k, i) => k !== keys[i]));

    if (prev !== null && keysChanged && prev.keys.length > 0 && keys.length > 0) {
      const pinnedKey = anchorKey ?? prev.anchorKey ?? null;
      let oldIdx = -1;
      let newIdx = -1;

      if (pinnedKey !== null) {
        const po = prev.keys.indexOf(pinnedKey);
        const pn = keys.indexOf(pinnedKey);
        if (po !== -1 && pn !== -1) {
          oldIdx = po;
          newIdx = pn;
        }
      } else if (prev.scrollTop > 0) {
        let clippedTop = 0;
        if (windowScroll) {
          const barBottom = Math.max(0, document.querySelector<HTMLElement>(".top-bar")?.getBoundingClientRect().bottom ?? 0);
          const hostTop = Math.max(0, hostRef.current?.getBoundingClientRect().top ?? 0);
          clippedTop = Math.max(0, barBottom - hostTop);
        }
        // Use ceil so we anchor on the first row whose top edge is in view rather than a sliver tucked behind the top edge or sticky header.
        const firstVisible = Math.min(prev.keys.length - 1, Math.max(0, Math.ceil((prev.scrollTop + clippedTop) / safeHeight)));
        const lastVisible = Math.min(
          prev.keys.length - 1,
          Math.max(firstVisible, Math.floor((prev.scrollTop + prev.viewportH - 1) / safeHeight)),
        );
        const stable = stableKeys(prev.keys, keys);
        if (stable.size > 0) {
          let chosenKey: string | null = null;
          if (prev.focusedIndex !== undefined && prev.focusedIndex >= firstVisible && prev.focusedIndex <= lastVisible && prev.focusedIndex < prev.keys.length) {
            const fk = prev.keys[prev.focusedIndex]!;
            if (stable.has(fk)) chosenKey = fk;
          }
          if (chosenKey === null) {
            for (let i = firstVisible; i <= lastVisible && i < prev.keys.length; i++) {
              const k = prev.keys[i]!;
              if (stable.has(k)) {
                chosenKey = k;
                break;
              }
            }
          }
          if (chosenKey !== null) {
            oldIdx = prev.keys.indexOf(chosenKey);
            newIdx = keys.indexOf(chosenKey);
          }
        }
      }

      if (newIdx !== -1 && oldIdx !== -1 && newIdx !== oldIdx) {
        const delta = (newIdx - oldIdx) * safeHeight;
        const nextScrollTop = Math.max(0, prev.scrollTop + delta);
        const nextWindowY = windowScroll ? Math.max(0, prev.windowY + delta) : 0;
        if (windowScroll) {
          window.scrollTo({ top: nextWindowY, left: window.scrollX, behavior: "instant" });
        } else {
          const el = scrollContainerRef?.current ?? hostRef.current;
          if (el !== null) el.scrollTop = nextScrollTop;
        }
        setScrollTop(nextScrollTop);
        anchorRef.current = {
          keys,
          scrollTop: nextScrollTop,
          windowY: nextWindowY,
          focusedIndex,
          viewportH,
          anchorKey,
          resetScrollKey,
        };
        return;
      }
    }

    anchorRef.current = {
      keys,
      scrollTop: readCurScrollTop(),
      windowY: windowScroll ? window.scrollY : 0,
      focusedIndex,
      viewportH,
      anchorKey,
      resetScrollKey,
    };
  }, [items, focusedIndex, anchorKey, resetScrollKey, safeHeight, viewportH, windowScroll]);

  const visibleStart = printing ? 0 : Math.max(0, Math.floor(scrollTop / safeHeight) - OVERSCAN);
  const visibleEnd = printing ? count - 1 : Math.min(count - 1, Math.ceil((scrollTop + viewportH) / safeHeight) + OVERSCAN);

  useEffect(() => {
    if (visibleRangeRef.current !== undefined && count > 0 && visibleEnd >= visibleStart) {
      visibleRangeRef.current(visibleStart, visibleEnd);
    }
  }, [visibleStart, visibleEnd, count]);

  useEffect(() => {
    if (nearEndRef.current === undefined || count === 0) return;
    if (visibleEnd >= count - 12 && nearEndFiredForLen.current !== count) {
      nearEndFiredForLen.current = count;
      nearEndRef.current();
    }
  }, [visibleEnd, count]);

  useEffect(() => {
    if (count < nearEndFiredForLen.current) nearEndFiredForLen.current = -1;
  }, [count]);

  // Build visible indices, always keeping `focusedIndex` mounted so keyboard focus never vanishes.
  const indices: number[] = [];
  if (focusedIndex !== undefined && focusedIndex >= 0 && focusedIndex < visibleStart && focusedIndex < count) indices.push(focusedIndex);
  for (let i = visibleStart; i <= visibleEnd; i++) indices.push(i);
  if (focusedIndex !== undefined && focusedIndex > visibleEnd && focusedIndex < count) indices.push(focusedIndex);

  const rootFont =
    typeof document !== "undefined" ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
  // Every row stands where it belongs, also the chosen one outside the window, so that a scroll to it goes to its true
  // place. One flat list with keys: a row that enters or leaves the window stays the same element and keeps the focus.
  const drawn: VNode[] = [];
  let next = 0;
  const room = (until: number) => {
    if (until <= next) return;
    const height = `${((until - next) * safeHeight) / rootFont}rem`;
    drawn.push(<div key={`vlist-room:${drawn.length === 0 ? "top" : until === count ? "end" : "between"}`} class="vlist-spacer" style={{ height }} aria-hidden="true" />);
  };
  for (const idx of indices) {
    room(idx);
    drawn.push(
      <div key={keyOf(items[idx]!, idx)} class="vlist-item" role="presentation">
        {renderRow(items[idx]!, idx)}
      </div>,
    );
    next = idx + 1;
  }
  room(count);
  const baseClass = windowScroll || scrollContainerRef !== undefined ? "vlist-inline" : "vlist";

  return (
    <div
      ref={hostRef}
      class={className ? `${baseClass} ${className}` : baseClass}
      role={role}
      aria-label={ariaLabel}
      aria-rowcount={role === "grid" ? ariaRowCount : undefined}
      data-row-height={safeHeight.toFixed(2)}
      onKeyDown={onKeyDown}
    >
      {header}
      {count > 0 ? (
        <div class="vlist-body" role="presentation">
          {drawn}
        </div>
      ) : null}
      {footer}
    </div>
  );
}

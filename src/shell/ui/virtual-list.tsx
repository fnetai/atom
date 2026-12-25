// UX4, UX20: fixed-height window virtualizer for 1,000+ atom lists and trees.
// Renders only the visible slice (plus overscan) and always retains the focused row so
// keyboard navigation never drops focus, while emitting exact ARIA tree/grid/listbox roles.

import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

const OVERSCAN = 8;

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
        setViewportH(window.innerHeight || 600);
        setScrollTop(Math.max(0, window.scrollY - offset));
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
      if (el.clientHeight > 0) setViewportH(el.clientHeight);
      setScrollTop(el.scrollTop);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const onScroll = () => setScrollTop(el.scrollTop);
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
  const hasFocusBefore = focusedIndex !== undefined && focusedIndex >= 0 && focusedIndex < visibleStart && focusedIndex < count;
  const hasFocusAfter = focusedIndex !== undefined && focusedIndex > visibleEnd && focusedIndex < count;
  if (hasFocusBefore) indices.push(focusedIndex!);
  for (let i = visibleStart; i <= visibleEnd; i++) indices.push(i);
  if (hasFocusAfter) indices.push(focusedIndex!);

  const topPad = visibleStart * safeHeight - (hasFocusBefore ? safeHeight : 0);
  const bottomPad = Math.max(0, (count - 1 - visibleEnd) * safeHeight - (hasFocusAfter ? safeHeight : 0));
  const rootFont =
    typeof document !== "undefined" ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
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
          {topPad > 0 ? <div class="vlist-spacer" style={{ height: `${topPad / rootFont}rem` }} aria-hidden="true" /> : null}
          {indices.map(idx => (
            <div key={keyOf(items[idx]!, idx)} class="vlist-item" role="presentation">
              {renderRow(items[idx]!, idx)}
            </div>
          ))}
          {bottomPad > 0 ? <div class="vlist-spacer" style={{ height: `${bottomPad / rootFont}rem` }} aria-hidden="true" /> : null}
        </div>
      ) : null}
      {footer}
    </div>
  );
}

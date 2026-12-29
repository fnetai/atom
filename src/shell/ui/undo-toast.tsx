// Shared floating Undo toast and stacking Foot anchored by `--page-start` (UX2, UX3, UX7).

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { setFootRoom } from "./foot-room";

/** Single fixed foot container that stacks UndoToast and SelectionBar without overlap at any text size. */
export function Foot({
  phone = false,
  hasBar = false,
  children,
}: {
  phone?: boolean;
  hasBar?: boolean;
  children: ComponentChildren;
}) {
  const footRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = footRef.current;
    if (el === null) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const covered = rect.height > 0 ? Math.max(0, Math.ceil(window.innerHeight - rect.top)) : 0;
      setFootRoom(covered);
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      setFootRoom(0);
    };
  }, []);
  const cls = `shell-foot${phone ? " phone" : ""}${hasBar ? " has-bar" : ""}`;
  return (
    <div ref={footRef} class={cls}>
      {children}
    </div>
  );
}

export function UndoToast({
  text,
  spoken,
  actionLabel = "Undo",
  phone = false,
  onAction,
  onPause,
}: {
  text: string;
  spoken?: string;
  actionLabel?: string;
  phone?: boolean;
  onAction: () => void;
  onPause?: (paused: boolean) => void;
}) {
  const cls = `bin-toast${phone ? " phone" : ""}`;
  const hasSeparateSpoken = spoken !== undefined && spoken !== text;
  return (
    <div
      class={cls}
      role="status"
      aria-live="polite"
      onMouseEnter={onPause ? () => onPause(true) : undefined}
      onMouseLeave={onPause ? () => onPause(false) : undefined}
      onFocusIn={onPause ? () => onPause(true) : undefined}
      onFocusOut={onPause ? () => onPause(false) : undefined}
    >
      <span class="bin-toast-text" aria-hidden={hasSeparateSpoken ? "true" : undefined}>
        <bdi dir="auto">{text}</bdi>
      </span>
      {hasSeparateSpoken ? <span class="visually-hidden">{spoken}</span> : null}
      <button type="button" class="button small bin-toast-undo" onClick={onAction}>
        {actionLabel}
      </button>
    </div>
  );
}

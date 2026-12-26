// Shared floating Undo toast and stacking Foot anchored by `--page-start` (UX2, UX3, UX7).

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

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
      document.documentElement.style.setProperty("--foot-height", `${covered}px`);
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--foot-height");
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
  actionLabel = "Undo",
  phone = false,
  onAction,
  onPause,
}: {
  text: string;
  actionLabel?: string;
  phone?: boolean;
  onAction: () => void;
  onPause?: (paused: boolean) => void;
}) {
  const cls = `bin-toast${phone ? " phone" : ""}`;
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
      <span class="bin-toast-text">
        <bdi dir="auto">{text}</bdi>
      </span>
      <button type="button" class="bin-toast-undo" onClick={onAction}>
        {actionLabel}
      </button>
    </div>
  );
}

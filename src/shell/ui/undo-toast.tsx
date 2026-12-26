// Shared floating Undo toast and stacking Foot anchored by `--page-start` (UX2, UX3, UX7).

import type { ComponentChildren } from "preact";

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
  const cls = `shell-foot${phone ? " phone" : ""}${hasBar ? " has-bar" : ""}`;
  return <div class={cls}>{children}</div>;
}

export function UndoToast({
  text,
  actionLabel = "Undo",
  stacked = false,
  phone = false,
  onAction,
  onPause,
}: {
  text: string;
  actionLabel?: string;
  stacked?: boolean;
  phone?: boolean;
  onAction: () => void;
  onPause?: (paused: boolean) => void;
}) {
  const cls = `bin-toast${phone ? " phone" : ""}${stacked ? " stacked" : ""}`;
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

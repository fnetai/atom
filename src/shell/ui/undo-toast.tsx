// Shared floating Undo toast anchored cleanly above the bottom edge (or stacked above a selection bar).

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

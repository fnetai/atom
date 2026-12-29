// UX4, UX7: shared "…" trigger button for row menus (`row`, `phone`, and `bin` looks), kept separate
// from `action-menu.tsx` so list views can render row triggers without statically pulling in the menu.

import type { Ref } from "preact";
import { DotsIcon } from "./icons";

/** Shared "…" trigger button for row menus (`row`, `phone`, and `bin` looks). */
export function MoreButton({
  label,
  variant,
  popup,
  expanded,
  disabled,
  hiddenFromTree,
  liveId,
  class: cls,
  buttonRef,
  onClick,
}: {
  label: string;
  variant: "row" | "phone" | "bin";
  popup?: "menu" | "dialog";
  expanded?: boolean;
  disabled?: boolean;
  hiddenFromTree?: boolean;
  liveId?: string;
  class?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: (ev: MouseEvent) => void;
}) {
  const base = variant === "phone" ? "phone-row-dots" : variant === "bin" ? "atoms-bin-dots" : "row-dots-btn";
  return (
    <button
      type="button"
      ref={buttonRef}
      class={cls ? `${base} ${cls}` : base}
      data-live-id={liveId}
      disabled={disabled}
      aria-label={label}
      aria-haspopup={popup ?? (variant === "phone" ? "dialog" : "menu")}
      aria-expanded={expanded !== undefined ? (expanded ? "true" : "false") : undefined}
      aria-hidden={hiddenFromTree ? "true" : undefined}
      tabIndex={hiddenFromTree ? -1 : undefined}
      onClick={onClick}
    >
      <DotsIcon />
    </button>
  );
}

// UX10, AC10, SR9, MK6, MK8: list row component and trailing check icon, kept outside Home's entry chunk (SH4).

import type { ComponentChildren } from "preact";
import { Chevron } from "./components";
import { DocumentIcon, FolderIcon } from "./folder-icon";

/** AC10: trailing check mark for checked sheet rows. */
export function CheckIcon() {
  return (
    <svg class="icon small check-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/**
 * A row of a list: the sign of its kind, its name and, under it, what a person reads of it
 * (UX10); a chevron where it opens a list. The rows of one list are of one height. When `option`
 * is true, renders as an ARIA `role="option"` for a combobox listbox (SC6).
 */
export function Row({
  id,
  liveId,
  title,
  detail,
  below,
  chevron,
  checked,
  state,
  kind,
  icon,
  option,
  waiting,
  action,
  disabled,
  tabIndex,
  onClick,
}: {
  id?: string;
  /** Stable atom/row id for LV6 focus recovery when a focused row is removed live. */
  liveId?: string;
  title: ComponentChildren;
  detail?: ComponentChildren;
  /** SR9: optional secondary content below the detail line (e.g. search passage and screen-reader match kind). */
  below?: ComponentChildren;
  chevron?: boolean;
  /** AC10: selected choice in a filter/option sheet (trailing check in `--accent-ink` + `aria-current="true"`). */
  checked?: boolean;
  state?: "on" | "focus";
  kind?: "folder" | "document";
  icon?: ComponentChildren;
  option?: boolean;
  /** Pressed, and what it opens is still asked for: a spinner at its end (UX5, UX13). */
  waiting?: boolean;
  /** MK8: a row that does something rather than opens: its word in `--accent-ink`, or `--danger`; no sign of a kind, no chevron. */
  action?: "accent" | "danger";
  /** Shown and not pressable: in `--soft`, read as not pressable (MK6). */
  disabled?: boolean;
  /** UX4: roving tabindex (0 / -1) for arrow-key navigated lists. */
  tabIndex?: number;
  onClick: () => void;
}) {
  const leading = action ? null : (icon ?? (kind === "folder" ? <FolderIcon /> : kind === "document" ? <DocumentIcon /> : null));
  const body = (
    <>
      {leading}
      <span class="row-text">
        <span class="row-title">{title}</span>
        {detail ? <span class="row-detail">{detail}</span> : null}
        {below}
      </span>
      {waiting ? <span class="spinner" aria-hidden="true" /> : checked ? <CheckIcon /> : chevron && !action ? <Chevron /> : null}
    </>
  );
  if (option) {
    return (
      <li
        id={id}
        role="option"
        aria-selected={state === "focus"}
        class="row-item"
        onMouseDown={event => event.preventDefault()}
        onClick={onClick}
      >
        <div class={`row option${state ? ` ${state}` : ""}`}>{body}</div>
      </li>
    );
  }
  return (
    <li class="row-item">
      <button class={`row${state ? ` ${state}` : ""}${action ? ` action ${action}` : ""}`} type="button" tabIndex={tabIndex} data-live-id={liveId} onClick={disabled ? undefined : onClick} aria-disabled={disabled ? "true" : undefined} aria-current={state === "focus" || checked ? "true" : undefined} aria-busy={waiting ? "true" : undefined}>
        {body}
      </button>
    </li>
  );
}

// Shared icons and inline text helpers used by both Activity lists and lazy TriggerDetail.

import type { ComponentChildren } from "preact";
import type { StatusIconKind, Tone } from "../activity-words";
import { canGoBackTo } from "../address";
import { plainShown } from "../announce";
import { AlertIcon } from "../ui/components";

/** Reads sanitized Trigger back label from `history.state.over` when pushed from Trigger detail. */
export function triggerBackFromState(split: boolean): string | null {
  if (split) return null;
  const stepState = history.state as { from?: string; over?: string } | null;
  if (
    typeof stepState?.from === "string" &&
    stepState.from.startsWith("/activity/triggers/") &&
    typeof stepState.over === "string" &&
    stepState.over !== "" &&
    canGoBackTo(stepState.from)
  ) {
    return plainShown(stepState.over);
  }
  return null;
}

export function ClockIcon({ muted }: { muted?: boolean }) {
  return (
    <svg class={muted ? "icon act-tone-soft" : "icon act-tone-accent"} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M12 7.5v4.5l3 2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function BoltIcon({ muted }: { muted?: boolean }) {
  return (
    <svg class={muted ? "icon act-tone-soft" : "icon act-tone-accent"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M13 3.5L6.5 13h5l-1 7.5L17.5 11h-5z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
    </svg>
  );
}

export function StatusIcon({ kind, tone }: { kind: StatusIconKind; tone: Tone }) {
  const cls = `icon act-tone-${tone}`;
  if (kind === "problem") {
    return (
      <span class={`act-icon-wrap act-tone-${tone}`} aria-hidden="true">
        <AlertIcon />
      </span>
    );
  }
  if (kind === "waiting") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M12 7.5v4.5l3 1.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "finished") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M8.5 12.5l2.5 2.5 4.5-5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "cancelled") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M9 9l6 6M15 9l-6 6" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      </svg>
    );
  }
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M10 8.5l5.5 3.5-5.5 3.5z" fill="currentColor" />
    </svg>
  );
}

export function isolatedJoin(items: readonly string[], sep = ", "): ComponentChildren {
  return items.map((text, idx) => (
    <>
      {idx > 0 ? sep : null}
      <bdi dir="auto">{text}</bdi>
    </>
  ));
}

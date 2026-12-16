// UX7, MK12, SH4: modal dialog sheet, loaded lazily with the views and actions that open one.

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { focusViewTitle } from "../live";
import { Button } from "./components";

/** What a sheet's action is: its word, whether it may be pressed, whether it deletes, whether its answer is on its way (MK11). */
export interface SheetAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  busy?: boolean;
  /** How a reader of the screen hears it, where that says more than its word (MK6). */
  name?: string;
}

/**
 * A dialog over the view: from the bottom on a phone, in the middle wider. MK12: a modal dialog
 * of the browser's (the page behind it inert), a form whose action alone submits it (Enter in
 * its field is its action; Enter on a focused button presses that button), giving the focus as
 * it opens to its field (selected), to Cancel, or to its first button; at most the height of
 * what is seen of the page, above the screen's keyboard, its title and actions held while what
 * is between them scrolls. Esc, Cancel and a press outside close it.
 */
export function Sheet({
  title,
  onClose,
  children,
  shown,
  under,
  cancel,
  primary,
  focus,
  label,
  tall,
  head,
  note,
}: {
  title: ComponentChildren;
  onClose: () => void;
  children?: ComponentChildren;
  shown?: boolean;
  /** A line under the title: where it acts (MK3). */
  under?: ComponentChildren;
  cancel?: string;
  primary?: SheetAction;
  focus?: "field" | "cancel";
  /** The name a reader of the screen hears, where the title drawn is cut (MK13). */
  label?: string;
  /** A sheet one walks in: one size whatever it shows (MK6). */
  tall?: boolean;
  /** Held under the title while the body scrolls: where one is in a list of places, and the way up (MK6). */
  head?: ComponentChildren;
  /** Held just above the actions while the body scrolls: a line about the action (MK6, MK12). */
  note?: ComponentChildren;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  // MK11: while its action's answer is on its way, the sheet stays: a change is never made behind a closed sheet.
  close.current = () => {
    if (!primary?.busy) onClose();
  };
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const shown = dialog.current;
    if (shown === null) return;
    if (!shown.open) shown.showModal();
    const field = shown.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
    if (focus === "field" && field !== null) {
      field.focus();
      field.select();
    } else if (focus === "cancel") shown.querySelector<HTMLElement>(".sheet-cancel")?.focus();
    else shown.querySelector<HTMLElement>("button")?.focus();
    // Above the screen's keyboard, and no taller than what is seen of the page.
    const viewport = window.visualViewport;
    const fit = () => {
      if (viewport === null) return;
      shown.style.setProperty("--seen-height", `${viewport.height}px`);
      shown.style.setProperty("--keyboard", `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`);
    };
    fit();
    viewport?.addEventListener("resize", fit);
    viewport?.addEventListener("scroll", fit);
    return () => {
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
      if (shown.open) shown.close();
      if (before !== null && before.isConnected) before.focus();
      else focusViewTitle();
    };
  }, []);
  const act = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (primary !== undefined && !primary.disabled && !primary.busy) primary.onClick();
  };
  const content = (
    <>
      {shown ? <h2 class="sheet-title">{title}</h2> : null}
      {under ? <p class="sheet-under">{under}</p> : null}
      {head ? <div class="sheet-head">{head}</div> : null}
      <div class="sheet-body">{children}</div>
      {note ? <div class="sheet-note">{note}</div> : null}
      {cancel || primary ? (
        <div class="sheet-actions">
          {primary ? (
            <Button type="submit" kind={primary.danger ? "danger" : "primary"} disabled={primary.disabled} busy={primary.busy} label={primary.name}>
              {primary.label}
            </Button>
          ) : null}
          {cancel ? (
            <Button kind="quiet" onClick={() => close.current()} cancel>
              {cancel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
  const dialogLabel = label ?? (typeof title === "string" ? title : undefined);
  return (
    <dialog
      class="scrim"
      ref={dialog}
      aria-label={dialogLabel}
      onCancel={event => {
        event.preventDefault();
        close.current();
      }}
      onClick={event => event.target === event.currentTarget && close.current()}
    >
      {primary !== undefined ? (
        <form class={tall ? "sheet tall" : "sheet"} method="dialog" noValidate onSubmit={act}>
          {content}
        </form>
      ) : (
        <div class={tall ? "sheet tall" : "sheet"}>{content}</div>
      )}
    </dialog>
  );
}

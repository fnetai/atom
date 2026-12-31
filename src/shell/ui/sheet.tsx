// UX7, MK12, SH4: modal dialog sheet, loaded lazily with the views and actions that open one.

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { adoptReturnedFocusOrigin } from "../late-focus";
import { focusViewTitle } from "../live";
import { sheetOpener } from "../state";
import { Button } from "./components";

export function captureSheetOpener(): { el: HTMLElement | null; rowId: string | null } {
  const remembered = sheetOpener.current;
  sheetOpener.current = null;
  const active = document.activeElement;
  const isEl = (x: Element | null): x is HTMLElement =>
    x !== null && x !== document.body && x !== document.documentElement && x instanceof HTMLElement;
  const el = isEl(remembered) && remembered.isConnected ? remembered : isEl(active) ? active : null;
  const rowId = el?.closest("[data-live-id]")?.getAttribute("data-live-id") ?? null;
  return { el, rowId };
}

/** Whether something other than the page itself and the closing `dialog` has the focus. */
const focusIsTaken = (dialog: HTMLElement | null): boolean => {
  const active = document.activeElement;
  return (
    active !== null &&
    active !== document.body &&
    active !== document.documentElement &&
    !(dialog !== null && dialog.contains(active))
  );
};

export function restoreSheetOpener(saved: { el: HTMLElement | null; rowId: string | null }, dialog: HTMLElement | null): void {
  if (focusIsTaken(dialog)) return;
  if (document.querySelector("dialog[open]") !== null) return;
  const fallback = (): void => {
    if (saved.rowId !== null) {
      const row = document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(saved.rowId)}"]`);
      if (row !== null && row.isConnected && row.closest("[inert]") === null) {
        row.focus();
        if (document.activeElement === row) {
          adoptReturnedFocusOrigin(dialog, row);
          return;
        }
      }
    }
    // What closed the sheet may give the focus to a control of its own (Rename, the made folder): the
    // title takes it only where nothing else has it then.
    focusViewTitle(() => focusIsTaken(dialog));
  };
  const focusTarget = (el: HTMLElement | null): boolean => {
    if (el === null || !el.isConnected) return false;
    if (el.closest("[inert]") !== null) {
      queueMicrotask(() => {
        if (document.querySelector("dialog[open]") !== null) return;
        if (el.isConnected && el.closest("[inert]") === null) {
          el.focus();
          if (document.activeElement === el) {
            adoptReturnedFocusOrigin(dialog, el);
            return;
          }
        }
        fallback();
      });
      return true;
    }
    el.focus();
    if (document.activeElement === el) {
      adoptReturnedFocusOrigin(dialog, el);
      return true;
    }
    return false;
  };
  if (focusTarget(saved.el)) return;
  fallback();
}

/** What a sheet's action is: its word, whether it may be pressed, whether it deletes, whether its answer is on its way (MK11). */
export interface SheetAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  busy?: boolean;
  /** Allows closing the sheet while busy (e.g. during a post-failure retry hold after the request already ended). */
  closable?: boolean;
  /** How a reader of the screen hears it, where that says more than its word (MK6). */
  name?: string;
}

/**
 * A dialog over the view: from the bottom on a phone, in the middle wider. MK12: a modal dialog
 * of the browser's (the page behind it inert), a form whose non-danger action submits it (Enter
 * in its field is its action; a danger action is never the default button — it opens with focus
 * on Cancel and Enter never submits it), giving the focus as it opens to Cancel (always when
 * primary is danger), to its field (selected), or to its first button; at most the height of
 * what is seen of the page, above the screen's keyboard, its title and actions held while what
 * is between them scrolls. Esc, Cancel and a press outside close it.
 */
export function Sheet({
  title,
  onClose,
  children,
  titleHidden,
  under,
  cancel,
  primary,
  actions,
  focus,
  label,
  tall,
  head,
  note,
}: {
  title: ComponentChildren;
  onClose: () => void;
  children?: ComponentChildren;
  /** Hides the visible heading on non-danger sheets that draw their own heading or list label. */
  titleHidden?: boolean;
  /** A line under the title: where it acts (MK3). */
  under?: ComponentChildren;
  cancel?: string;
  primary?: SheetAction;
  /** Custom action row held at the sheet's foot when a sheet has more than one action (MK12, SH13). */
  actions?: ComponentChildren;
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
  const danger = primary?.danger === true;
  const hasPrimary = primary !== undefined;
  const dialog = useRef<HTMLDialogElement>(null);
  const wasDanger = useRef(danger);
  const wasPrimary = useRef(hasPrimary);
  const unmounting = useRef(false);
  const locked = primary?.busy === true && primary?.closable !== true;
  const busyRef = useRef(locked);
  busyRef.current = locked;
  const close = useRef(onClose);
  // MK11: while its action's answer is on its way, the sheet stays: a change is never made behind a closed sheet.
  close.current = () => {
    if (!busyRef.current) onClose();
  };
  const focusCancelOrSafe = (shown: HTMLDialogElement) => {
    const safe = shown.querySelector<HTMLElement>(".sheet-cancel") ?? shown.querySelector<HTMLElement>("button:not(.danger)");
    if (safe !== null) safe.focus();
    else shown.focus();
  };
  useLayoutEffect(() => {
    const saved = captureSheetOpener();
    const shown = dialog.current;
    if (shown === null) return;
    if (!shown.open) shown.showModal();
    const field = shown.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
    const cancelButton = shown.querySelector<HTMLElement>(".sheet-cancel");
    if (danger) {
      focusCancelOrSafe(shown);
    } else if (focus === "field" && field !== null) {
      field.focus();
      field.select();
    } else if (focus === "cancel" && cancelButton !== null) {
      cancelButton.focus();
    } else {
      shown.querySelector<HTMLElement>("button")?.focus();
    }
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
    unmounting.current = false;
    return () => {
      unmounting.current = true;
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
      if (shown.open) shown.close();
      adoptReturnedFocusOrigin(shown);
      restoreSheetOpener(saved, shown);
    };
  }, []);
  useLayoutEffect(() => {
    const prevDanger = wasDanger.current;
    const prevPrimary = wasPrimary.current;
    wasDanger.current = danger;
    wasPrimary.current = hasPrimary;
    const shown = dialog.current;
    if (shown === null) return;
    if (!prevDanger && danger) {
      focusCancelOrSafe(shown);
      return;
    }
    if (prevPrimary && !hasPrimary) {
      const active = document.activeElement;
      if (active === null || active === document.body || active === document.documentElement || !shown.contains(active)) {
        focusCancelOrSafe(shown);
      }
    }
  }, [danger, hasPrimary]);
  const act = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (primary !== undefined && !primary.danger && !primary.disabled && !primary.busy) primary.onClick();
  };
  const content = (
    <>
      {!titleHidden || danger ? <h2 class="sheet-title">{title}</h2> : null}
      {under ? <p class="sheet-under">{under}</p> : null}
      {head ? <div class="sheet-head">{head}</div> : null}
      <div class="sheet-body">{children}</div>
      {note ? <div class="sheet-note">{note}</div> : null}
      {actions ? (
        <div class="sheet-actions">{actions}</div>
      ) : cancel || primary ? (
        <div class="sheet-actions">
          {primary ? (
            <Button
              type={danger ? "button" : "submit"}
              kind={danger ? "danger" : "primary"}
              disabled={primary.disabled}
              busy={primary.busy}
              label={primary.name}
              onClick={
                danger
                  ? () => {
                      if (!primary.disabled && !primary.busy) primary.onClick();
                    }
                  : undefined
              }
            >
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
      onClose={event => {
        if (unmounting.current) return;
        // MK11: if the browser forcibly closed a busy sheet (e.g. Close-Watcher double Escape), re-open it.
        if (busyRef.current) {
          if (!event.currentTarget.open) event.currentTarget.showModal();
          focusCancelOrSafe(event.currentTarget);
        } else {
          close.current();
        }
      }}
      onClick={event => event.target === event.currentTarget && close.current()}
    >
      <form class={tall ? "sheet tall" : "sheet"} method="dialog" noValidate onSubmit={act}>
        {content}
      </form>
    </dialog>
  );
}

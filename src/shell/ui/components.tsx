// UX7: the design system's components. A view is made of these; each keeps UX2's sizes, UX3's
// 44 by 44 to touch and UX4's names and focus, so that a view keeps them by being made of them.

import type { ComponentChildren, InputHTMLAttributes } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusViewTitle, livePaused, retryLive } from "../live";
import { failureBanners, notice } from "../state";
import { LIVE_PAUSED } from "../words";
import "./components.css";

type Kind = "primary" | "plain" | "quiet" | "danger";

/**
 * A control to press: a word, never an icon alone without a name. `danger`: what cannot be
 * undone, its word in `--danger` (MK7, MK12). `busy`: pressed, its answer on its way: not
 * pressed again, and after 100 ms it shows that it waits (MK11).
 */
export function Button({
  kind = "primary",
  onClick,
  type = "button",
  label,
  expanded,
  liveId,
  disabled,
  busy,
  cancel,
  children,
}: {
  kind?: Kind;
  onClick?: () => void;
  type?: "button" | "submit";
  label?: string;
  expanded?: boolean;
  liveId?: string;
  disabled?: boolean;
  busy?: boolean;
  /** A sheet's way out: what its focus may be given to (MK7). */
  cancel?: boolean;
  children: ComponentChildren;
}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return setSlow(false);
    const timer = setTimeout(() => setSlow(true), 100);
    return () => clearTimeout(timer);
  }, [busy]);
  return (
    <button
      class={`button ${kind}${cancel ? " sheet-cancel" : ""}`}
      type={type}
      data-live-id={liveId}
      onClick={busy ? undefined : onClick}
      disabled={disabled}
      aria-disabled={busy ? "true" : undefined}
      aria-busy={busy ? "true" : undefined}
      aria-label={label}
      aria-expanded={expanded === undefined ? undefined : expanded ? "true" : "false"}
    >
      {busy && slow ? <span class="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

/** A control that shows an icon, with the name a reader of the screen says. */
export function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ComponentChildren }) {
  return (
    <button class="icon-button" type="button" aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  );
}

/** The bar at the top of a view: a way back where there is one, its title, what it does. */
export function TopBar({ title, back, actions, search, quiet, heading = true }: { title: ComponentChildren; back?: { label: string; onClick: () => void }; actions?: ComponentChildren; search?: () => void; quiet?: boolean; heading?: boolean }) {
  return (
    <header class={quiet ? "top-bar quiet" : "top-bar"}>
      <div class="top-bar-start">
        {back ? (
          <button class="back" type="button" onClick={back.onClick} aria-label={`Back to ${back.label}`}>
            <Chevron left />
            {/* Where it would say the title again, it says "Back"; a reader of the screen still hears where. */}
            <span class="back-label">{back.label === title ? "Back" : back.label}</span>
          </button>
        ) : null}
      </div>
      {title === "" || title === null || title === undefined ? (
        <span class="top-bar-title-none" />
      ) : heading ? (
        <h1 class="top-bar-title" tabindex={-1}>
          {title}
        </h1>
      ) : (
        <span class="top-bar-title">{title}</span>
      )}
      <div class="top-bar-end">
        {actions}
        {search ? (
          <IconButton label="Search" onClick={search}>
            <SearchIcon />
          </IconButton>
        ) : null}
      </div>
    </header>
  );
}

export interface Place {
  id: string;
  label: string;
  icon: ComponentChildren;
  current: boolean;
  /** AS11: quiet count pill (`1..50` or `50+`), hidden from screen readers while `ariaLabel` says it. */
  badge?: string;
  /** AS11: accessible label when a badge is present (e.g. `"Waiting, 3"`). */
  ariaLabel?: string;
  onClick: () => void;
}

/** UX1, AS11: the places at the bottom of a phone's screen. */
export function TabBar({ places }: { places: Place[] }) {
  return (
    <nav class="tab-bar" aria-label="Places">
      {places.map(place => (
        <button key={place.id} class="tab" type="button" aria-label={place.ariaLabel} aria-current={place.current ? "page" : undefined} onClick={place.onClick}>
          <span class="tab-icon">
            {place.icon}
            {place.badge ? (
              <span class="tab-badge" aria-hidden="true">
                {place.badge}
              </span>
            ) : null}
          </span>
          <span>{place.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** UX1, AS11: the places at the side of a wide screen, with search (SC6) and who signed in at its foot. */
export function SideBar({
  brand,
  search,
  places,
  foot,
}: {
  brand: ComponentChildren;
  search?: { label: string; shortcut: string; onClick: () => void };
  places: Place[];
  foot: ComponentChildren;
}) {
  return (
    <nav class="side-bar" aria-label="Places">
      <div class="brand">{brand}</div>
      {search ? (
        <button class="side-search" type="button" onClick={search.onClick} aria-label={search.label}>
          <SearchIcon />
          <span class="side-search-label">{search.label}</span>
          <kbd class="shortcut" aria-hidden="true">
            {search.shortcut}
          </kbd>
        </button>
      ) : null}
      <div class="side-places">
        {places.map(place => (
          <button key={place.id} class="side-place" type="button" aria-label={place.ariaLabel} aria-current={place.current ? "page" : undefined} onClick={place.onClick}>
            {place.icon}
            <span class="side-place-label">{place.label}</span>
            {place.badge ? (
              <span class="side-badge" aria-hidden="true">
                {place.badge}
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <div class="side-foot">{foot}</div>
    </nav>
  );
}

/** A list of rows, with the name a reader of the screen says. */
/** A list of rows; `inset`, a group with its corners rounded, set in from the view's edges (UX12, UX17). */
export function List({ label, labelledby, inset, children }: { label?: string; labelledby?: string; inset?: boolean; children: ComponentChildren }) {
  return (
    <ul class={inset ? "list inset" : "list"} aria-label={labelledby ? undefined : label} aria-labelledby={labelledby}>
      {children}
    </ul>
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
  chevron,
  state,
  kind,
  icon,
  option,
  waiting,
  action,
  disabled,
  onClick,
}: {
  id?: string;
  /** Stable atom/row id for LV6 focus recovery when a focused row is removed live. */
  liveId?: string;
  title: ComponentChildren;
  detail?: string;
  chevron?: boolean;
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
  onClick: () => void;
}) {
  const leading = action ? null : (icon ?? (kind === "folder" ? <FolderIcon /> : kind === "document" ? <DocumentIcon /> : null));
  const body = (
    <>
      {leading}
      <span class="row-text">
        <span class="row-title">{title}</span>
        {detail ? <span class="row-detail">{detail}</span> : null}
      </span>
      {waiting ? <span class="spinner" aria-hidden="true" /> : chevron && !action ? <Chevron /> : null}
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
      <button class={`row${state ? ` ${state}` : ""}${action ? ` action ${action}` : ""}`} type="button" data-live-id={liveId} onClick={disabled ? undefined : onClick} aria-disabled={disabled ? "true" : undefined} aria-current={state === "focus" ? "true" : undefined} aria-busy={waiting ? "true" : undefined}>
        {body}
      </button>
    </li>
  );
}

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
    const field = shown.querySelector<HTMLInputElement>("input");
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

/** A field with its label, optional caption/description, and inline error with icon (MK12, AS13). */
export function Field({
  label,
  hidden,
  error,
  description,
  optional,
  hint,
  id,
  ...input
}: {
  label: ComponentChildren;
  hidden?: boolean;
  error?: string;
  description?: ComponentChildren;
  optional?: boolean;
  hint?: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  const own = id ?? `field-${String(label).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const descIds = [description ? `${own}-desc` : null, hint ? `${own}-hint` : null, error ? `${own}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field" hidden={hidden}>
      <div class="field-head">
        <label class="field-label" for={own}>
          {label}
        </label>
        {optional ? <span class="field-optional">Optional</span> : null}
      </div>
      {description ? (
        <p class="field-desc" id={`${own}-desc`}>
          {description}
        </p>
      ) : null}
      <input class="field-input" id={own} aria-invalid={error ? "true" : undefined} aria-describedby={descIds} {...input} />
      {hint ? (
        <span class="field-hint" id={`${own}-hint`}>
          {hint}
        </span>
      ) : null}
      <span class="field-error" id={`${own}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/** AS13, AS14: accessible switch (`role="switch"`, >= 44 px hit target, `--control-off` / `--accent`). */
export function Toggle({
  id,
  label,
  description,
  checked,
  disabled,
  error,
  onChange,
}: {
  id: string;
  label: ComponentChildren;
  description?: ComponentChildren;
  checked: boolean;
  disabled?: boolean;
  error?: string;
  onChange: (next: boolean) => void;
}) {
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field">
      <button
        id={id}
        type="button"
        role="switch"
        class={checked ? "toggle on" : "toggle"}
        aria-checked={checked ? "true" : "false"}
        aria-labelledby={`${id}-label`}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={descIds}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span class="toggle-text">
          <span class="toggle-label" id={`${id}-label`}>
            {label}
          </span>
          {description ? (
            <span class="field-desc" id={`${id}-desc`}>
              {description}
            </span>
          ) : null}
        </span>
        <span class="toggle-track" aria-hidden="true">
          <span class="toggle-thumb" />
        </span>
      </button>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </div>
  );
}

export interface ChoiceOption {
  value: string;
  label: ComponentChildren;
}

/** AS13, AS14: inset radio group (`<fieldset>`/`<legend>`, >= 44 px rows, `"None"` when optional). */
export function RadioGroup({
  id,
  name,
  label,
  description,
  optional,
  options,
  value,
  disabled,
  error,
  onChange,
}: {
  id: string;
  name: string;
  label: ComponentChildren;
  description?: ComponentChildren;
  optional?: boolean;
  options: readonly ChoiceOption[];
  value: string | undefined;
  disabled?: boolean;
  error?: string;
  onChange: (next: string | undefined) => void;
}) {
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <fieldset
      class="field radio-group"
      data-field={id}
      role="radiogroup"
      aria-required={!optional ? "true" : undefined}
      aria-invalid={error ? "true" : undefined}
      aria-describedby={descIds}
    >
      <legend class="field-head">
        <span class="field-label">{label}</span>
        {optional ? <span class="field-optional">Optional</span> : null}
      </legend>
      {description ? (
        <p class="field-desc" id={`${id}-desc`}>
          {description}
        </p>
      ) : null}
      <div class={error ? "radio-list invalid" : "radio-list"}>
        {optional ? (
          <label class="radio-row">
            <input
              id={`${id}-none`}
              class="radio-input"
              type="radio"
              name={name}
              checked={value === undefined}
              disabled={disabled}
              onChange={() => onChange(undefined)}
            />
            <span class="radio-dot" aria-hidden="true" />
            <span class="radio-label soft">None</span>
          </label>
        ) : null}
        {options.map((opt, idx) => (
          <label key={opt.value} class="radio-row">
            <input
              id={idx === 0 && !optional ? id : `${id}-${idx}`}
              class="radio-input"
              type="radio"
              name={name}
              checked={value === opt.value}
              disabled={disabled}
              onChange={() => onChange(opt.value)}
            />
            <span class="radio-dot" aria-hidden="true" />
            <span class="radio-label">{opt.label}</span>
          </label>
        ))}
      </div>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </fieldset>
  );
}

/** AS13, AS14: choice picker (> 5 options) opening a scrollable modal `Sheet` with checkmarks (never `<select>`). */
export function PickerField({
  id,
  label,
  sheetTitle,
  description,
  optional,
  options,
  value,
  disabled,
  error,
  onChange,
}: {
  id: string;
  label: ComponentChildren;
  sheetTitle: string;
  description?: ComponentChildren;
  optional?: boolean;
  options: readonly ChoiceOption[];
  value: string | undefined;
  disabled?: boolean;
  error?: string;
  onChange: (next: string | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = value === undefined ? undefined : options.find(o => o.value === value);
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field">
      <div class="field-head">
        <span class="field-label" id={`${id}-label`}>
          {label}
        </span>
        {optional ? <span class="field-optional">Optional</span> : null}
      </div>
      {description ? (
        <p class="field-desc" id={`${id}-desc`}>
          {description}
        </p>
      ) : null}
      <button
        id={id}
        type="button"
        class={selected === undefined ? "picker-trigger placeholder" : "picker-trigger"}
        aria-haspopup="dialog"
        aria-expanded={open ? "true" : "false"}
        aria-labelledby={`${id}-label ${id}-value`}
        aria-required={!optional ? "true" : undefined}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={descIds}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <span class="picker-value" id={`${id}-value`}>
          {selected !== undefined ? selected.label : "Choose…"}
        </span>
        <Chevron />
      </button>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
      {open ? (
        <Sheet title={<bdi dir="auto">{sheetTitle}</bdi>} label={sheetTitle} shown tall cancel="Cancel" onClose={() => setOpen(false)}>
          <List label={sheetTitle} inset>
            {optional ? (
              <li class="row-item">
                <button
                  type="button"
                  class="row"
                  aria-current={value === undefined ? "true" : undefined}
                  onClick={() => {
                    onChange(undefined);
                    setOpen(false);
                  }}
                >
                  <span class="row-text">
                    <span class="row-title picker-clear">Clear</span>
                  </span>
                  {value === undefined ? <CheckIcon /> : null}
                </button>
              </li>
            ) : null}
            {options.map(opt => (
              <li key={opt.value} class="row-item">
                <button
                  type="button"
                  class="row"
                  aria-current={value === opt.value ? "true" : undefined}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <span class="row-text">
                    <span class="row-title">{opt.label}</span>
                  </span>
                  {value === opt.value ? <CheckIcon /> : null}
                </button>
              </li>
            ))}
          </List>
        </Sheet>
      ) : null}
    </div>
  );
}

/** UX5: where an answer has not come within 100 milliseconds, that it is on its way. */
export function Waiting({ label = "Loading" }: { label?: string }) {
  const [shown, show] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => show(true), 100);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div class="waiting" role="status" aria-live="polite">
      {shown ? (
        <>
          <span class="spinner" aria-hidden="true" />
          <span>{label}…</span>
        </>
      ) : null}
    </div>
  );
}

/** What a view says where it has nothing to show. */
export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

/**
 * UX15: a whole view with nothing in it: the sign of what is empty, a title, and under it what
 * is there when something is.
 */
export function EmptyView({ title, sign = "folder", action, children }: { title: string; sign?: "folder" | "atoms" | "sites" | "waiting"; action?: { label: string; onClick: () => void }; children?: ComponentChildren }) {
  return (
    <div class="empty-view">
      <div class="empty-said" role="status">
        <span class="empty-sign">{sign === "sites" ? <SitesIcon /> : sign === "atoms" ? <AtomsIcon /> : sign === "waiting" ? <WaitingIcon /> : <FolderIcon />}</span>
        <h2 class="empty-title">{title}</h2>
        {children ? <p class="empty-sentence">{children}</p> : null}
      </div>
      {action ? (
        <Button kind="plain" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * UX16: a group of rows under a heading, one style for all. Inside a listbox (⌘K, SC6) it is a
 * group of options labelled by its heading, never a second list.
 */
export function Section({ id, title, options, action, children }: { id: string; title: string; options?: boolean; action?: { label: string; onClick: () => void }; children: ComponentChildren }) {
  if (options)
    return (
      <div class="section" role="group" aria-labelledby={id}>
        <p id={id} class="section-heading" role="presentation">
          {title}
        </p>
        {children}
      </div>
    );
  return (
    <section class="section" aria-labelledby={id}>
      <div class="section-head">
        <h2 id={id} class="section-heading">
          {title}
        </h2>
        {action ? (
          <button type="button" class="section-action" onClick={action.onClick}>
            {action.label}
          </button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * Something the shell says about the view: what a link led to (SC2), or that something failed
 * (UX6). Told to a screen reader as it comes: a failure at once, the rest when it is quiet.
 */
export function Banner({ tone = "info", children, action, oneLine }: { tone?: "info" | "failure"; children: ComponentChildren; action?: { label: string; onClick: () => void }; oneLine?: boolean }) {
  useEffect(() => {
    if (tone !== "failure") return;
    failureBanners.value++;
    return () => {
      failureBanners.value = Math.max(0, failureBanners.value - 1);
    };
  }, [tone]);
  return (
    <div class={`banner ${tone}${oneLine ? " one-line" : ""}`} role={tone === "failure" ? "alert" : "status"}>
      {tone === "failure" ? <AlertIcon /> : <InfoIcon />}
      <span class="banner-text">{children}</span>
      {action ? (
        <button type="button" class="banner-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

/**
 * LV8: calm info banner shown when a visible tab stays disconnected past 30 seconds (or stopped
 * permanently on 4400/4403/1009), yielding to any active UX5 failure banner and clearing on reconnect.
 */
export function LiveBanner() {
  const shown = livePaused.value && notice.value?.tone !== "failure" && failureBanners.value === 0;
  const wrapRef = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  if (shown && wrapRef.current !== null && typeof document !== "undefined") {
    hadFocus.current = wrapRef.current.contains(document.activeElement);
  }
  useEffect(() => {
    if (!shown && hadFocus.current) {
      hadFocus.current = false;
      if (document.activeElement === document.body || document.activeElement === null || !document.activeElement.isConnected) {
        focusViewTitle();
      }
    }
  }, [shown]);
  if (!shown) return null;
  return (
    <div ref={wrapRef}>
      <Banner tone="info" action={{ label: "Try again", onClick: retryLive }}>
        {LIVE_PAUSED}
      </Banner>
    </div>
  );
}

/** The initials of who signed in, in a circle. */
export function Avatar({ name }: { name: string | undefined }) {
  const initials =
    String(name ?? "?")
      .replace(/@.*/, "")
      .split(/[ ._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part[0]!.toUpperCase())
      .join("") || "?";
  return (
    <span class="avatar" aria-hidden="true">
      {initials}
    </span>
  );
}

// Icons: drawn in the colour of their text, sized by the design system.

export function Chevron({ left }: { left?: boolean }) {
  return (
    <svg class="icon chevron" viewBox="0 0 24 24" aria-hidden="true">
      <path d={left ? "M15 5l-7 7 7 7" : "M9 5l7 7-7 7"} fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function HomeIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
    </svg>
  );
}

export function AtomsIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" fill="none" stroke="currentColor" stroke-width="1.6" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" fill="none" stroke="currentColor" stroke-width="1.6" transform="rotate(60 12 12)" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" fill="none" stroke="currentColor" stroke-width="1.6" transform="rotate(120 12 12)" />
    </svg>
  );
}

export function PersonIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8.5" r="3.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

export function FolderIcon({ plain }: { plain?: boolean } = {}) {
  return (
    <svg class={plain ? "icon" : "icon kind"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.4l2 2h8.6A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
    </svg>
  );
}

export function DocumentIcon() {
  return (
    <svg class="icon kind" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1-1.5z M13.5 3.5V8H18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
    </svg>
  );
}

export function AlertIcon({ small }: { small?: boolean } = {}) {
  return (
    <svg class={small ? "icon small" : "icon"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3.5 21.5 20h-19z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <path d="M12 10v4.5M12 17.25v.25" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

/** MK3: More, an ellipsis in a circle. */
export function MoreIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 12h.01M12 12h.01M16 12h.01" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" />
    </svg>
  );
}

export function InfoIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M12 11v6M12 7.5v.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

export function SitesIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.75" />
      <ellipse cx="12" cy="12" rx="4" ry="9" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M3.5 12h17" fill="none" stroke="currentColor" stroke-width="1.75" />
    </svg>
  );
}

export function ExternalIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M14 5h5v5M19 5l-9 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M16 16l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

export function AppIcon() {
  return (
    <svg class="icon kind" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="4" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

/** AS11, AS12, AS14: inbox tray icon for Waiting place, rows, and EmptyView. */
export function WaitingIcon({ kind }: { kind?: boolean } = {}) {
  return (
    <svg class={kind ? "icon kind" : "icon"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 13.5V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6.5M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** AS13, AS14: checkmark icon for selected options in `PickerField`. */
export function CheckIcon() {
  return (
    <svg class="icon small check-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

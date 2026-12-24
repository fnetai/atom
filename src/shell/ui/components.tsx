// UX7: the design system's components. A view is made of these; each keeps UX2's sizes, UX3's
// 44 by 44 to touch and UX4's names and focus, so that a view keeps them by being made of them.

import { signal } from "@preact/signals";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusViewTitle, livePaused, retryLive } from "../live";
import { failureBanners, notice } from "../state";
import { LIVE_PAUSED } from "../common-words";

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
      <span class="button-label">{children}</span>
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

/**
 * The bar at the top of a view: a way back where there is one, its title, what it does. A stack's
 * title is in the middle, as a phone's; `lead`: a view in panes side by side, its title or its
 * crumbs from the bar's leading edge, above the leading edge of its panes (UX22).
 */
export function TopBar({ title, back, actions, search, quiet, heading = true, lead }: { title: ComponentChildren; back?: { label: string; onClick: () => void }; actions?: ComponentChildren; search?: () => void; quiet?: boolean; heading?: boolean; lead?: boolean }) {
  const barRef = useRef<HTMLElement>(null);
  const [chevronOnly, setChevronOnly] = useState(false);

  // If back label and title cannot both fit whole without ellipsis, show chevron alone (keeping aria-label).
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar === null || back === undefined || lead) {
      setChevronOnly(false);
      return;
    }
    const check = () => {
      const lbl = bar.querySelector<HTMLElement>(".back-label");
      const ttl = bar.querySelector<HTMLElement>(".top-bar-title");
      const wasHidden = bar.classList.contains("back-short");
      if (wasHidden) bar.classList.remove("back-short");
      const lblCut = lbl !== null && lbl.scrollWidth > lbl.clientWidth + 0.5;
      const ttlCut = ttl !== null && ttl.scrollWidth > ttl.clientWidth + 0.5;
      const shouldHide = lblCut || ttlCut;
      if (wasHidden) bar.classList.add("back-short");
      setChevronOnly(shouldHide);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [back?.label, typeof title === "string" ? title : "", lead]);

  return (
    <header ref={barRef} class={`top-bar${quiet ? " quiet" : ""}${lead ? " lead" : ""}${chevronOnly ? " back-short" : ""}`}>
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

/** UX21: the hint shown: what it names, and the control it is beside. */
const hinted = signal<{ text: string; key?: string; control: HTMLElement } | null>(null);

/** How long the pointer rests on a control before its hint is shown; at once on focus, or from one hint to the next. */
const REST = 500;
let resting: ReturnType<typeof setTimeout> | undefined;
/** When a hint was last hidden by the pointer leaving: moving straight to the next control shows its hint at once. */
let left = 0;

/**
 * UX21: a control's hint on hover and on focus: what a press would do now, and its key where it
 * has one; a press hides it, and it is shown again at the next hover or focus by the keyboard.
 */
function hintOf(text: string | null, key?: string) {
  if (text === null) return {};
  const show = (control: HTMLElement) => {
    clearTimeout(resting);
    hinted.value = { text, key, control };
  };
  const hide = () => {
    clearTimeout(resting);
    hinted.value = null;
  };
  return {
    onPointerEnter: (event: PointerEvent) => {
      const control = event.currentTarget as HTMLElement;
      clearTimeout(resting);
      if (hinted.value !== null || Date.now() - left < REST) show(control);
      else resting = setTimeout(() => show(control), REST);
    },
    onPointerLeave: () => {
      if (hinted.value !== null) left = Date.now();
      hide();
    },
    // On focus by the keyboard, not by a press: a press gives the focus too, and hides the hint.
    onFocus: (event: FocusEvent) => {
      const control = event.currentTarget as HTMLElement;
      if (control.matches(":focus-visible")) show(control);
    },
    onBlur: hide,
    onPointerDown: hide,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " " || event.key === "Escape") hide();
    },
  };
}

/**
 * UX21: the hint shown, drawn over the view; a reader of the screen hears the control's own name.
 * Its words and its place are read after the side bar is drawn (a layout effect), so that a
 * press or a key that makes the bar a rail leaves no hint with the old name or in the old place:
 * `rail` is given so that it is drawn again when the bar changes (a component of signals is drawn
 * again only when its props or its signals do).
 */
export function Hint({ rail }: { rail: boolean }) {
  const at = hinted.value;
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const hint = ref.current;
    if (hint === null || at === null) return;
    const box = at.control.getBoundingClientRect();
    // Beside the rail as a rail (it stays whole under the pointer), else beside the control.
    const bar = at.control.closest(".side-bar.rail")?.getBoundingClientRect();
    hint.style.top = `${box.top + box.height / 2}px`;
    hint.style.left = `${Math.max(box.right, bar?.right ?? box.right)}px`;
    // What a press would do now: the control's own name where it changes with a press (the side bar's button).
    hint.firstChild!.textContent = at.control.dataset.hint ?? at.text;
  }, [at, rail]);
  if (at === null || !at.control.isConnected) return null;
  return (
    <span class="hint" aria-hidden="true" ref={ref}>
      <span>{at.text}</span>
      {at.key ? <span class="hint-key">{at.key}</span> : null}
    </span>
  );
}

/** UX21: the button that makes the side bar a rail, and whole again. */
export interface SideToggle {
  /** "Hide side bar", or as a rail "Show side bar". */
  label: string;
  /** The key that does it, shown in its hint where there is one (⌃⌘S on Apple's systems). */
  key?: { shown: string; aria: string };
  onClick: () => void;
}

/**
 * UX1, UX21, AS11: the places at the side of a wide screen, with search (SC6) and who signed in
 * at its foot; `rail`: their signs alone, each with its count where it has one and its name in a
 * hint, nothing of the side bar lost but its words.
 */
export function SideBar({
  brand,
  search,
  places,
  settings,
  you,
  foot,
  rail,
  toggle,
}: {
  brand: ComponentChildren;
  search?: { label: string; shortcut: string; onClick: () => void };
  places: Place[];
  /** Part 6a: Settings sits in the side bar above the person's name, with a quiet dot when an update waits. */
  settings?: { current: boolean; dot?: boolean; onClick: () => void };
  /** Who signed in: their avatar opens You (SC1), and says so where You is open. */
  you: { name: string; current: boolean; onClick: () => void };
  /** What follows the avatar where the side bar is whole: the name and the way out. */
  foot: ComponentChildren;
  rail: boolean;
  toggle: SideToggle;
}) {
  const named = (text: string, key?: string) => hintOf(rail ? text : null, key);
  return (
    <nav class={rail ? "side-bar rail" : "side-bar"} aria-label="Places">
      <div class="side-head">
        <button
          class="side-toggle"
          type="button"
          aria-label={toggle.label}
          data-hint={toggle.label}
          aria-keyshortcuts={toggle.key?.aria}
          onClick={toggle.onClick}
          {...hintOf(toggle.label, toggle.key?.shown)}
        >
          <SideBarIcon />
        </button>
        <div class="brand side-words" aria-hidden={rail ? "true" : undefined}>
          {brand}
        </div>
      </div>
      <div class="side-body">
        {search ? (
          <button class="side-search" type="button" onClick={search.onClick} aria-label={search.label} {...named(search.label, search.shortcut)}>
            <SearchIcon />
            <span class="side-search-label side-words">{search.label}</span>
            <kbd class="shortcut side-words" aria-hidden="true">
              {search.shortcut}
            </kbd>
          </button>
        ) : null}
        <div class="side-places">
          {places.map(place => (
            <button key={place.id} class="side-place" type="button" aria-label={place.ariaLabel} aria-current={place.current ? "page" : undefined} onClick={place.onClick} {...named(place.label)}>
              {place.icon}
              <span class="side-place-label side-words">{place.label}</span>
              {place.badge ? (
                <span class="side-badge" aria-hidden="true">
                  {place.badge}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        {settings ? (
          <div class="side-settings-wrap">
            <button
              class="side-place side-settings"
              type="button"
              aria-label={settings.dot ? "Settings, update ready" : "Settings"}
              aria-current={settings.current ? "page" : undefined}
              onClick={settings.onClick}
              {...named(settings.dot ? "Settings — update ready" : "Settings")}
            >
              <SettingsIcon />
              <span class="side-place-label side-words">Settings</span>
              {settings.dot ? <span class="side-dot" aria-hidden="true" /> : null}
            </button>
          </div>
        ) : null}
      </div>
      <div class="side-foot" data-current={you.current ? "page" : undefined}>
        <button class="side-you" type="button" aria-label={`You, ${you.name}`} aria-current={you.current ? "page" : undefined} onClick={you.onClick} {...named(`You, ${you.name}`)}>
          <Avatar name={you.name} />
        </button>
        <div class="side-foot-rest side-words" inert={rail} aria-hidden={rail ? "true" : undefined}>
          {foot}
        </div>
      </div>
      <Hint rail={rail} />
    </nav>
  );
}

/**
 * UX20: a part of a view that scrolls on its own on a wide screen, named as its region; one with
 * nothing in it to focus is itself in the order of Tab, so that its keys can scroll it. `id`
 * names it for where it was scrolled (UX5); `main`: the view's main pane, which the keys that
 * scroll scroll while the focus is on the view's title or on nothing.
 */
export function Pane({
  id,
  label,
  main,
  print,
  as = "div",
  class: name,
  paneRef,
  children,
}: {
  id: string;
  label: string;
  main?: boolean;
  /** Printed: what is open in the view (UX20); a pane without it is left out of a print. */
  print?: boolean;
  as?: "div" | "aside" | "section";
  class?: string;
  paneRef?: RefObject<HTMLDivElement | null>;
  children: ComponentChildren;
}) {
  const own = useRef<HTMLDivElement | null>(null);
  const ref = paneRef ?? own;
  useLayoutEffect(() => {
    const pane = ref.current;
    if (pane === null) return;
    // Changed only where it is to change: a change of the pane's own `tabindex` is heard too.
    const order = () => {
      const empty = pane.querySelector(FOCUSABLE) === null;
      if (empty && pane.getAttribute("tabindex") !== "0") pane.setAttribute("tabindex", "0");
      else if (!empty && pane.hasAttribute("tabindex")) pane.removeAttribute("tabindex");
    };
    order();
    const watching = new MutationObserver(order);
    watching.observe(pane, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "inert", "tabindex"] });
    return () => watching.disconnect();
  }, []);
  const Tag = as;
  return (
    <Tag class={name === undefined ? "pane" : `pane ${name}`} ref={ref} role={as === "div" ? "region" : undefined} aria-label={label} data-pane={id} data-main={main ? "" : undefined} data-print={print ? "" : undefined}>
      {children}
    </Tag>
  );
}

/** What may take the focus in a pane: where there is none, the pane itself does (UX20). */
const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select, textarea, iframe, summary, [contenteditable], [tabindex]:not([tabindex='-1'])";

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

/** SR9: marks a matched piece of text in search results using its own contrast-checked tokens (UX4). */
export function Mark({ children }: { children: ComponentChildren }) {
  return <mark class="mark">{children}</mark>;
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
export function Banner({
  tone = "info",
  children,
  action,
  secondAction,
  oneLine,
}: {
  tone?: "info" | "failure";
  children: ComponentChildren;
  action?: { label: string; onClick: () => void };
  secondAction?: { label: string; onClick: () => void; danger?: boolean };
  oneLine?: boolean;
}) {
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
      {action || secondAction ? (
        <span class="banner-actions">
          {action ? (
            <button type="button" class="banner-action" onClick={action.onClick}>
              {action.label}
            </button>
          ) : null}
          {secondAction ? (
            <button type="button" class={`banner-action${secondAction.danger ? " danger" : ""}`} onClick={secondAction.onClick}>
              {secondAction.label}
            </button>
          ) : null}
        </span>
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

/** The initials of who signed in, in a circle; `compact` for phone Home's top bar (AC8). */
export function Avatar({ name, compact }: { name: string | undefined; compact?: boolean }) {
  const initials =
    String(name ?? "?")
      .replace(/@.*/, "")
      .split(/[ ._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part[0]!.toUpperCase())
      .join("") || "?";
  return (
    <span class={compact ? "avatar compact" : "avatar"} aria-hidden="true">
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

export function SearchIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M16 16l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

/** UX21: the side bar's button: a window with its side bar. */
export function SideBarIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6" />
      <path d="M9.5 5v14" fill="none" stroke="currentColor" stroke-width="1.6" />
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

/** AG14 ("What people see"): rounded-square sign telling an agent's request from a flow's ask by shape, not color. */
export function AgentIcon({ kind }: { kind?: boolean } = {}) {
  return (
    <svg class={kind ? "icon kind" : "icon"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <circle cx="12" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="1.75" />
    </svg>
  );
}

/** AC8, AC9: pulse waveform icon for Activity place and EmptyView. */
export function ActivityIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 12h4l2.5-6.5L14 18.5 16.5 12H21" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** Part 6a: gear icon for Settings in the side bar and Phone You. */
export function SettingsIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path
        d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

/** AC10: trailing check mark for checked sheet rows. */
export function CheckIcon() {
  return (
    <svg class="icon small check-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** VT11, FL4: key/lock icon for protected folders (shared so AtomRow on Home never pulls icons.tsx into the entry chunk, SH4). */
export function VaultIcon({ plain }: { plain?: boolean } = {}) {
  return (
    <svg class={plain ? "icon" : "icon kind"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="10" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="12" cy="15" r="1.25" fill="currentColor" />
    </svg>
  );
}

/** Part 6b: person sign for Phone's You tab and You's account entry (shared so Phone TabBar stays in Home's chunk). */
export function PersonIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8" r="4" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M4.5 20a7.5 7.5 0 0 1 15 0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

/** VT11, FL4: key/lock icon for protected folders (shared so AtomRow never pulls icons.tsx into Home's entry chunk, SH4). */
export function VaultIcon({ plain }: { plain?: boolean } = {}) {
  return (
    <svg class={plain ? "icon" : "icon kind"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="10" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="12" cy="15" r="1.25" fill="currentColor" />
    </svg>
  );
}

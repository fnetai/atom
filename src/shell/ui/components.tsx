// UX7: the design system's components. A view is made of these; each keeps UX2's sizes, UX3's
// 44 by 44 to touch and UX4's names and focus, so that a view keeps them by being made of them.

import { signal } from "@preact/signals";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusViewTitle, livePaused, retryLive } from "../live";
import { failureBanners, notice } from "../state";
import { visibleChars } from "../../shared/shown";
import { LIVE_PAUSED } from "../common-words";

type Kind = "primary" | "plain" | "quiet" | "danger";

function useSlow(busy?: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return setSlow(false);
    const timer = setTimeout(() => setSlow(true), 100);
    return () => clearTimeout(timer);
  }, [busy]);
  return Boolean(busy && slow);
}

/**
 * A control to press: a word, never an icon alone without a name. `danger`: what cannot be
 * undone, its word in `--danger` (MK7, MK12). `busy`: pressed, its answer on its way: not
 * pressed again, and after 100 ms it shows that it waits (MK11).
 */
export function Button({
  kind = "primary",
  size,
  onClick,
  onPointerDown,
  onPointerCancel,
  buttonRef,
  type = "button",
  label,
  expanded,
  liveId,
  disabled,
  ariaDisabled,
  busy,
  cancel,
  ariaKeyShortcuts,
  hint,
  children,
}: {
  kind?: Kind;
  size?: "small";
  onClick?: (event?: MouseEvent) => void;
  onPointerDown?: () => void;
  onPointerCancel?: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  type?: "button" | "submit";
  label?: string;
  expanded?: boolean;
  liveId?: string;
  disabled?: boolean;
  /** Keeps the button's normal look while exposing `aria-disabled="true"` and ignoring presses. */
  ariaDisabled?: boolean;
  busy?: boolean;
  /** A sheet's way out: what its focus may be given to (MK7). */
  cancel?: boolean;
  ariaKeyShortcuts?: string;
  hint?: readonly [string, string?];
  children: ComponentChildren;
}) {
  const showSpinner = useSlow(busy);
  const blockPress = busy || ariaDisabled;
  const onPress = blockPress ? (type === "submit" ? (e: MouseEvent) => e.preventDefault() : undefined) : onClick;
  return (
    <button
      ref={buttonRef}
      class={`button ${kind}${size === "small" ? " small" : ""}${cancel ? " sheet-cancel" : ""}${showSpinner ? " busy-shown" : ""}`}
      type={type}
      data-live-id={liveId}
      onClick={onPress}
      onPointerDown={onPointerDown}
      onPointerCancel={onPointerCancel}
      disabled={disabled}
      aria-disabled={blockPress || undefined}
      aria-busy={busy || undefined}
      aria-label={label}
      aria-expanded={expanded}
      aria-keyshortcuts={ariaKeyShortcuts}
      {...(hint ? hintOf(hint[0], hint[1]) : {})}
    >
      {showSpinner ? <span class="spinner" aria-hidden="true" /> : null}
      <span class="button-label">{children}</span>
    </button>
  );
}

/** A control that shows an icon, with the name a reader of the screen says. */
export function IconButton({
  label,
  buttonRef,
  expanded,
  haspopup,
  onClick,
  children,
}: {
  label: string;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  expanded?: boolean;
  haspopup?: "menu" | "dialog" | "listbox" | "true";
  onClick: () => void;
  children: ComponentChildren;
}) {
  return (
    <button
      ref={buttonRef}
      class="icon-button"
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      aria-haspopup={haspopup}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** What is cut where a top bar's title is too long: the name isolated in it (`<bdi>`), else the title itself. */
export const TITLE_WORDS = ":is(.top-bar-title > bdi, .top-bar-title:not(:has(> bdi)))";

/** Shared back link matching the phone TopBar back control (weight 400, leading chevron). */
export function BackLink({ label, ariaLabel, onClick }: { label: string; ariaLabel?: string; onClick: () => void }) {
  return (
    <button class="back" type="button" onClick={onClick} aria-label={ariaLabel ?? (label === "Back" ? "Back" : `Back to ${label}`)}>
      <Chevron left />
      <span class="back-label">{label}</span>
    </button>
  );
}

/**
 * The bar at the top of a view: a way back where there is one, its title, what it does. A stack's
 * title is in the middle, as a phone's; `lead`: a view in panes side by side, its title or its
 * crumbs from the bar's leading edge, above the leading edge of its panes (UX22).
 */
export function TopBar({ title, back, actions, search, heading = true, lead, place, titleClass, ownHeading = false }: { title: ComponentChildren; back?: { label: string; onClick: () => void }; actions?: ComponentChildren; search?: () => void; heading?: boolean; lead?: boolean; place?: boolean; titleClass?: string; ownHeading?: boolean }) {
  const barRef = useRef<HTMLElement>(null);
  const [chevronOnly, setChevronOnly] = useState(false);
  const titleText =
    typeof title === "string"
      ? title
      : title && typeof title === "object" && "props" in title && typeof (title as { props?: { children?: unknown } }).props?.children === "string"
        ? (title as { props: { children: string } }).props.children
        : "";

  // If back label and title cannot both fit whole without ellipsis, show chevron alone (keeping aria-label).
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar === null || back === undefined || lead) {
      setChevronOnly(false);
      return;
    }
    const check = () => {
      const lbl = bar.querySelector<HTMLElement>(".back-label");
      const ttl = bar.querySelector<HTMLElement>(TITLE_WORDS);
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
  }, [back?.label, titleText, lead]);

  return (
    <header ref={barRef} class={`top-bar${lead ? " lead" : ""}${place ? " place" : ""}${chevronOnly ? " back-short" : ""}`}>
      <div class="top-bar-start">
        {back ? (
          <BackLink
            label={back.label === titleText ? "Back" : back.label}
            ariaLabel={back.label === "Back" ? "Back" : `Back to ${back.label}`}
            onClick={back.onClick}
          />
        ) : null}
      </div>
      {title === "" || title === null || title === undefined ? (
        <span class="top-bar-title-none" />
      ) : lead && ownHeading ? (
        <div class="top-bar-lead">{title}</div>
      ) : heading ? (
        <h1 class={`top-bar-title${titleClass ? ` ${titleClass}` : ""}`} tabindex={-1}>
          {title}
        </h1>
      ) : (
        <span class={`top-bar-title${titleClass ? ` ${titleClass}` : ""}`} tabindex={-1}>{title}</span>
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
export function hintOf(text: string | null, key?: string) {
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
      if (control.matches?.(":focus-visible")) show(control);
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
    // What a press would do now: the control's own name where it changes with a press (the side bar's button).
    hint.firstChild!.textContent = at.control.dataset.hint ?? at.text;
    const rx = Math.max(box.right, bar?.right ?? box.right);
    // Before the control where the window ends too soon after it (Leave Focus, at the right edge).
    const flip = hint.offsetWidth > 0 && rx + hint.offsetWidth + 16 > innerWidth;
    hint.dataset.hintSide = flip ? "start" : "";
    hint.style.left = `${flip ? Math.max(8, box.left) : rx}px`;
    hint.style.top = `${box.top + box.height / 2}px`;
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
  rail,
  toggle,
}: {
  brand: ComponentChildren;
  search?: { label: string; shortcut: string; onClick: () => void };
  places: Place[];
  /** Part 6a: Settings sits in the side bar above the person's name, with a quiet dot when an update waits. */
  settings?: { current: boolean; dot?: boolean; onClick: () => void };
  /** Who signed in: their row opens You (SC1), and says so where You is open. */
  you: { name: string; avatarName?: string; current: boolean; onClick: () => void };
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
      <div class="side-foot">
        <button class="side-you" type="button" aria-label={you.name === "You" ? "You" : `You, ${you.name}`} aria-current={you.current ? "page" : undefined} onClick={you.onClick} {...named(you.name === "You" ? "You" : `You, ${you.name}`)}>
          <Avatar name={you.avatarName ?? you.name} compact={Boolean(rail)} size={rail ? undefined : "small"} />
          <span class="who side-words" aria-hidden={rail ? "true" : undefined}>
            {you.name}
          </span>
        </button>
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
  domId,
  label,
  main,
  print,
  as = "div",
  class: name,
  paneRef,
  style,
  children,
}: {
  id: string;
  domId?: string;
  label: string;
  main?: boolean;
  /** Printed: what is open in the view (UX20); a pane without it is left out of a print. */
  print?: boolean;
  as?: "div" | "aside" | "section";
  class?: string;
  paneRef?: RefObject<HTMLDivElement | null>;
  style?: Record<string, string>;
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
    <Tag id={domId} class={name === undefined ? "pane" : `pane ${name}`} ref={ref} style={style} role={as === "div" ? "region" : undefined} aria-label={label} data-pane={id} data-main={main ? "" : undefined} data-print={print ? "" : undefined}>
      {children}
    </Tag>
  );
}

/** What may take the focus in a pane: where there is none, the pane itself does (UX20). */
const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select, textarea, iframe, summary, [contenteditable], [tabindex]:not([tabindex='-1'])";

/**
 * A list of rows, with the name a reader of the screen says. `inset`, a group with its corners
 * rounded, set in from the view's edges (UX12, UX17).
 */
export function List({ label, labelledby, inset, children }: { label?: string; labelledby?: string; inset?: boolean; children: ComponentChildren }) {
  return (
    <ul class={inset ? "list inset" : "list"} aria-label={labelledby ? undefined : label} aria-labelledby={labelledby}>
      {children}
    </ul>
  );
}

/** UX5: where an answer has not come within 100 milliseconds, that it is on its way. */
export function Waiting({ label = "Loading", immediate = false }: { label?: string; immediate?: boolean }) {
  const [shown, show] = useState(immediate);
  useEffect(() => {
    if (immediate) {
      show(true);
      return;
    }
    const timer = setTimeout(() => show(true), 100);
    return () => clearTimeout(timer);
  }, [immediate]);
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

/**
 * UX16: a group of rows under a heading, one style for all. Inside a listbox (⌘K, SC6) it is a
 * group of options labelled by its heading, never a second list.
 */
export function Section({ id, title, note, options, action, children }: { id: string; title: ComponentChildren; note?: ComponentChildren; options?: boolean; action?: { label: string; onClick: () => void; danger?: boolean }; children: ComponentChildren }) {
  if (options)
    return (
      <div class="section" role="group" aria-labelledby={id}>
        <p id={id} class="section-heading" role="presentation">
          {title}
        </p>
        {note ? <p class="section-note" aria-hidden="true">{note}</p> : null}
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
          <button type="button" class={action.danger ? "section-action danger" : "section-action"} onClick={action.onClick}>
            {action.label}
          </button>
        ) : null}
      </div>
      {note ? <p class="section-note">{note}</p> : null}
      {children}
    </section>
  );
}

function BannerAction({ action }: { action: { label: string; onClick: () => void; danger?: boolean; busy?: boolean } }) {
  const showSpinner = useSlow(action.busy);
  return (
    <button
      type="button"
      class={`banner-action${action.danger ? " danger" : ""}${showSpinner ? " busy-shown" : ""}`}
      aria-busy={action.busy || undefined}
      aria-disabled={action.busy || undefined}
      onClick={action.busy ? undefined : action.onClick}
    >
      {showSpinner ? <span class="spinner" aria-hidden="true" /> : null}
      <span class="button-label">{action.label}</span>
    </button>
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
  action?: { label: string; onClick: () => void; danger?: boolean; busy?: boolean; busyMs?: number };
  secondAction?: { label: string; onClick: () => void; danger?: boolean; busy?: boolean };
  oneLine?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (busyTimer.current !== null) clearTimeout(busyTimer.current);
    };
  }, []);
  useEffect(() => {
    if (tone !== "failure") return;
    failureBanners.value++;
    return () => {
      failureBanners.value = Math.max(0, failureBanners.value - 1);
    };
  }, [tone]);
  const pressAction = () => {
    if (!action || busy) return;
    if (action.busyMs && action.busyMs > 0) {
      setBusy(true);
      busyTimer.current = setTimeout(() => {
        busyTimer.current = null;
        setBusy(false);
      }, action.busyMs);
    }
    action.onClick();
  };
  return (
    <div class={`banner ${tone}${oneLine ? " one-line" : ""}`} role={tone === "failure" ? "alert" : "status"}>
      <span class="banner-lead">
        {tone === "failure" ? <AlertIcon /> : <InfoIcon />}
        <span class="banner-text">{children}</span>
      </span>
      {(action || secondAction) && (
        <span class="banner-actions">
          {action ? (
            <BannerAction action={{ ...action, busy: busy || action.busy, onClick: pressAction }} />
          ) : null}
          {secondAction ? <BannerAction action={secondAction} /> : null}
        </span>
      )}
    </div>
  );
}

/**
 * LV8: calm info banner shown when a visible tab stays disconnected (or its live-connection chunk
 * fails or hangs) past 30 seconds, or stopped permanently on 4400/4403/1009, yielding to any active
 * UX5 failure banner and clearing on reconnect.
 */
export function LiveBanner() {
  const shown = livePaused.value && notice.value?.tone !== "failure" && failureBanners.value === 0;
  const wrapRef = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  if (wrapRef.current !== null && typeof document !== "undefined") {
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
      <Banner tone="info" action={{ label: "Try again", onClick: retryLive, busyMs: 400 }}>
        {LIVE_PAUSED}
      </Banner>
    </div>
  );
}

/** First whole character if short (else its first code point), re-picked after uppercasing so ligatures stay one letter. */
const seg = typeof Intl === "object" && Intl.Segmenter ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
const pickSeg = (s: string): string => {
  if (seg) for (const item of seg.segment(s)) return item.segment.length <= 2 ? item.segment : Array.from(s)[0] ?? "";
  return Array.from(s)[0] ?? "";
};
const firstLetter = (part: string): string => pickSeg(pickSeg(part).toUpperCase());

/** The initials of who signed in, in a circle; `compact` for 32 px (rail / phone Home), `size="small"` for 24 px single initial (open side bar). */
export function Avatar({ name, compact, size }: { name: string | undefined; compact?: boolean; size?: "small" }) {
  const parts = visibleChars(name ?? "")
    .replace(/@.*/, "")
    .split(/[ ._-]+/)
    .filter(Boolean)
    .slice(0, size === "small" ? 1 : 2);
  const initials = parts.map(firstLetter).join("") || "?";
  return (
    <span class={`avatar${size === "small" ? " small" : compact ? " compact" : ""}`} aria-hidden="true">
      {initials}
    </span>
  );
}

// Icons: drawn in the colour of their text, sized by the design system.

function iconSvg(body: ComponentChildren, cls = "icon", sw: string | number = 1.75, cap?: "round", join?: "round") {
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width={sw} stroke-linecap={cap} stroke-linejoin={join}>
      {body}
    </svg>
  );
}

const R = "round" as const;

export function Chevron({ left }: { left?: boolean }) {
  return iconSvg(<path d={left ? "M15 5l-7 7 7 7" : "M9 5l7 7-7 7"} />, "icon chevron", 2.25, R, R);
}

export function HomeIcon() {
  return iconSvg(<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />, "icon", 1.75, undefined, R);
}

export function AtomsIcon() {
  return iconSvg(
    <>
      <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" transform="rotate(60 12 12)" />
      <ellipse cx="12" cy="12" rx="9" ry="3.6" transform="rotate(120 12 12)" />
    </>,
    "icon",
    1.6,
  );
}

const DOC_HEAD = "M6 3h8l4 4v14H6zM14 3v4h4M9 ";
const DOC_D = `${DOC_HEAD}12h6M9 16h4`;
const KIND_D = {
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  data: "M9 4H8a2 2 0 0 0-2 2v3a2 2 0 0 1-2 2 2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1M15 4h1a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2 2 2 0 0 0-2 2v3a2 2 0 0 1-2 2h-1",
  text: `${DOC_HEAD}11h6M9 14h6M9 17h6`,
  markdown: DOC_D,
  document: DOC_D,
};

/** UX10: kind-coded atom sign shared across Home, Waiting, Search, Atoms, and the Bin. */
export function AtomKindIcon({ kind, large }: { kind: "protected" | "folder" | "markdown" | "data" | "text" | "document"; large?: boolean }) {
  return iconSvg(
    kind === "protected" ? (
      <>
        <rect x="4" y="10" width="16" height="10" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        <circle cx="12" cy="15" r="1.25" fill="currentColor" stroke="none" />
      </>
    ) : (
      <path d={KIND_D[kind]} />
    ),
    `atom-kind-icon atom-kind-${kind}${large ? " large" : ""}`,
    1.7,
    R,
    R,
  );
}

export function AlertIcon({ small }: { small?: boolean } = {}) {
  return iconSvg(
    <>
      <path d="M12 3.5 21.5 20h-19z" stroke-linejoin="round" />
      <path d="M12 10v4.5M12 17.25v.25" stroke-width="2" stroke-linecap="round" />
    </>,
    small ? "icon small" : "icon",
  );
}

export function InfoIcon() {
  return iconSvg(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7.5v.5" stroke-width="2" stroke-linecap="round" />
    </>,
  );
}

export function SitesIcon() {
  return iconSvg(
    <>
      <circle cx="12" cy="12" r="9" />
      <ellipse cx="12" cy="12" rx="4" ry="9" />
      <path d="M3.5 12h17" />
    </>,
  );
}

export function SearchIcon() {
  return iconSvg(
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" stroke-linecap="round" />
    </>,
  );
}

export function PlusIcon() {
  return iconSvg(<path d="M12 5v14M5 12h14" />, "icon small", 1.8, R, R);
}

/** UX21: the side bar's button: a window with its side bar. */
export function SideBarIcon() {
  return iconSvg(
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="M9.5 5v14" />
    </>,
    "icon",
    1.6,
  );
}

/** AS11, AS12, AS14: inbox tray icon for Waiting place, rows, and EmptyView. */
export function WaitingIcon({ kind }: { kind?: boolean } = {}) {
  return iconSvg(
    <path d="M4 13.5V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6.5M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5" />,
    kind ? "icon kind" : "icon",
    1.75,
    R,
    R,
  );
}

/** AC8, AC9: pulse waveform icon for Activity place and EmptyView. */
export function ActivityIcon() {
  return iconSvg(<path d="M3 12h4l2.5-6.5L14 18.5 16.5 12H21" />, "icon", 1.75, R, R);
}

/** Part 6a: gear icon for Settings in the side bar and Phone You. */
export function SettingsIcon() {
  return iconSvg(
    <>
      <circle cx="12" cy="12" r="3" />
      <path
        d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </>,
  );
}

/** Part 6b: person sign for Phone's You tab and You's account entry (shared so Phone TabBar stays in Home's chunk). */
export function PersonIcon() {
  return iconSvg(
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 20a7.5 7.5 0 0 1 15 0" stroke-linecap="round" />
    </>,
  );
}

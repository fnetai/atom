// UX7: the design system's components. A view is made of these; each keeps UX2's sizes, UX3's
// 44 by 44 to touch and UX4's names and focus, so that a view keeps them by being made of them.

import type { ComponentChildren, InputHTMLAttributes } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { focusViewTitle, livePaused, retryLive } from "../live";
import { failureBanners, notice } from "../state";
import { LIVE_PAUSED } from "../words";
import "./components.css";

type Kind = "primary" | "plain" | "quiet";

/** A control to press: a word, never an icon alone without a name. */
export function Button({ kind = "primary", onClick, type = "button", label, expanded, liveId, children }: { kind?: Kind; onClick?: () => void; type?: "button" | "submit"; label?: string; expanded?: boolean; liveId?: string; children: ComponentChildren }) {
  return (
    <button class={`button ${kind}`} type={type} data-live-id={liveId} onClick={onClick} aria-label={label} aria-expanded={expanded === undefined ? undefined : expanded ? "true" : "false"}>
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
export function TopBar({ title, back, actions, search, quiet }: { title: ComponentChildren; back?: { label: string; onClick: () => void }; actions?: ComponentChildren; search?: () => void; quiet?: boolean }) {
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
      ) : (
        <h1 class="top-bar-title" tabindex={-1}>
          {title}
        </h1>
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
  onClick: () => void;
}

/** UX1: the places at the bottom of a phone's screen. */
export function TabBar({ places }: { places: Place[] }) {
  return (
    <nav class="tab-bar" aria-label="Places">
      {places.map(place => (
        <button key={place.id} class="tab" type="button" aria-current={place.current ? "page" : undefined} onClick={place.onClick}>
          {place.icon}
          <span>{place.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** UX1: the places at the side of a wide screen, with search (SC6) and who signed in at its foot. */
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
          <button key={place.id} class="side-place" type="button" aria-current={place.current ? "page" : undefined} onClick={place.onClick}>
            {place.icon}
            <span>{place.label}</span>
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
  onClick,
}: {
  id?: string;
  /** Stable atom/row id for LV6 focus recovery when a focused row is removed live. */
  liveId?: string;
  title: string;
  detail?: string;
  chevron?: boolean;
  state?: "on" | "focus";
  kind?: "folder" | "document";
  icon?: ComponentChildren;
  option?: boolean;
  /** Pressed, and what it opens is still asked for: a spinner at its end (UX5, UX13). */
  waiting?: boolean;
  onClick: () => void;
}) {
  const leading = icon ?? (kind === "folder" ? <FolderIcon /> : kind === "document" ? <DocumentIcon /> : null);
  const body = (
    <>
      {leading}
      <span class="row-text">
        <span class="row-title">{title}</span>
        {detail ? <span class="row-detail">{detail}</span> : null}
      </span>
      {waiting ? <span class="spinner" aria-hidden="true" /> : chevron ? <Chevron /> : null}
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
      <button class={`row${state ? ` ${state}` : ""}`} type="button" data-live-id={liveId} onClick={onClick} aria-current={state === "focus" ? "true" : undefined} aria-busy={waiting ? "true" : undefined}>
        {body}
      </button>
    </li>
  );
}

/** A dialog over the view: from the bottom on a phone, in the middle wider; Esc closes it. */
export function Sheet({ title, onClose, children, shown, cancel, primary }: { title: string; onClose: () => void; children: ComponentChildren; shown?: boolean; cancel?: string; primary?: { label: string; onClick: () => void } }) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>("button")?.focus();
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("keydown", keys);
      if (before !== null && before.isConnected) before.focus();
      else focusViewTitle();
    };
  }, []);
  return (
    <div class="scrim" onClick={event => event.target === event.currentTarget && onClose()}>
      <div class="sheet" role="dialog" aria-modal="true" aria-label={title} ref={dialog}>
        {shown ? <h2 class="sheet-title">{title}</h2> : null}
        {children}
        {cancel || primary ? (
          <div class="sheet-actions">
            {primary ? <Button onClick={primary.onClick}>{primary.label}</Button> : null}
            {cancel ? (
              <Button kind="quiet" onClick={onClose}>
                {cancel}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A field with its label, the label read out with it. */
export function Field({ label, hidden, ...input }: { label: string; hidden?: boolean } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label class="field" hidden={hidden}>
      <span class="field-label">{label}</span>
      <input class="field-input" {...input} />
    </label>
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
export function EmptyView({ title, sign = "folder", children }: { title: string; sign?: "folder" | "atoms" | "sites"; children?: ComponentChildren }) {
  return (
    <div class="empty-view" role="status">
      <span class="empty-sign">{sign === "sites" ? <SitesIcon /> : sign === "atoms" ? <AtomsIcon /> : <FolderIcon />}</span>
      <h2 class="empty-title">{title}</h2>
      {children ? <p class="empty-sentence">{children}</p> : null}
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
export function Banner({ tone = "info", children, action }: { tone?: "info" | "failure"; children: ComponentChildren; action?: { label: string; onClick: () => void } }) {
  useEffect(() => {
    if (tone !== "failure") return;
    failureBanners.value++;
    return () => {
      failureBanners.value = Math.max(0, failureBanners.value - 1);
    };
  }, [tone]);
  return (
    <div class={`banner ${tone}`} role={tone === "failure" ? "alert" : "status"}>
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

// UX7, SH4: icons used only by lazy-loaded views (Atoms, Sites, Find), kept out of the Home entry bundle.

/** MK3: More, an ellipsis in a circle. */
export function MoreIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 12h.01M12 12h.01M16 12h.01" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" />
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

/** VT11, FL4: key/lock icon for protected folders, Vault empty states, and ⌘K Places (`plain` matches monochrome Place icons). */
export function VaultIcon({ plain }: { plain?: boolean } = {}) {
  return (
    <svg class={plain ? "icon" : "icon kind"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="10" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="12" cy="15" r="1.25" fill="currentColor" />
    </svg>
  );
}

/** UX1: view switcher icons (Columns, List, Tiles, Explorer) & Explorer bar icons. */
export function ColumnsViewIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 5h16v14H4zM9.3 5v14M14.6 5v14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ListViewIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function TilesViewIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ExplorerViewIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 5h16v14H4zM10 5v14M6 9h2M6 12h2M13 9h4M13 12h4M13 15h2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function TreeToggleIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 5h16v14H4zM9.5 5v14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ChevronUpIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ChevronDownIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function PlusIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function DotsIcon() {
  return (
    <svg class="icon small" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 12h.01M12 12h.01M18 12h.01" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** UX10: kind-coded atom sign shared across Columns, List, Tiles, Explorer, and Phone. */
export function AtomKindIcon({ kind, large }: { kind: "protected" | "folder" | "markdown" | "data" | "text" | "document"; large?: boolean }) {
  const cls = large ? `atom-kind-icon atom-kind-${kind} large` : `atom-kind-icon atom-kind-${kind}`;
  if (kind === "protected") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <rect x="4" y="10" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.7" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        <circle cx="12" cy="15" r="1.25" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "folder") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "data") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 4H8a2 2 0 0 0-2 2v3a2 2 0 0 1-2 2 2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1M15 4h1a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2 2 2 0 0 0-2 2v3a2 2 0 0 1-2 2h-1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "text") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 3h8l4 4v14H6zM14 3v4h4M9 11h6M9 14h6M9 17h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** Clean outline Bin icon used in the first level, Explorer tree, ⌘K Places, and Bin empty state. */
export function BinIcon({ large }: { large?: boolean } = {}) {
  return (
    <svg class={large ? "icon" : "atom-kind-icon"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/** Part 6a: entry signs for You and Settings (lazy-loaded, zero bytes in Home). */
export function PersonIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8" r="4" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M4.5 20a7.5 7.5 0 0 1 15 0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

export function SessionsIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="5" width="14" height="10" rx="1.75" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M7 19h6M10 15v4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <rect x="16" y="10" width="5" height="9" rx="1.25" fill="var(--pane)" stroke="currentColor" stroke-width="1.75" />
    </svg>
  );
}

export function ShareIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="9" cy="8.5" r="3.25" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="16.5" cy="9.5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.65" />
      <path d="M16.5 14.5a4.5 4.5 0 0 1 4 4.5" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" />
    </svg>
  );
}

export function UpdateIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4a8 8 0 1 1-6.9 4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <path d="M5 4v4h4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M12 8.5v7M9.25 11.25L12 8.5l2.75 2.75" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function BellIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 10a6 6 0 1 1 12 0c0 4.5 1.5 6 2 6.5H4c.5-.5 2-2 2-6.5z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <path d="M9.5 19a2.5 2.5 0 0 0 5 0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

export function StorageIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <ellipse cx="12" cy="6.5" rx="7.5" ry="3" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M4.5 6.5v5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M4.5 11.5v5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-5" fill="none" stroke="currentColor" stroke-width="1.75" />
    </svg>
  );
}

export function KeyIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="8.5" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M12.5 12H21M17.5 12v3M20 12v2.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

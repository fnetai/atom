// FL15, UX2, UX3, UX4, UX5, UX19, SH8: shared theme and responsive layout styles for built-in
// `@avioos/editor`, using the shell's colours, corners, heights, shadows and focus ring.
// System fonts only (zero remote fetches), `rem` typography (`17px` coarse/touch pointer,
// `15px` fine pointer with hover, `>= 13px` min), `44x44` touch targets (`32px` bar buttons and
// segments, `30px` menu rows, `36px` buttons elsewhere on fine pointers), `safe-area-inset-bottom`,
// WCAG AA contrast in light and dark modes, forced-colors support, and `prefers-reduced-motion`.

export const BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f2f2f7;
  --surface-2: #e2e2e8;
  --raised: #ffffff;
  --side: #ececf0;
  --segment-on: #ffffff;
  --border: #d8d8de;
  --control-border: #76767a;
  --ink: #1c1c1e;
  --muted: #5c5c62;
  --accent: #0063cc;
  --on-accent: #ffffff;
  --accent-ink: #0058b8;
  --focus: #0071e3;
  --focus-ring: 0.1875rem;
  --danger: #c0251a;
  --danger-bg: #fdecea;
  --danger-ink: #c0251a;
  --warn-bg: #fffbeb;
  --warn-border: #8a5200;
  --warn-ink: #8a5200;
  --btn-fill: color-mix(in srgb, var(--ink) 8%, transparent);
  --btn-hover: color-mix(in srgb, var(--ink) 12%, transparent);
  --btn-active: color-mix(in srgb, var(--ink) 16%, transparent);
  --btn-primary-hover: #0058b8;
  --btn-primary-active: #004da3;
  --btn-danger: #f7e4e2;
  --btn-danger-hover: #f5dedb;
  --btn-danger-active: #f4dcd9;
  --disabled: 0.45;
  --scrim: rgb(0 0 0 / 0.32);
  --hairline: 1px;
  --shadow-menu: 0 0.125rem 0.5rem rgb(0 0 0 / 0.08), 0 0 0 var(--hairline) var(--border);
  --radius-control: 0.25rem;
  --radius-small: 0.375rem;
  --radius: 0.5rem;
  --quick: 160ms;
  --ease: cubic-bezier(0.2, 0, 0, 1);
  --sel: rgba(0, 99, 204, 0.22);
  --tok-key: #0b5394;
  --tok-str: #0f6938;
  --tok-num: #9a3412;
  --tok-bool: #6b21a8;
  --tok-null: #52525b;
  --tok-comment: #52525b;
  --tok-punct: #4b5563;
  --font-ui: -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1c1c1e;
    --surface: #242428;
    --surface-2: #333338;
    --raised: #2c2c2e;
    --side: #161618;
    --segment-on: #333338;
    --border: #38383c;
    --control-border: #6e6e73;
    --ink: #f2f2f7;
    --muted: #a1a1a8;
    --accent: #006adb;
    --on-accent: #ffffff;
    --accent-ink: #5aa9ff;
    --focus: #3d9bff;
    --danger: #ff6e61;
    --danger-bg: #3a1715;
    --danger-ink: #ff6e61;
    --warn-bg: #36270a;
    --warn-border: #f0b44c;
    --warn-ink: #f0b44c;
    --btn-fill: color-mix(in srgb, var(--ink) 14%, transparent);
    --btn-hover: color-mix(in srgb, var(--ink) 18%, transparent);
    --btn-active: color-mix(in srgb, var(--ink) 22%, transparent);
    --btn-primary-hover: #005fc4;
    --btn-primary-active: #0052ab;
    --btn-danger: #38201f;
    --btn-danger-hover: #422524;
    --btn-danger-active: #4c2a29;
    --scrim: rgb(0 0 0 / 0.55);
    --shadow-menu: 0 0.125rem 0.5rem rgb(0 0 0 / 0.30), 0 0 0 var(--hairline) var(--border);
    --sel: rgba(90, 169, 255, 0.28);
    --tok-key: #7cc4fa;
    --tok-str: #6ee7b7;
    --tok-num: #fdba74;
    --tok-bool: #d8b4fe;
    --tok-null: #a1a7b3;
    --tok-comment: #a1a7b3;
    --tok-punct: #9ca3af;
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  font-family: var(--font-ui);
  background: var(--bg);
  color: var(--ink);
  -webkit-text-size-adjust: 100%;
  -webkit-font-smoothing: antialiased;
}

#atom-app {
  height: 100%;
}

.app-root {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  min-height: 100%;
  background: var(--bg);
  color: var(--ink);
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

.toolbar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
  min-height: 3.75rem;
  padding: 0.5rem 0.75rem;
  background: var(--bg);
  border-bottom: var(--hairline) solid var(--border);
  flex-shrink: 0;
  position: relative;
}

.toolbar-group {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 0.25rem;
  min-width: 0;
}

.toolbar-meta {
  min-width: 0;
  overflow: hidden;
  flex: 1 1 auto;
}

.toolbar-right {
  flex: 0 0 auto;
  justify-content: flex-end;
}

.toolbar-tabs:empty {
  display: none;
}

[data-file-kind="markdown"] .toolbar-meta,
[data-file-kind="json"] .toolbar-meta,
[data-file-kind="yaml"] .toolbar-meta {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

[data-file-kind="markdown"] .toolbar-right,
[data-file-kind="json"] .toolbar-right,
[data-file-kind="yaml"] .toolbar-right {
  flex: 1 1 auto;
  justify-content: space-between;
}

.btn.toolbar-discard {
  display: none;
}

.status-text {
  font-size: 0.875rem;
  line-height: 1.3;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 1.5rem;
  padding: 0.125rem 0.4375rem;
  border-radius: var(--radius-control);
  border: var(--hairline) solid var(--border);
  background: var(--surface);
  color: var(--muted);
  font-family: var(--font-ui);
  font-size: 0.8125rem;
  line-height: 1.2;
  white-space: nowrap;
}

button.pill {
  min-height: 2.75rem;
  min-width: 2.75rem;
  padding: 0.25rem 0.75rem;
  border: 0;
  border-radius: var(--radius-control);
  background: var(--btn-fill);
  color: var(--ink);
  font-size: 0.9375rem;
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--quick) var(--ease), opacity var(--quick) var(--ease);
}

button.pill:disabled {
  opacity: var(--disabled);
  cursor: default;
}

@media (hover: hover) {
  button.pill:hover:not(:disabled) {
    background: var(--btn-hover);
    color: var(--ink);
  }
}

button.pill:active:not(:disabled) {
  background: var(--btn-active);
}

.pill[hidden],
.btn[hidden],
.menu-popover[hidden],
[hidden] {
  display: none !important;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.75rem;
  min-width: 2.75rem;
  padding: 0.25rem 0.75rem;
  border-radius: var(--radius-control);
  border: 0;
  background: var(--btn-fill);
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 0.9375rem;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--quick) var(--ease), opacity var(--quick) var(--ease);
}

@media (hover: hover) {
  .btn:hover:not(:disabled) {
    background: var(--btn-hover);
  }
}

.btn:active:not(:disabled) {
  background: var(--btn-active);
}

.btn:disabled {
  opacity: var(--disabled);
  cursor: default;
}

.btn-primary {
  background: var(--accent);
  color: var(--on-accent);
}

@media (hover: hover) {
  .btn-primary:hover:not(:disabled) {
    background: var(--btn-primary-hover);
  }
}

.btn-primary:active:not(:disabled) {
  background: var(--btn-primary-active);
}

.btn-danger {
  background: var(--btn-danger);
  color: var(--danger);
}

@media (hover: hover) {
  .btn-danger:hover:not(:disabled) {
    background: var(--btn-danger-hover);
  }
}

.btn-danger:active:not(:disabled) {
  background: var(--btn-danger-active);
}

.menu-wrap {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}

.menu-btn {
  padding: 0 0.5rem;
  background: transparent;
  color: var(--ink);
  border-radius: var(--radius-small);
}

.menu-btn svg {
  width: 1.125rem;
  height: 1.125rem;
  display: block;
  flex-shrink: 0;
}

@media (hover: hover) {
  .menu-btn:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--ink);
  }
}

.menu-btn:active:not(:disabled) {
  background: var(--btn-active);
  color: var(--ink);
}

.menu-popover {
  position: absolute;
  top: calc(100% + 0.375rem);
  right: 0;
  z-index: 30;
  min-width: 14rem;
  max-width: min(20rem, calc(100vw - 1.5rem));
  padding: 0.25rem 0;
  border-radius: var(--radius);
  border: 0;
  background: var(--raised);
  box-shadow: var(--shadow-menu);
  display: flex;
  flex-direction: column;
  gap: 0;
}

.menu-status {
  padding: 0.375rem 1rem;
  font-size: 0.8125rem;
  color: var(--muted);
  border-bottom: var(--hairline) solid var(--border);
  margin-bottom: 0.25rem;
}

.menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  width: 100%;
  min-height: 2.75rem;
  padding: 0.5rem 1rem;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 0.9375rem;
  line-height: 1.25;
  text-align: start;
  cursor: pointer;
}

.menu-item:hover:not(:disabled) {
  background: var(--surface-2);
}

.menu-item:focus-visible {
  background: var(--surface-2);
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: calc(-1 * var(--focus-ring));
}

.menu-item:disabled {
  opacity: var(--disabled);
  cursor: default;
}

.menu-item-danger {
  color: var(--danger);
}

:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: var(--hairline);
}

.mode-tabs {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0;
  border: 0;
  border-radius: var(--radius-small);
  background: var(--side);
  flex-shrink: 0;
}

.mode-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.75rem;
  min-width: 2.75rem;
  padding: 0 0.5rem;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  color: var(--muted);
  font-family: var(--font-ui);
  font-size: 0.9375rem;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

@media (hover: hover) {
  .mode-tab:hover {
    color: var(--ink);
  }
}

.mode-tab[aria-selected="true"] {
  background: var(--segment-on);
  color: var(--ink);
  box-shadow: 0 var(--hairline) 0.25rem var(--scrim);
}

.mode-tab:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: calc(-1 * var(--focus-ring));
}

.banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.625rem 0.75rem;
  border-bottom: var(--hairline) solid var(--border);
  color: var(--ink);
  font-size: 1.0625rem;
  line-height: 1.4;
  flex-shrink: 0;
}

.banner[hidden] {
  display: none;
}

.banner-icon {
  width: 1.125rem;
  height: 1.125rem;
  flex-shrink: 0;
}

.banner > span {
  flex: 1 1 12rem;
  min-width: 0;
}

.banner-error {
  background: var(--danger-bg);
  color: var(--ink);
}

.banner-error .banner-icon {
  color: var(--danger-ink);
}

.banner-warn {
  background: var(--warn-bg);
  color: var(--ink);
}

.banner-warn .banner-icon {
  color: var(--warn-ink);
}

.banner-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.workspace {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.pane {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

.pane-inactive {
  display: none;
}

.editor-textarea {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 0;
  margin: 0;
  padding: 0.875rem 1rem;
  border: 0;
  resize: none;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 1.0625rem;
  line-height: 1.55;
  tab-size: 2;
  outline: none;
}

.editor-textarea:focus-visible,
.editor-overlay:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: calc(-1 * var(--focus-ring));
}

.editor-textarea::selection {
  background: var(--sel);
}

.editor-stack {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background: var(--bg);
}

.editor-highlight,
.editor-overlay {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: 0.875rem 1rem;
  border: 0;
  font-family: var(--font-mono);
  font-size: 1.0625rem;
  line-height: 1.55;
  tab-size: 2;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: normal;
  overflow: auto;
}

.editor-highlight {
  pointer-events: none;
  color: var(--ink);
  background: transparent;
}

.editor-overlay {
  width: 100%;
  height: 100%;
  resize: none;
  background: transparent;
  color: transparent;
  caret-color: var(--ink);
  outline: none;
}

.editor-overlay::selection {
  background: var(--sel);
  color: transparent;
}

.tok-key { color: var(--tok-key); }
.tok-str { color: var(--tok-str); }
.tok-num { color: var(--tok-num); }
.tok-bool { color: var(--tok-bool); }
.tok-null { color: var(--tok-null); font-style: italic; }
.tok-comment { color: var(--tok-comment); font-style: italic; }
.tok-punct { color: var(--tok-punct); }

.tree-pane {
  overflow: auto;
  padding: 0.75rem 0.875rem;
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: 1.0625rem;
  line-height: 1.5;
}

.tree-empty {
  font-family: var(--font-ui);
  font-size: 1.0625rem;
  color: var(--muted);
  margin: 0;
}

.tree-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tree-list .tree-list {
  padding-left: 1.125rem;
  border-left: 1px solid var(--border);
  margin-left: 0.625rem;
}

.tree-row {
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  min-height: 2.75rem;
  padding: 0.125rem 0;
}

.tree-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.75rem;
  min-height: 2.75rem;
  padding: 0;
  margin-left: -0.5rem;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 0.9375rem;
  cursor: pointer;
  flex-shrink: 0;
}

.tree-toggle:hover {
  background: var(--surface-2);
  color: var(--ink);
}

.tree-leaf-pad {
  display: inline-block;
  width: 1.75rem;
  flex-shrink: 0;
}

.tree-summary {
  color: var(--muted);
  font-size: 0.8125rem;
}

.loading-state {
  padding: 1.25rem;
  font-size: 1.0625rem;
  color: var(--muted);
}

.read-text {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: 1rem 1.25rem 2rem;
  overflow: auto;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 1.0625rem;
  line-height: 1.6;
  tab-size: 2;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}

.read-empty {
  padding: 1.25rem;
  margin: 0;
  font-size: 1.0625rem;
  color: var(--muted);
}

.read-structured-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-height: 3.75rem;
  padding: 0.5rem 0.75rem;
  background: var(--bg);
  border-bottom: var(--hairline) solid var(--border);
  flex-shrink: 0;
}

.read-structured-pre {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: 0.875rem 1rem 2rem;
  overflow: auto;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 1.0625rem;
  line-height: 1.55;
  tab-size: 2;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}

@media (max-width: 24em) {
  .toolbar {
    gap: 0.125rem;
  }

  .toolbar-group,
  .mode-tabs {
    gap: 0.125rem;
  }

  .mode-tab {
    padding: 0 0.375rem;
  }

  .toolbar .btn:not(.menu-btn) {
    padding-inline: 0.5rem;
  }
}

@media (max-width: 22em) {
  .toolbar {
    padding-inline: 0.5rem;
  }

  .mode-tab {
    padding: 0 0.25rem;
  }
}

@media (min-width: 43.75em) {
  .toolbar {
    padding: 0.5rem 0.75rem;
    gap: 0.5rem;
  }

  .toolbar-group {
    gap: 0.5rem;
  }

  [data-file-kind="markdown"] .toolbar-meta,
  [data-file-kind="json"] .toolbar-meta,
  [data-file-kind="yaml"] .toolbar-meta {
    position: static;
    width: auto;
    height: auto;
    padding: 0;
    margin: 0;
    overflow: visible;
    clip: auto;
    white-space: normal;
  }

  [data-file-kind="markdown"] .toolbar-right,
  [data-file-kind="json"] .toolbar-right,
  [data-file-kind="yaml"] .toolbar-right {
    flex: 0 1 auto;
    justify-content: flex-end;
  }

  .btn.toolbar-discard {
    display: inline-flex;
  }

  .menu-status,
  .menu-item-phone {
    display: none;
  }

  .btn {
    padding: 0.25rem 1rem;
  }

  .mode-tab {
    padding: 0 0.75rem;
  }

  .read-structured-bar {
    display: none;
  }

  .mode-tabs {
    display: none;
  }

  .workspace-split {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }

  .workspace-split .pane-inactive {
    display: flex;
  }

  .workspace-split .pane-tree {
    border-left: 1px solid var(--border);
  }
}

@media (hover: hover) and (pointer: fine) {
  .toolbar,
  .read-structured-bar {
    min-height: 3.3125rem;
    padding: 0.375rem 0.75rem;
  }

  .editor-textarea,
  .editor-highlight,
  .editor-overlay,
  .read-text,
  .read-empty,
  .read-structured-pre,
  .tree-pane,
  .tree-empty,
  .banner,
  .loading-state {
    font-size: 0.9375rem;
  }

  .btn,
  button.pill {
    min-height: 2.25rem;
    min-width: 2.25rem;
    padding: 0.25rem 0.75rem;
    font-size: 0.9375rem;
  }

  .toolbar .btn,
  .toolbar button.pill {
    min-height: 2rem;
    min-width: 2rem;
    padding: 0 0.75rem;
    font-size: 0.875rem;
  }

  .toolbar .menu-btn {
    padding: 0 0.5rem;
  }

  .mode-tabs {
    padding: 0.25rem;
  }

  .mode-tab {
    min-height: 2rem;
    height: 2rem;
    min-width: 2rem;
    padding: 0 0.5rem;
    font-size: 0.875rem;
  }

  .menu-item {
    min-height: 1.875rem;
    padding: 0.25rem 1rem;
    font-size: 0.875rem;
  }

  .tree-toggle {
    min-height: 2rem;
    min-width: 2rem;
  }

  .tree-row {
    min-height: 2rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  :root {
    --quick: 0ms;
  }
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
}

/* Keep forced-colors last so equal-specificity rules cannot override it. */
@media (forced-colors: active) {
  .editor-highlight {
    display: none;
  }
  .editor-overlay {
    color: CanvasText;
  }
  .btn,
  button.pill {
    border: var(--hairline) solid ButtonText;
  }
  .mode-tabs,
  .menu-popover,
  .banner {
    border: var(--hairline) solid CanvasText;
  }
  .mode-tab[aria-selected="true"] {
    forced-color-adjust: none;
    background: SelectedItem;
    color: SelectedItemText;
  }
  .mode-tab[aria-selected="true"]:focus-visible {
    outline: var(--focus-ring) solid SelectedItemText;
    outline-offset: calc(-1 * var(--focus-ring));
  }
}
`;

export function makeBannerIcon(doc: Document, tone: "error" | "warn"): SVGSVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "banner-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    tone === "error"
      ? "M12 8v4m0 4h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z"
      : "M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
  );
  svg.append(path);
  return svg;
}

export function ensureStyles(doc: Document): void {
  if (doc.getElementById("avioos-app-styles")) return;
  const style = doc.createElement("style");
  style.id = "avioos-app-styles";
  style.textContent = BASE_CSS;
  doc.head.appendChild(style);
}

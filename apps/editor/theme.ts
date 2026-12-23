// FL15, UX2, UX3, UX4, UX5, UX19, SH8: shared theme and responsive layout styles for built-in
// `@avioos/editor`. System fonts only (zero remote fetches), `rem` typography (`17px` phone,
// `15px` desktop, `>= 13px` min), `44x44` touch targets (`32px` on fine pointers),
// `safe-area-inset-bottom`, WCAG AA contrast in light and dark modes, and `prefers-reduced-motion`.

export const BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f5f5f7;
  --surface-2: #eceef2;
  --border: #d2d2d7;
  --control-border: #767680;
  --ink: #1d1d1f;
  --muted: #52525b;
  --accent: #0055cc;
  --accent-ink: #ffffff;
  --danger-bg: #fef2f2;
  --danger-border: #dc2626;
  --danger-ink: #991b1b;
  --warn-bg: #fffbeb;
  --warn-border: #b45309;
  --warn-ink: #78350f;
  --ok-ink: #166534;
  --sel: rgba(0, 85, 204, 0.22);
  --tok-key: #0b5394;
  --tok-str: #0f6938;
  --tok-num: #9a3412;
  --tok-bool: #6b21a8;
  --tok-null: #52525b;
  --tok-comment: #52525b;
  --tok-punct: #4b5563;
  --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111214;
    --surface: #1b1d21;
    --surface-2: #24272d;
    --border: #363940;
    --control-border: #858b98;
    --ink: #f3f4f6;
    --muted: #a1a7b3;
    --accent: #5da0ff;
    --accent-ink: #0b1220;
    --danger-bg: #3b1316;
    --danger-border: #f87171;
    --danger-ink: #fecaca;
    --warn-bg: #36270a;
    --warn-border: #fbbf24;
    --warn-ink: #fde68a;
    --ok-ink: #86efac;
    --sel: rgba(93, 160, 255, 0.28);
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
  gap: 0.375rem;
  padding: 0.375rem 0.5rem;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  position: relative;
}

.toolbar-group {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 0.375rem;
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
  border-radius: 0.375rem;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  font-family: var(--font-ui);
  font-size: 0.8125rem;
  line-height: 1.2;
  white-space: nowrap;
}

button.pill {
  min-height: 2.75rem;
  min-width: 2.75rem;
  padding: 0.25rem 0.625rem;
  border-color: var(--control-border);
  cursor: pointer;
}

button.pill:hover:not(:disabled) {
  background: var(--surface-2);
  color: var(--ink);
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
  padding: 0.375rem 0.6875rem;
  border-radius: 0.5rem;
  border: 1px solid var(--control-border);
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.btn:hover:not(:disabled) {
  background: var(--surface-2);
}

.btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

.btn-primary:hover:not(:disabled) {
  filter: brightness(0.95);
  background: var(--accent);
}

.btn-danger {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  color: var(--danger-ink);
}

.menu-wrap {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}

.menu-btn {
  padding: 0 0.5rem;
  font-size: 1.0625rem;
  letter-spacing: 0.04em;
}

.menu-popover {
  position: absolute;
  top: calc(100% + 0.375rem);
  right: 0;
  z-index: 30;
  min-width: 15rem;
  max-width: calc(100vw - 1rem);
  padding: 0.25rem;
  border-radius: 0.5rem;
  border: 1px solid var(--border);
  background: var(--bg);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.menu-status {
  padding: 0.375rem 0.625rem;
  font-size: 0.8125rem;
  color: var(--muted);
  border-bottom: 1px solid var(--border);
  margin-bottom: 0.125rem;
}

.menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  width: 100%;
  min-height: 2.75rem;
  padding: 0.5rem 0.625rem;
  border: 0;
  border-radius: 0.375rem;
  background: transparent;
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 0.875rem;
  line-height: 1.25;
  text-align: left;
  cursor: pointer;
}

.menu-item:hover:not(:disabled) {
  background: var(--surface-2);
}

.menu-item:disabled {
  opacity: 0.5;
  cursor: default;
}

.menu-item-danger {
  color: var(--danger-ink);
}

:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.mode-tabs {
  display: inline-flex;
  gap: 0.125rem;
  padding: 0.125rem;
  border-radius: 0.5rem;
  background: var(--surface-2);
  border: 1px solid var(--control-border);
  flex-shrink: 0;
}

.mode-tab {
  min-height: 2.75rem;
  min-width: 2.75rem;
  padding: 0.375rem 0.5rem;
  border: 0;
  border-radius: 0.375rem;
  background: transparent;
  color: var(--muted);
  font-family: var(--font-ui);
  font-size: 0.875rem;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.mode-tab[aria-selected="true"] {
  background: var(--bg);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.625rem;
  padding: 0.625rem 0.875rem;
  border-bottom: 1px solid var(--border);
  font-size: 1.0625rem;
  line-height: 1.4;
  flex-shrink: 0;
}

.banner[hidden] {
  display: none;
}

.banner-error {
  background: var(--danger-bg);
  border-bottom-color: var(--danger-border);
  color: var(--danger-ink);
}

.banner-warn {
  background: var(--warn-bg);
  border-bottom-color: var(--warn-border);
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
  outline: 2px solid var(--accent);
  outline-offset: -2px;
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

@media (forced-colors: active) {
  .editor-highlight {
    display: none;
  }
  .editor-overlay {
    color: CanvasText;
  }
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
  border-radius: 0.375rem;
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
  padding: 0.5rem 0.75rem;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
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
    padding: 0.375rem 0.875rem;
    font-size: 0.9375rem;
  }

  .mode-tab {
    padding: 0.375rem 0.75rem;
    font-size: 0.9375rem;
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

@media (min-width: 43.75em) and (pointer: fine) {
  .btn,
  button.pill,
  .mode-tab,
  .menu-item,
  .tree-toggle {
    min-height: 2rem;
  }

  .btn,
  button.pill,
  .menu-btn,
  .tree-toggle {
    min-width: 2rem;
  }

  .btn {
    padding: 0.25rem 0.75rem;
  }

  .menu-btn {
    padding: 0 0.4375rem;
  }

  .mode-tab {
    padding: 0.25rem 0.625rem;
  }

  .menu-item {
    padding: 0.3125rem 0.625rem;
  }

  .tree-row {
    min-height: 2rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
}
`;

export function ensureStyles(doc: Document): void {
  if (doc.getElementById("avioos-app-styles")) return;
  const style = doc.createElement("style");
  style.id = "avioos-app-styles";
  style.textContent = BASE_CSS;
  doc.head.appendChild(style);
}

// FL16, UX2, UX3, UX4, UX19, SH8: responsive layout, Markdown preview typography, and
// structured frontmatter form styles layered cleanly on top of `apps/editor/theme.ts`.

const MARKDOWN_CSS = `
.md-workspace {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.md-editor-host {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
}

.md-preview {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 1rem 1.25rem 2rem;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 1.0625rem;
  line-height: 1.65;
  overflow-wrap: anywhere;
}

.md-preview > :first-child {
  margin-top: 0;
}

.md-preview > :not(pre):not(table) {
  max-width: 42.5rem;
}

.md-preview h1,
.md-preview h2,
.md-preview h3,
.md-preview h4,
.md-preview h5,
.md-preview h6 {
  margin: 1.25em 0 0.5em;
  line-height: 1.3;
  color: var(--ink);
}

.md-preview h1 {
  font-size: 1.65rem;
  padding-bottom: 0.25rem;
  border-bottom: 1px solid var(--border);
}

.md-preview h2 {
  font-size: 1.35rem;
  padding-bottom: 0.2rem;
  border-bottom: 1px solid var(--border);
}

.md-preview h3 {
  font-size: 1.15rem;
}

.md-preview p,
.md-preview ul,
.md-preview ol,
.md-preview blockquote,
.md-preview pre,
.md-preview table {
  margin: 0 0 0.875rem;
}

.md-preview ul,
.md-preview ol {
  padding-left: 1.5rem;
}

.md-preview li + li {
  margin-top: 0.25rem;
}

/* FL16: drop the list bullet on GFM task-list items in both reading and preview. */
.md-preview li:has(> .md-check),
.md-preview li:has(> p > .md-check) {
  list-style: none;
  margin-left: -1.25rem;
}

.md-preview blockquote {
  padding: 0.25rem 0 0.25rem 1rem;
  border-left: 3px solid var(--border);
  color: var(--muted);
}

.md-preview code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  padding: 0.125rem 0.35rem;
  border-radius: var(--radius-control);
  background: var(--surface);
  border: var(--hairline) solid var(--border);
}

.md-preview pre {
  padding: 0.875rem 1rem;
  border-radius: var(--radius);
  background: var(--surface);
  border: var(--hairline) solid var(--border);
  overflow-x: auto;
}

.md-preview pre code {
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 0.9em;
}

.md-preview a {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.md-wiki-link {
  appearance: none;
  display: inline;
  border: 0;
  padding: 0;
  margin: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  line-height: inherit;
  text-align: inherit;
  text-decoration: none;
  border-radius: var(--radius-control);
  cursor: pointer;
}

.md-wiki-link[data-wiki-state="resolved"] {
  color: var(--accent-ink);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

/* Unresolved link (missing or closed share the same appearance; shown only once answer is complete). */
.md-wiki-link[data-wiki-state="unresolved"] {
  color: var(--ink);
  text-decoration: underline dashed color-mix(in srgb, var(--muted) 65%, transparent);
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

@media (hover: hover) {
  .md-wiki-link[data-wiki-state="resolved"]:hover {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    text-decoration-thickness: 2px;
  }

  .md-wiki-link[data-wiki-state="unresolved"]:hover {
    text-decoration-color: var(--ink);
    background: color-mix(in srgb, var(--ink) 6%, transparent);
  }
}

.md-wiki-link:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: var(--hairline);
  border-radius: var(--radius-control);
}

.md-preview img {
  max-width: 100%;
  height: auto;
  border-radius: var(--radius-small);
}

.md-preview hr {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 1.25rem 0;
}

.md-preview table {
  width: max-content;
  max-width: 100%;
  border-collapse: collapse;
  display: block;
  overflow-x: auto;
  overflow-wrap: normal;
  word-break: normal;
}

.md-preview th,
.md-preview td {
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  text-align: start;
  overflow-wrap: normal;
  word-break: normal;
}

.md-preview th {
  background: var(--surface);
  font-weight: 600;
}

.md-check {
  display: inline-block;
  margin-right: 0.25rem;
  color: var(--accent-ink);
}

.md-empty {
  color: var(--muted);
  font-size: 1.0625rem;
  margin: 0;
}

.md-link-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding: 0.625rem 0.75rem;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.md-link-bar[hidden] {
  display: none;
}

.md-link-prompt {
  font-size: 1.0625rem;
  color: var(--ink);
  font-weight: 500;
  overflow-wrap: anywhere;
  max-width: 100%;
}

.md-link-url {
  flex: 1 1 12rem;
  min-width: 0;
  font-family: var(--font-mono);
}

.md-preview h1:focus,
.md-preview h2:focus,
.md-preview h3:focus,
.md-preview h4:focus,
.md-preview h5:focus,
.md-preview h6:focus,
.md-preview h1:focus-visible,
.md-preview h2:focus-visible,
.md-preview h3:focus-visible,
.md-preview h4:focus-visible,
.md-preview h5:focus-visible,
.md-preview h6:focus-visible {
  outline: none;
}

/* Read-mode Markdown properties (server-parsed; stacked by container width, not pointer). */
.md-props {
  container-type: inline-size;
  flex-shrink: 0;
  padding: 0.75rem 1.25rem 0.5rem;
  background: var(--bg);
  color: var(--ink);
  border-bottom: 1px solid var(--border);
  font-family: var(--font-ui);
}

.md-props > * {
  max-width: 42.5rem;
}

.md-props-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  min-height: 2.75rem;
  padding: 0.25rem 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: var(--font-ui);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
}

.md-props-toggle:focus-visible,
.md-props-more:focus-visible,
.md-prop-more:focus-visible,
.md-prop-link:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: var(--hairline);
  border-radius: var(--radius-control);
}

.md-props-chevron {
  font-size: 0.8125rem;
  line-height: 1;
}

.md-props-body[hidden] {
  display: none;
}

.md-props-list {
  margin: 0;
  display: flex;
  flex-direction: column;
}

.md-prop-row {
  display: grid;
  grid-template-columns: 9rem minmax(0, 1fr);
  column-gap: 0.75rem;
  row-gap: 0.25rem;
  align-items: baseline;
  padding: 0.375rem 0;
  border-top: 1px solid var(--border);
  font-size: 1.0625rem;
  line-height: 1.45;
}

.md-prop-row dt {
  min-width: 0;
  color: var(--muted);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.md-prop-name {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.md-prop-row dd {
  margin: 0;
  min-width: 0;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.md-prop-quiet {
  color: var(--muted);
}

.md-prop-tick {
  color: var(--accent-ink);
  font-weight: 600;
}

.md-sr-only {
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

.md-prop-text {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.md-prop-clamped {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.md-prop-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
}

.md-prop-chips:has(.md-prop-tag-chip) {
  row-gap: 0.75rem;
  column-gap: 0.5rem;
  padding-block: 0.25rem;
}

.md-prop-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 0.125rem 0.5rem;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}

.md-prop-chip[data-wrapped="1"] {
  border-radius: var(--radius-small);
}

.md-prop-tag-chip {
  position: relative;
  appearance: none;
  font-family: var(--font-ui);
  font-size: 0.875rem;
  color: var(--accent-ink);
  cursor: pointer;
  min-height: 2rem;
  min-width: 2.75rem;
  justify-content: center;
  padding: 0 0.75rem;
}

.md-prop-tag-chip::after {
  content: "";
  position: absolute;
  inset-block: calc(-0.375rem - var(--hairline));
  inset-inline: 0;
}

.md-prop-tag-chip:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: var(--hairline);
}

@media (hover: hover) and (pointer: fine) {
  .md-prop-chips:has(.md-prop-tag-chip) {
    gap: 0.375rem;
    padding-block: 0;
  }

  .md-prop-tag-chip {
    min-height: 1.75rem;
    min-width: auto;
    padding: 0.125rem 0.5rem;
  }

  .md-prop-tag-chip::after {
    content: none;
  }

  .md-prop-tag-chip:hover {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
}

.md-prop-code {
  margin: 0;
  padding: 0.5rem 0.625rem;
  border-radius: var(--radius-small);
  background: var(--surface);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 0.875rem;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.md-prop-link {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  overflow-wrap: anywhere;
}

.md-prop-supersedes-list {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1.5rem;
}

@media (hover: hover) and (pointer: fine) {
  .md-prop-supersedes-list {
    gap: 0.25rem;
  }
}

.md-prop-note-link {
  position: relative;
  appearance: none;
  display: inline;
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  text-align: start;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.md-prop-note-link::after {
  content: "";
  position: absolute;
  inset-block: -0.6875rem;
  inset-inline: -0.25rem;
}

.md-prop-note-link:focus-visible {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: var(--hairline);
  border-radius: var(--radius-control);
}

@media (hover: hover) and (pointer: fine) {
  .md-prop-note-link::after {
    content: none;
  }
}

.md-props-more,
.md-prop-more {
  margin-top: 0.25rem;
  min-height: 2.75rem;
  padding: 0.25rem 0;
  border: 0;
  background: transparent;
  color: var(--accent-ink);
  font-family: var(--font-ui);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
}

.md-props-more[hidden],
.md-prop-more[hidden] {
  display: none;
}

.md-prop-queries-summary {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}

.md-prop-queries-summary[hidden],
.md-prop-queries-expanded[hidden] {
  display: none;
}

.md-prop-queries-count {
  color: var(--muted);
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}

.md-prop-queries-toggle {
  margin-top: 0;
  min-width: 2.75rem;
  padding: 0;
  text-align: start;
}

.md-prop-queries-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.md-prop-queries-item {
  font-size: 0.875rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
  border-radius: var(--radius-small);
}

.md-prop-queries-item:focus-visible,
.md-prop-queries-item:focus {
  outline-offset: 0.125rem;
}

.md-prop-queries-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin-top: 0.25rem;
}

@media (hover: hover) and (pointer: fine) {
  .md-prop-queries-toggle {
    min-height: auto;
    min-width: auto;
  }
}

.md-props-fault {
  background: var(--warn-bg);
  color: var(--ink);
  border-bottom-color: var(--warn-border);
}

.md-props-fault .md-props-toggle {
  color: var(--warn-ink);
}

.md-props-fault-title {
  margin: 0.125rem 0 0.25rem;
  font-weight: 600;
  font-size: 1.0625rem;
  color: var(--warn-ink);
}

.md-props-fault-guidance {
  margin: 0 0 0.25rem;
  font-size: 0.9375rem;
}

.md-props-fault-reason {
  margin: 0 0 0.5rem;
  font-size: 0.875rem;
  color: var(--muted);
  overflow-wrap: anywhere;
}

@container (max-width: 26rem) {
  .md-prop-row {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* Structured frontmatter fields pane */
.md-fields {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 1rem 1.25rem 2rem;
  background: var(--bg);
  color: var(--ink);
  display: flex;
  flex-direction: column;
  gap: 0.875rem;
}

.md-fields-error {
  padding: 0.875rem 1rem;
  border-radius: var(--radius);
  border: var(--hairline) solid var(--border);
  background: var(--warn-bg);
  color: var(--ink);
  display: flex;
  flex-direction: column;
  gap: 0.625rem;
}

.md-fields-error-title {
  font-weight: 600;
  font-size: 1.0625rem;
  color: var(--warn-ink);
  margin: 0;
}

.md-fields-error-msg {
  margin: 0;
  font-size: 1.0625rem;
}

.md-field-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.md-field-row {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  border: var(--hairline) solid var(--border);
  background: var(--surface);
}

.md-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.md-field-label {
  font-family: var(--font-ui);
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.md-field-input,
.md-field-select {
  width: 100%;
  min-height: 2.75rem;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-control);
  border: var(--hairline) solid var(--border);
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-ui);
  font-size: 1.0625rem;
}

.md-field-input:disabled,
.md-field-select:disabled {
  opacity: var(--disabled);
  background: var(--surface-2);
}

.md-field-check-label {
  display: inline-flex;
  align-items: center;
  gap: 0.625rem;
  min-height: 2.75rem;
  cursor: pointer;
  font-size: 1.0625rem;
}

.md-field-check {
  width: 1.25rem;
  height: 1.25rem;
  accent-color: var(--accent);
}

.md-field-complex {
  margin: 0;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-small);
  background: var(--bg);
  border: var(--hairline) solid var(--border);
  font-family: var(--font-mono);
  font-size: 0.875rem;
  color: var(--muted);
  white-space: pre-wrap;
  overflow-x: auto;
}

.md-add-form {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  border: var(--hairline) solid var(--border);
  background: var(--surface);
}

.md-add-form .md-field-input {
  flex: 1 1 8rem;
}

.md-add-form .md-field-select {
  flex: 0 1 7.5rem;
}

.md-pane-hidden {
  display: none;
}

@media (min-width: 43.75em) {
  [data-file-kind="markdown"] .mode-tabs {
    display: inline-flex;
  }

  .md-workspace {
    flex-direction: row;
  }

  .md-pane-write {
    flex: 1 1 50%;
    display: flex;
    border-right: 1px solid var(--border);
  }

  .md-pane-right {
    flex: 1 1 50%;
    display: flex;
  }

  .md-pane-right.md-pane-hidden {
    display: none;
  }

  .md-tab-write {
    display: none;
  }
}

@media (hover: hover) and (pointer: fine) {
  .md-preview,
  .md-empty,
  .md-link-prompt,
  .md-prop-row,
  .md-props-fault-title,
  .md-fields-error-title,
  .md-fields-error-msg,
  .md-field-input,
  .md-field-select,
  .md-field-check-label {
    font-size: 0.9375rem;
  }

  .md-props-toggle,
  .md-props-more,
  .md-prop-more,
  .md-field-input,
  .md-field-select,
  .md-field-check-label {
    min-height: 2rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .md-preview,
  .md-fields,
  .md-field-input {
    transition: none;
    scroll-behavior: auto;
  }
}

/* Keep forced-colors last so equal-specificity rules cannot override it. */
@media (forced-colors: active) {
  .md-wiki-link[data-wiki-state="resolved"] {
    color: LinkText;
    text-decoration: underline;
  }

  .md-wiki-link[data-wiki-state="unresolved"] {
    color: CanvasText;
    text-decoration: underline dashed CanvasText;
  }

  .md-wiki-link:focus-visible {
    outline: var(--focus-ring) solid Highlight;
    outline-offset: var(--hairline);
    border-radius: var(--radius-control);
  }

  .md-prop-tag-chip {
    color: LinkText;
    border-color: LinkText;
  }

  .md-prop-tag-chip:focus-visible {
    outline: var(--focus-ring) solid Highlight;
    outline-offset: var(--hairline);
  }

  .md-prop-note-link {
    color: LinkText;
  }

  .md-prop-note-link:focus-visible {
    outline: var(--focus-ring) solid Highlight;
    outline-offset: var(--hairline);
  }

  .md-preview h1:focus-visible,
  .md-preview h2:focus-visible,
  .md-preview h3:focus-visible,
  .md-preview h4:focus-visible,
  .md-preview h5:focus-visible,
  .md-preview h6:focus-visible {
    outline: var(--focus-ring) solid Highlight;
    outline-offset: 0.25rem;
    border-radius: var(--radius-small);
  }
}
`;

export function ensureMarkdownStyles(doc: Document): void {
  if (doc.getElementById("atom-markdown-styles")) return;
  const style = doc.createElement("style");
  style.id = "atom-markdown-styles";
  style.textContent = MARKDOWN_CSS;
  doc.head.append(style);
}

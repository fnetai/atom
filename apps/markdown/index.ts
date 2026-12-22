// FL13, FL15, FL16, FL18, SH11: built-in `@avioos/markdown` app for `atom.file.markdown`.
// Provides CodeMirror 6 editing with explicit LF lineSeparator + byte-exact CRLF/BOM preservation,
// live DOMPurify-sanitized CommonMark preview, and a structured frontmatter Fields form beside raw
// text (Write / Preview / Fields phone switcher below 43.75em; split view at >= 43.75em).

import {
  createFileClient,
  detectTextFormat,
  restoreWireText,
  type AppRunProps,
  type AtomRecord,
  type ParsedLoadedText,
  type TextFormat,
} from "../shared/file-io";
import { ensureStyles } from "../shared/theme";
import { createMarkdownEditor } from "./editor";
import {
  parseFrontmatter,
  serializeWithFrontmatter,
  splitFrontmatter,
  type FieldValue,
  type FrontmatterField,
} from "./frontmatter";
import { createMarkdownRenderer, formatDisplayLinkUrl, HEADING_ID_PREFIX, slugifyHeading } from "./sanitize";
import { ensureMarkdownStyles } from "./styles";

type ViewMode = "write" | "preview" | "fields";

function createMarkdownApp(container: HTMLElement, props: AppRunProps): { dispose(): void } {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  ensureStyles(doc);
  ensureMarkdownStyles(doc);

  const client = createFileClient(props);
  const renderer = win !== null ? createMarkdownRenderer(win) : null;

  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";

  const toolbar = doc.createElement("header");
  toolbar.className = "toolbar";

  const leftGroup = doc.createElement("div");
  leftGroup.className = "toolbar-group";

  const statusText = doc.createElement("span");
  statusText.className = "status-text";
  statusText.setAttribute("role", "status");
  statusText.setAttribute("aria-live", "polite");
  statusText.textContent = "";

  const readOnlyBadge = doc.createElement("span");
  readOnlyBadge.className = "pill";
  readOnlyBadge.dataset.role = "readonly-badge";
  readOnlyBadge.textContent = "Read only";
  readOnlyBadge.hidden = true;

  const lineEndingBtn = doc.createElement("button");
  lineEndingBtn.type = "button";
  lineEndingBtn.className = "pill";
  lineEndingBtn.dataset.role = "line-ending";
  lineEndingBtn.title = "Line endings";
  lineEndingBtn.hidden = true;

  const bomBtn = doc.createElement("button");
  bomBtn.type = "button";
  bomBtn.className = "pill";
  bomBtn.dataset.role = "bom";
  bomBtn.title = "UTF-8 BOM";
  bomBtn.hidden = true;

  leftGroup.append(statusText, readOnlyBadge, lineEndingBtn, bomBtn);

  const rightGroup = doc.createElement("div");
  rightGroup.className = "toolbar-group";

  // Responsive mode switcher (`Write` / `Preview` / `Fields` on phone; `Preview` / `Fields` right pane on desktop).
  const modeTabs = doc.createElement("div");
  modeTabs.className = "mode-tabs";
  modeTabs.setAttribute("role", "tablist");
  modeTabs.setAttribute("aria-label", "Markdown view");

  const makeTab = (id: ViewMode, label: string, panelId: string, extraClass?: string): HTMLButtonElement => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.id = `md-tab-${id}`;
    btn.className = extraClass ? `mode-tab ${extraClass}` : "mode-tab";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", panelId);
    btn.dataset.mode = id;
    btn.textContent = label;
    return btn;
  };

  const writeTab = makeTab("write", "Write", "md-pane-write", "md-tab-write");
  const previewTab = makeTab("preview", "Preview", "md-pane-preview");
  const fieldsTab = makeTab("fields", "Fields", "md-pane-fields");
  modeTabs.append(writeTab, previewTab, fieldsTab);

  const saveBtn = doc.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.dataset.role = "save";
  saveBtn.textContent = "Save";
  saveBtn.disabled = true;

  rightGroup.append(modeTabs, saveBtn);
  toolbar.append(leftGroup, rightGroup);

  // Conflict banner (`412 atom.changed`)
  const conflictBanner = doc.createElement("div");
  conflictBanner.className = "banner banner-warn";
  conflictBanner.dataset.role = "conflict-banner";
  conflictBanner.setAttribute("role", "alert");
  conflictBanner.hidden = true;

  const conflictMsg = doc.createElement("span");
  conflictMsg.textContent = "This file changed elsewhere since you opened it.";

  const conflictActions = doc.createElement("div");
  conflictActions.className = "banner-actions";

  const reloadBtn = doc.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "btn";
  reloadBtn.dataset.role = "reload-latest";
  reloadBtn.textContent = "Reload latest";

  const confirmDiscardBtn = doc.createElement("button");
  confirmDiscardBtn.type = "button";
  confirmDiscardBtn.className = "btn btn-danger";
  confirmDiscardBtn.dataset.role = "confirm-discard";
  confirmDiscardBtn.textContent = "Discard & reload";
  confirmDiscardBtn.hidden = true;

  const cancelDiscardBtn = doc.createElement("button");
  cancelDiscardBtn.type = "button";
  cancelDiscardBtn.className = "btn";
  cancelDiscardBtn.dataset.role = "cancel-discard";
  cancelDiscardBtn.textContent = "Keep editing";
  cancelDiscardBtn.hidden = true;

  const saveAnywayBtn = doc.createElement("button");
  saveAnywayBtn.type = "button";
  saveAnywayBtn.className = "btn btn-primary";
  saveAnywayBtn.dataset.role = "save-anyway";
  saveAnywayBtn.textContent = "Save anyway";

  conflictActions.append(reloadBtn, confirmDiscardBtn, cancelDiscardBtn, saveAnywayBtn);
  conflictBanner.append(conflictMsg, conflictActions);

  // Error banner (`file.too_large`, permission denied, load failure)
  const errorBanner = doc.createElement("div");
  errorBanner.className = "banner banner-error";
  errorBanner.dataset.role = "error-banner";
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;

  const errorMsg = doc.createElement("span");
  const errorActions = doc.createElement("div");
  errorActions.className = "banner-actions";
  const retryLoadBtn = doc.createElement("button");
  retryLoadBtn.type = "button";
  retryLoadBtn.className = "btn";
  retryLoadBtn.dataset.role = "retry-load";
  retryLoadBtn.textContent = "Try again";
  retryLoadBtn.hidden = true;
  errorActions.append(retryLoadBtn);
  errorBanner.append(errorMsg, errorActions);

  // Derived frontmatter_error banner (never blocks saving, FL7)
  const fmBanner = doc.createElement("div");
  fmBanner.className = "banner banner-warn";
  fmBanner.dataset.role = "frontmatter-banner";
  fmBanner.setAttribute("role", "status");
  fmBanner.hidden = true;
  const fmBannerMsg = doc.createElement("span");
  fmBanner.append(fmBannerMsg);

  // Workspace: Write (CodeMirror 6) + right pane (Preview or Fields)
  const workspace = doc.createElement("main");
  workspace.className = "md-workspace";

  const writePane = doc.createElement("section");
  writePane.id = "md-pane-write";
  writePane.className = "pane md-pane-write";
  writePane.setAttribute("role", "tabpanel");
  writePane.setAttribute("aria-labelledby", "md-tab-write");
  const editorHost = doc.createElement("div");
  editorHost.className = "md-editor-host";
  writePane.append(editorHost);

  const previewPane = doc.createElement("section");
  previewPane.id = "md-pane-preview";
  previewPane.className = "pane md-pane-right";
  previewPane.dataset.pane = "preview";
  previewPane.setAttribute("role", "tabpanel");
  previewPane.setAttribute("aria-labelledby", "md-tab-preview");

  // In-app link bar for external/mailto addresses & missing `#section` anchors (SH8 has no allow-popups).
  const linkBar = doc.createElement("div");
  linkBar.className = "md-link-bar";
  linkBar.dataset.role = "link-bar";
  linkBar.setAttribute("role", "region");
  linkBar.setAttribute("aria-label", "Link address");
  linkBar.hidden = true;

  const linkPrompt = doc.createElement("span");
  linkPrompt.className = "md-link-prompt";
  linkPrompt.dataset.role = "link-prompt";

  const linkUrlInput = doc.createElement("input");
  linkUrlInput.type = "text";
  linkUrlInput.readOnly = true;
  linkUrlInput.className = "md-field-input md-link-url";
  linkUrlInput.dataset.role = "link-url";
  linkUrlInput.setAttribute("aria-label", "Link address");

  const linkActions = doc.createElement("div");
  linkActions.className = "banner-actions";

  const linkCopyBtn = doc.createElement("button");
  linkCopyBtn.type = "button";
  linkCopyBtn.className = "btn btn-primary";
  linkCopyBtn.dataset.role = "link-copy";
  linkCopyBtn.textContent = "Copy";

  const linkCloseBtn = doc.createElement("button");
  linkCloseBtn.type = "button";
  linkCloseBtn.className = "btn";
  linkCloseBtn.dataset.role = "link-close";
  linkCloseBtn.textContent = "Close";

  linkActions.append(linkCopyBtn, linkCloseBtn);
  linkBar.append(linkPrompt, linkUrlInput, linkActions);

  const previewContent = doc.createElement("article");
  previewContent.className = "md-preview";
  previewContent.dataset.role = "preview-content";
  previewPane.append(linkBar, previewContent);

  const fieldsPane = doc.createElement("section");
  fieldsPane.id = "md-pane-fields";
  fieldsPane.className = "pane md-pane-right md-pane-hidden";
  fieldsPane.dataset.pane = "fields";
  fieldsPane.setAttribute("role", "tabpanel");
  fieldsPane.setAttribute("aria-labelledby", "md-tab-fields");
  const fieldsContent = doc.createElement("div");
  fieldsContent.className = "md-fields";
  fieldsContent.dataset.role = "fields-content";
  fieldsPane.append(fieldsContent);

  workspace.append(writePane, previewPane, fieldsPane);
  root.append(toolbar, conflictBanner, errorBanner, fmBanner, workspace);
  container.append(root);

  let disposed = false;
  let loading = true;
  let loadFailed = false;
  let loadedAtom: AtomRecord | null = null;
  let loadedText: ParsedLoadedText = detectTextFormat("");
  let currentFormat: TextFormat = { hasBom: false, lineEnding: "\n" };
  let currentDisplay = "";
  let canEdit = false;
  let saving = false;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let phoneMode: ViewMode = "write";
  let desktopRight: "preview" | "fields" = "preview";
  let lastClickedLink: HTMLAnchorElement | null = null;
  let currentLinkUrl = "";

  function closeLinkBar(restoreFocus: boolean): void {
    linkBar.hidden = true;
    currentLinkUrl = "";
    linkUrlInput.value = "";
    linkCopyBtn.textContent = "Copy";
    if (restoreFocus && lastClickedLink !== null && lastClickedLink.isConnected) {
      lastClickedLink.focus();
    }
    lastClickedLink = null;
  }

  function showExternalLinkBar(rawHref: string, sourceLink: HTMLAnchorElement): void {
    lastClickedLink = sourceLink;
    const formatted = formatDisplayLinkUrl(rawHref);
    if (!formatted.ok) {
      currentLinkUrl = "";
      linkPrompt.textContent = "This link is not a valid address.";
      linkUrlInput.value = "";
      linkUrlInput.hidden = true;
      linkCopyBtn.hidden = true;
      linkBar.hidden = false;
      linkCloseBtn.focus();
      return;
    }
    currentLinkUrl = formatted.href;
    linkPrompt.textContent = "This link goes to";
    linkUrlInput.value = formatted.href;
    linkUrlInput.hidden = false;
    linkCopyBtn.hidden = false;
    linkCopyBtn.textContent = "Copy";
    linkBar.hidden = false;
    linkCopyBtn.focus();
  }

  function showMissingSectionBar(sourceLink: HTMLAnchorElement): void {
    lastClickedLink = sourceLink;
    currentLinkUrl = "";
    linkPrompt.textContent = "This part of the note was not found.";
    linkUrlInput.value = "";
    linkUrlInput.hidden = true;
    linkCopyBtn.hidden = true;
    linkBar.hidden = false;
    linkCloseBtn.focus();
  }

  async function copyCurrentLink(): Promise<void> {
    if (!currentLinkUrl) return;
    // Try synchronous `execCommand("copy")` first while user activation is active inside the origin-less iframe.
    linkUrlInput.focus();
    linkUrlInput.select();
    let copied = false;
    try {
      copied = typeof doc.execCommand === "function" && doc.execCommand("copy");
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const clipboard = win?.navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
          await clipboard.writeText(currentLinkUrl);
          copied = true;
        }
      } catch {
        copied = false;
      }
    }
    if (copied) {
      linkCopyBtn.textContent = "Copied";
    } else {
      linkUrlInput.focus();
      linkUrlInput.select();
      linkCopyBtn.textContent = "Selected";
    }
  }

  function isDesktop(): boolean {
    return win !== null && typeof win.matchMedia === "function" && win.matchMedia("(min-width: 43.75em)").matches;
  }

  function isDirty(): boolean {
    if (loadedAtom === null) return false;
    return (
      currentDisplay !== loadedText.display ||
      currentFormat.hasBom !== loadedText.format.hasBom ||
      currentFormat.lineEnding !== loadedText.format.lineEnding
    );
  }

  function clearWaitTimer(): void {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function hideConflictConfirm(): void {
    conflictMsg.textContent = "This file changed elsewhere since you opened it.";
    reloadBtn.hidden = false;
    saveAnywayBtn.hidden = false;
    confirmDiscardBtn.hidden = true;
    cancelDiscardBtn.hidden = true;
  }

  function setError(message: string | null): void {
    if (message === null) {
      errorBanner.hidden = true;
      errorMsg.textContent = "";
    } else {
      errorMsg.textContent = message;
      errorBanner.hidden = false;
    }
  }

  function effectiveServerFmError(): string | null {
    if (loadedAtom === null) return null;
    const srvErr = typeof loadedAtom.doc.frontmatter_error === "string" ? loadedAtom.doc.frontmatter_error : null;
    if (srvErr === null) return null;
    const loadedSplit = splitFrontmatter(loadedText.display);
    const currentSplit = splitFrontmatter(currentDisplay);
    if (loadedSplit.hasFrontmatter === currentSplit.hasFrontmatter && loadedSplit.rawFrontmatter === currentSplit.rawFrontmatter) {
      return srvErr;
    }
    return null;
  }

  function setFrontmatterBanner(message: string | null): void {
    if (message === null || message.trim() === "") {
      fmBanner.hidden = true;
      fmBannerMsg.textContent = "";
    } else {
      fmBannerMsg.textContent = `Frontmatter note: ${message}`;
      fmBanner.hidden = false;
    }
  }

  function syncPanes(): void {
    const desktop = isDesktop();
    if (desktop) {
      writePane.classList.remove("md-pane-hidden");
      writePane.removeAttribute("role");
      writePane.removeAttribute("aria-labelledby");
      writePane.setAttribute("aria-label", "Write");
      previewPane.classList.toggle("md-pane-hidden", desktopRight !== "preview");
      fieldsPane.classList.toggle("md-pane-hidden", desktopRight !== "fields");
      writeTab.setAttribute("aria-selected", "false");
      writeTab.tabIndex = -1;
      previewTab.setAttribute("aria-selected", desktopRight === "preview" ? "true" : "false");
      previewTab.tabIndex = desktopRight === "preview" ? 0 : -1;
      fieldsTab.setAttribute("aria-selected", desktopRight === "fields" ? "true" : "false");
      fieldsTab.tabIndex = desktopRight === "fields" ? 0 : -1;
    } else {
      writePane.setAttribute("role", "tabpanel");
      writePane.setAttribute("aria-labelledby", "md-tab-write");
      writePane.removeAttribute("aria-label");
      writePane.classList.toggle("md-pane-hidden", phoneMode !== "write");
      previewPane.classList.toggle("md-pane-hidden", phoneMode !== "preview");
      fieldsPane.classList.toggle("md-pane-hidden", phoneMode !== "fields");
      writeTab.setAttribute("aria-selected", phoneMode === "write" ? "true" : "false");
      writeTab.tabIndex = phoneMode === "write" ? 0 : -1;
      previewTab.setAttribute("aria-selected", phoneMode === "preview" ? "true" : "false");
      previewTab.tabIndex = phoneMode === "preview" ? 0 : -1;
      fieldsTab.setAttribute("aria-selected", phoneMode === "fields" ? "true" : "false");
      fieldsTab.tabIndex = phoneMode === "fields" ? 0 : -1;
    }
  }

  function switchMode(mode: ViewMode): void {
    phoneMode = mode;
    if (mode === "preview" || mode === "fields") {
      desktopRight = mode;
    }
    syncPanes();
    if (mode === "write") editor.focus();
  }

  function assignHeadingIds(): void {
    const taken = new Set<string>();
    for (const heading of previewContent.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const base = slugifyHeading(heading.textContent ?? "");
      let slug = base;
      let n = 2;
      while (taken.has(slug)) {
        slug = `${base}-${n++}`;
      }
      taken.add(slug);
      heading.id = `${HEADING_ID_PREFIX}${slug}`;
    }
  }

  function renderPreview(): void {
    const { body } = splitFrontmatter(currentDisplay);
    if (body.trim() === "") {
      previewContent.textContent = "";
      const empty = doc.createElement("p");
      empty.className = "md-empty";
      empty.textContent = "Nothing to preview yet.";
      previewContent.append(empty);
      return;
    }
    if (renderer === null) {
      previewContent.textContent = body;
      return;
    }
    previewContent.innerHTML = renderer.render(body);
    assignHeadingIds();
  }

  function applyFieldsUpdate(
    nextFields: FrontmatterField[],
    body: string,
    closeDelimiter: "---" | "...",
    rerenderFields = true,
  ): void {
    const nextDisplay = serializeWithFrontmatter(nextFields, body, closeDelimiter);
    currentDisplay = nextDisplay;
    editor.setText(nextDisplay);
    renderPreview();
    if (rerenderFields) renderFields();
    syncToolbar();
  }

  function renderFields(): void {
    const parsed = parseFrontmatter(currentDisplay, effectiveServerFmError());
    setFrontmatterBanner(parsed.error);
    fieldsContent.textContent = "";

    if (parsed.error !== null) {
      const box = doc.createElement("div");
      box.className = "md-fields-error";
      box.dataset.role = "fields-error";
      box.setAttribute("role", "alert");

      const title = doc.createElement("p");
      title.className = "md-fields-error-title";
      title.textContent = "Frontmatter could not be parsed";

      const msg = doc.createElement("p");
      msg.className = "md-fields-error-msg";
      msg.textContent = `${parsed.error} Your raw text draft is intact — fix the YAML block in Write.`;

      const actions = doc.createElement("div");
      actions.className = "banner-actions";
      const editRawBtn = doc.createElement("button");
      editRawBtn.type = "button";
      editRawBtn.className = "btn";
      editRawBtn.dataset.role = "edit-raw";
      editRawBtn.textContent = "Edit raw text";
      editRawBtn.addEventListener("click", () => {
        switchMode("write");
      });
      actions.append(editRawBtn);

      box.append(title, msg, actions);
      fieldsContent.append(box);
      return;
    }

    const list = doc.createElement("div");
    list.className = "md-field-list";

    if (parsed.fields.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "md-empty";
      empty.textContent = canEdit ? "No frontmatter fields yet. Add one below or write YAML between --- markers." : "No frontmatter fields.";
      list.append(empty);
    }

    const liveFields: FrontmatterField[] = parsed.fields.map(f => ({ ...f }));
    parsed.fields.forEach((field, idx) => {
      const row = doc.createElement("div");
      row.className = "md-field-row";
      row.dataset.fieldKey = field.key;

      const head = doc.createElement("div");
      head.className = "md-field-head";

      const val = field.value;
      const isComplex = typeof val === "object" && val !== null && !Array.isArray(val);
      const inputId = `md-field-${idx}`;

      if (typeof val === "boolean" || isComplex) {
        const heading = doc.createElement("span");
        heading.className = "md-field-label";
        heading.textContent = field.key;
        head.append(heading);
      } else {
        const label = doc.createElement("label");
        label.className = "md-field-label";
        label.htmlFor = inputId;
        label.textContent = field.key;
        head.append(label);
      }

      if (canEdit) {
        const removeBtn = doc.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "pill";
        removeBtn.dataset.role = "remove-field";
        removeBtn.setAttribute("aria-label", `Remove ${field.key}`);
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", () => {
          const next = liveFields.filter((_, i) => i !== idx);
          applyFieldsUpdate(next, parsed.split.body, parsed.split.closeDelimiter);
        });
        head.append(removeBtn);
      }

      row.append(head);

      const syncFieldValue = (nextVal: FieldValue, rerender: boolean) => {
        liveFields[idx] = { key: field.key, value: nextVal };
        applyFieldsUpdate(liveFields, parsed.split.body, parsed.split.closeDelimiter, rerender);
      };

      if (typeof val === "boolean") {
        const checkWrap = doc.createElement("label");
        checkWrap.className = "md-field-check-label";
        const cb = doc.createElement("input");
        cb.id = inputId;
        cb.type = "checkbox";
        cb.className = "md-field-check";
        cb.checked = val;
        cb.disabled = !canEdit;
        cb.setAttribute("aria-label", field.key);
        cb.addEventListener("change", () => {
          syncFieldValue(cb.checked, true);
        });
        const checkText = doc.createElement("span");
        checkText.textContent = val ? "true" : "false";
        checkWrap.append(cb, checkText);
        row.append(checkWrap);
      } else if (typeof val === "number") {
        const input = doc.createElement("input");
        input.id = inputId;
        input.type = "number";
        input.step = "any";
        input.className = "md-field-input";
        input.value = String(val);
        input.disabled = !canEdit;
        const commitNumber = (rerender: boolean) => {
          const n = Number(input.value);
          const nextVal: FieldValue = input.value.trim() === "" ? null : Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : input.value;
          syncFieldValue(nextVal, rerender);
        };
        input.addEventListener("input", () => commitNumber(false));
        input.addEventListener("change", () => commitNumber(true));
        row.append(input);
      } else if (Array.isArray(val)) {
        const input = doc.createElement("input");
        input.id = inputId;
        input.type = "text";
        input.className = "md-field-input";
        input.placeholder = "Comma-separated values";
        input.value = val.join(", ");
        input.disabled = !canEdit;
        const commitList = (rerender: boolean) => {
          const items = input.value
            .split(",")
            .map(s => s.trim())
            .filter(s => s !== "");
          syncFieldValue(items, rerender);
        };
        input.addEventListener("input", () => commitList(false));
        input.addEventListener("change", () => commitList(true));
        row.append(input);
      } else if (typeof val === "object" && val !== null) {
        const pre = doc.createElement("pre");
        pre.className = "md-field-complex";
        pre.textContent = `${val.raw}\n(Edit nested YAML in Write)`;
        row.append(pre);
      } else {
        const input = doc.createElement("input");
        input.id = inputId;
        input.type = "text";
        input.className = "md-field-input";
        input.value = val === null ? "" : val;
        input.disabled = !canEdit;
        input.addEventListener("input", () => syncFieldValue(input.value, false));
        input.addEventListener("change", () => syncFieldValue(input.value, true));
        row.append(input);
      }

      list.append(row);
    });

    fieldsContent.append(list);

    if (canEdit) {
      const form = doc.createElement("form");
      form.className = "md-add-form";
      form.dataset.role = "add-field-form";

      const keyInput = doc.createElement("input");
      keyInput.type = "text";
      keyInput.className = "md-field-input";
      keyInput.placeholder = "Field name (e.g. status)";
      keyInput.setAttribute("aria-label", "New field name");
      keyInput.dataset.role = "new-field-key";

      const kindSelect = doc.createElement("select");
      kindSelect.className = "md-field-select";
      kindSelect.setAttribute("aria-label", "New field type");
      kindSelect.dataset.role = "new-field-kind";
      for (const [value, text] of [
        ["string", "Text"],
        ["list", "List"],
        ["number", "Number"],
        ["boolean", "Boolean"],
      ] as const) {
        const opt = doc.createElement("option");
        opt.value = value;
        opt.textContent = text;
        kindSelect.append(opt);
      }

      const valInput = doc.createElement("input");
      valInput.type = "text";
      valInput.className = "md-field-input";
      valInput.placeholder = "Value";
      valInput.setAttribute("aria-label", "New field value");
      valInput.dataset.role = "new-field-value";

      const addBtn = doc.createElement("button");
      addBtn.type = "submit";
      addBtn.className = "btn";
      addBtn.dataset.role = "add-field-submit";
      addBtn.textContent = "Add field";

      form.addEventListener("submit", ev => {
        ev.preventDefault();
        const key = keyInput.value.trim();
        if (!key || key === "__proto__" || key === "constructor" || key === "prototype" || key === "<<") return;
        const kind = kindSelect.value;
        let nextVal: FieldValue;
        if (kind === "boolean") {
          nextVal = valInput.value.trim().toLowerCase() !== "false";
        } else if (kind === "number") {
          const n = Number(valInput.value);
          nextVal = Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : 0;
        } else if (kind === "list") {
          nextVal = valInput.value
            .split(",")
            .map(s => s.trim())
            .filter(s => s !== "");
        } else {
          nextVal = valInput.value;
        }
        const filtered = liveFields.filter(f => f.key !== key);
        filtered.push({ key, value: nextVal });
        applyFieldsUpdate(filtered, parsed.split.body, parsed.split.closeDelimiter);
      });

      form.append(keyInput, kindSelect, valInput, addBtn);
      fieldsContent.append(form);
    }
  }

  function syncToolbar(): void {
    retryLoadBtn.hidden = !loadFailed;
    reloadBtn.disabled = saving;
    confirmDiscardBtn.disabled = saving;
    cancelDiscardBtn.disabled = saving;
    saveAnywayBtn.disabled = saving;

    if (loading) {
      readOnlyBadge.hidden = true;
      saveBtn.hidden = true;
      saveBtn.disabled = true;
      lineEndingBtn.hidden = true;
      bomBtn.hidden = true;
      return;
    }

    if (loadFailed) {
      readOnlyBadge.hidden = true;
      saveBtn.hidden = true;
      saveBtn.disabled = true;
      lineEndingBtn.hidden = true;
      bomBtn.hidden = true;
      statusText.dataset.state = "error";
      statusText.textContent = "Unable to open file";
      return;
    }

    const dirty = isDirty();
    readOnlyBadge.hidden = canEdit;
    saveBtn.hidden = !canEdit;
    saveBtn.disabled = !canEdit || saving || !dirty;
    saveBtn.setAttribute("aria-busy", saving ? "true" : "false");

    if (loadedAtom !== null) {
      lineEndingBtn.hidden = false;
      lineEndingBtn.textContent = currentFormat.lineEnding === "\r\n" ? "CRLF" : "LF";
      lineEndingBtn.disabled = !canEdit || saving;
      const leLabel = currentFormat.lineEnding === "\r\n" ? "Line endings: CRLF" : "Line endings: LF";
      lineEndingBtn.setAttribute(
        "aria-label",
        canEdit ? `${leLabel} (click to switch to ${currentFormat.lineEnding === "\r\n" ? "LF" : "CRLF"})` : leLabel,
      );

      bomBtn.hidden = !currentFormat.hasBom && !loadedText.format.hasBom;
      bomBtn.textContent = currentFormat.hasBom ? "BOM" : "No BOM";
      bomBtn.disabled = !canEdit || saving;
      const bomLabel = currentFormat.hasBom ? "UTF-8 BOM present" : "No UTF-8 BOM";
      bomBtn.setAttribute(
        "aria-label",
        canEdit ? `${bomLabel} (click to ${currentFormat.hasBom ? "remove" : "restore"})` : bomLabel,
      );
    }

    if (saving) return;
    if (!canEdit) {
      statusText.dataset.state = "clean";
      statusText.textContent = loadedAtom ? "Markdown · Read only" : "Read only";
    } else if (dirty) {
      statusText.dataset.state = "dirty";
      statusText.textContent = "Unsaved changes";
    } else if (loadedAtom !== null) {
      statusText.dataset.state = "saved";
      statusText.textContent = "Saved";
    }
  }

  const editor = createMarkdownEditor({
    parent: editorHost,
    onChange(nextDisplay) {
      currentDisplay = nextDisplay;
      renderPreview();
      renderFields();
      syncToolbar();
    },
    onSaveShortcut() {
      void performSave(false);
    },
  });

  function applyAtom(atom: AtomRecord, editable: boolean): void {
    loading = false;
    loadFailed = false;
    clearWaitTimer();
    loadedAtom = atom;
    canEdit = editable;
    const raw = typeof atom.doc.text === "string" ? atom.doc.text : "";
    loadedText = detectTextFormat(raw);
    currentFormat = { ...loadedText.format };
    currentDisplay = loadedText.display;
    editor.setReadOnly(!canEdit);
    editor.setText(currentDisplay);
    if (!canEdit && !isDesktop()) {
      phoneMode = "preview";
    }
    renderPreview();
    renderFields();
    conflictBanner.hidden = true;
    hideConflictConfirm();
    closeLinkBar(false);
    setError(null);
    syncPanes();
    syncToolbar();
  }

  async function performSave(forceLatest: boolean): Promise<void> {
    if (disposed || saving || !canEdit || loadedAtom === null) return;
    if (!forceLatest && !isDirty()) return;

    saving = true;
    setError(null);
    syncToolbar();
    clearWaitTimer();
    waitTimer = setTimeout(() => {
      if (!disposed && saving) {
        statusText.dataset.state = "saving";
        statusText.textContent = "Saving…";
      }
    }, 100);

    try {
      let targetAtom = loadedAtom;
      if (forceLatest) {
        targetAtom = await client.fetchLatest();
        if (disposed) return;
      }
      const wireText = restoreWireText(currentDisplay, currentFormat, loadedText);
      const outcome = await client.save(targetAtom.doc, wireText, targetAtom.revision);
      if (disposed) return;

      clearWaitTimer();
      saving = false;

      if (outcome.kind === "ok") {
        loadedAtom = outcome.atom;
        const savedRaw = typeof outcome.atom.doc.text === "string" ? outcome.atom.doc.text : wireText;
        loadedText = detectTextFormat(savedRaw);
        currentFormat = { ...loadedText.format };
        currentDisplay = loadedText.display;
        if (editor.getText() !== currentDisplay) editor.setText(currentDisplay);
        renderPreview();
        renderFields();
        conflictBanner.hidden = true;
        hideConflictConfirm();
        setError(null);
        syncToolbar();
        return;
      }

      if (outcome.kind === "conflict") {
        hideConflictConfirm();
        conflictBanner.hidden = false;
        syncToolbar();
        return;
      }

      if (outcome.kind === "too_large") {
        setError("This file is too large to save (1 MiB inline text limit).");
        syncToolbar();
        return;
      }

      if (outcome.kind === "denied") {
        canEdit = false;
        editor.setReadOnly(true);
        setError("You don't have permission to edit this file.");
        renderFields();
        syncToolbar();
        return;
      }

      if (outcome.kind === "schema_invalid") {
        const where = outcome.path ? ` at ${outcome.path}` : "";
        const why = outcome.rule ? `: ${outcome.rule}` : "";
        setError(`Schema check failed${where}${why}.`);
        syncToolbar();
        return;
      }

      setError(outcome.message);
      syncToolbar();
    } catch (err) {
      if (disposed) return;
      clearWaitTimer();
      saving = false;
      setError(err instanceof Error ? err.message : "Could not save file.");
      syncToolbar();
    }
  }

  writeTab.addEventListener("click", () => switchMode("write"));
  previewTab.addEventListener("click", () => switchMode("preview"));
  fieldsTab.addEventListener("click", () => switchMode("fields"));

  linkCopyBtn.addEventListener("click", () => {
    void copyCurrentLink();
  });
  linkCloseBtn.addEventListener("click", () => {
    closeLinkBar(true);
  });
  linkUrlInput.addEventListener("focus", () => {
    linkUrlInput.select();
  });
  linkBar.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLinkBar(true);
    }
  });

  previewContent.addEventListener("click", event => {
    const targetEl = event.target instanceof Element ? event.target : null;
    const link = targetEl?.closest("a[href]") as HTMLAnchorElement | null;
    if (link === null || !previewContent.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      let rawFrag = href.slice(1);
      try {
        rawFrag = decodeURIComponent(rawFrag);
      } catch {}
      const wantedId = rawFrag.startsWith(HEADING_ID_PREFIX)
        ? rawFrag
        : `${HEADING_ID_PREFIX}${slugifyHeading(rawFrag)}`;
      let headingTarget: HTMLElement | null = null;
      for (const h of previewContent.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
        if (h.id === wantedId) {
          headingTarget = h as HTMLElement;
          break;
        }
      }
      if (headingTarget === null) {
        showMissingSectionBar(link);
        return;
      }
      closeLinkBar(false);
      headingTarget.tabIndex = -1;
      const reduced = Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
      headingTarget.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      headingTarget.focus({ preventScroll: true });
      return;
    }
    showExternalLinkBar(href, link);
  });

  modeTabs.addEventListener("keydown", event => {
    const visibleTabs: Array<{ mode: ViewMode; el: HTMLButtonElement }> = isDesktop()
      ? [
          { mode: "preview", el: previewTab },
          { mode: "fields", el: fieldsTab },
        ]
      : [
          { mode: "write", el: writeTab },
          { mode: "preview", el: previewTab },
          { mode: "fields", el: fieldsTab },
        ];
    const currentIdx = visibleTabs.findIndex(t => t.el === doc.activeElement);
    if (currentIdx < 0) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (currentIdx + 1) % visibleTabs.length;
    else if (event.key === "ArrowLeft") nextIdx = (currentIdx - 1 + visibleTabs.length) % visibleTabs.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = visibleTabs.length - 1;
    if (nextIdx < 0) return;
    event.preventDefault();
    const target = visibleTabs[nextIdx]!;
    switchMode(target.mode);
    target.el.focus();
  });

  saveBtn.addEventListener("click", () => {
    void performSave(false);
  });

  saveAnywayBtn.addEventListener("click", () => {
    void performSave(true);
  });

  reloadBtn.addEventListener("click", async () => {
    if (saving) return;
    if (isDirty()) {
      conflictMsg.textContent = "Discard your unsaved changes and load the latest version?";
      reloadBtn.hidden = true;
      saveAnywayBtn.hidden = true;
      confirmDiscardBtn.hidden = false;
      cancelDiscardBtn.hidden = false;
      confirmDiscardBtn.focus();
      return;
    }
    try {
      const latest = await client.fetchLatest();
      if (!disposed) applyAtom(latest, canEdit);
    } catch (err) {
      if (!disposed) setError(err instanceof Error ? err.message : "Could not reload file.");
    }
  });

  confirmDiscardBtn.addEventListener("click", async () => {
    if (saving) return;
    try {
      const latest = await client.fetchLatest();
      if (!disposed) {
        applyAtom(latest, canEdit);
        editor.focus();
      }
    } catch (err) {
      if (!disposed) setError(err instanceof Error ? err.message : "Could not reload file.");
    }
  });

  cancelDiscardBtn.addEventListener("click", () => {
    hideConflictConfirm();
    reloadBtn.focus();
  });

  lineEndingBtn.addEventListener("click", () => {
    if (!canEdit || saving) return;
    currentFormat = { ...currentFormat, lineEnding: currentFormat.lineEnding === "\r\n" ? "\n" : "\r\n" };
    syncToolbar();
  });

  bomBtn.addEventListener("click", () => {
    if (!canEdit || saving) return;
    currentFormat = { ...currentFormat, hasBom: !currentFormat.hasBom };
    syncToolbar();
  });

  function loadInitial(): void {
    loading = true;
    loadFailed = false;
    setError(null);
    editor.setReadOnly(true);
    statusText.textContent = "";
    syncToolbar();
    clearWaitTimer();
    waitTimer = setTimeout(() => {
      if (!disposed && loading) {
        statusText.dataset.state = "loading";
        statusText.textContent = "Loading…";
      }
    }, 100);

    void client
      .load()
      .then(({ atom, canEdit: editable }) => {
        if (disposed) return;
        applyAtom(atom, editable);
      })
      .catch(err => {
        if (disposed) return;
        clearWaitTimer();
        loading = false;
        loadFailed = true;
        setError(err instanceof Error ? err.message : "Could not load file.");
        editor.setReadOnly(true);
        syncToolbar();
      });
  }

  retryLoadBtn.addEventListener("click", () => {
    if (!loading) loadInitial();
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (canEdit && !saving && isDirty()) {
        void performSave(false);
      }
    }
  };
  win?.addEventListener("keydown", onKeyDown);

  const mq = win && typeof win.matchMedia === "function" ? win.matchMedia("(min-width: 43.75em)") : null;
  const onMqChange = () => syncPanes();
  mq?.addEventListener("change", onMqChange);

  syncPanes();
  loadInitial();

  return {
    dispose() {
      disposed = true;
      clearWaitTimer();
      win?.removeEventListener("keydown", onKeyDown);
      mq?.removeEventListener("change", onMqChange);
      editor.destroy();
    },
  };
}

export function createApp({ container }: { container: HTMLElement }) {
  return {
    run(props: AppRunProps) {
      return createMarkdownApp(container, props);
    },
  };
}

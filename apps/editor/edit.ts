// FL13, FL15, FL16, #297: lazy-loaded CodeMirror 6 editor for `@avioos/editor`.
// Supports `atom.file`, `atom.file.text`, `atom.file.markdown`, `atom.file.json`, and `atom.file.yaml`
// with lazy per-type language chunks, explicit Save (`Mod-s`) + Discard, serialized 1-at-a-time
// drafts (300 ms <= 256 KiB, 2 s > 256 KiB, plain-language note > 1 MiB), ordinary blur fetch
// (supporting 300 KiB+ drafts within the 1 s retiring window) + <= 48 KiB keepalive on pagehide,
// `base` sha256 conflict detection + smart 412 auto-retry on metadata-only changes, byte-exact
// CRLF/BOM preservation, Markdown Write/Preview/Fields (DOMPurify 4-layer XSS defense), and
// JSON/YAML Edit/Tree.

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  detectTextFormat,
  fileKindForType,
  restoreWireText,
  utf8ByteLength,
  type AtomRecord,
  type DraftRecord,
  type EditorClient,
  type EditorFileKind,
  type ParsedLoadedText,
  type TextFormat,
} from "./io";
import { makeBannerIcon } from "./theme";

const DRAFT_DEBOUNCE_SMALL_MS = 300;
const DRAFT_DEBOUNCE_LARGE_MS = 2_000;
const DRAFT_RETRY_DELAYS_MS = [1_500, 4_000, 10_000, 15_000] as const;
const DRAFT_LARGE_THRESHOLD_BYTES = 256 * 1024;
const DRAFT_MAX_BYTES = 1024 * 1024;
/** Safe margin under browsers' 64 KiB total `keepalive` request limit. */
const KEEPALIVE_MAX_BODY_BYTES = 48 * 1024;

type MdViewMode = "write" | "preview" | "fields";

const editorHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--tok-key)", fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--muted)" },
  { tag: tags.link, color: "var(--accent-ink)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--accent-ink)" },
  { tag: tags.monospace, color: "var(--tok-str)", fontFamily: "var(--font-mono)" },
  { tag: tags.quote, color: "var(--muted)", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "var(--muted)" },
  { tag: tags.meta, color: "var(--tok-comment)" },
  { tag: tags.comment, color: "var(--tok-comment)" },
  { tag: tags.propertyName, color: "var(--tok-key)" },
  { tag: tags.string, color: "var(--tok-str)" },
  { tag: tags.number, color: "var(--tok-num)" },
  { tag: tags.bool, color: "var(--tok-bool)" },
  { tag: tags.null, color: "var(--tok-null)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--tok-key)" },
  { tag: tags.punctuation, color: "var(--tok-punct)" },
]);

const editorTheme = EditorView.theme({
  "&": {
    flex: "1 1 auto",
    minHeight: "0",
    height: "100%",
    backgroundColor: "var(--bg)",
    color: "var(--ink)",
    fontFamily: "var(--font-mono)",
    fontSize: "1.0625rem",
  },
  // UX4: suppress default browser/CM focus box on programmatic `.focus()` and touch taps;
  // keyboard Tab arrival shows the inset accent ring via `[data-kb-focus="true"]` below.
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-content:focus, .cm-content:focus-visible": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
    padding: "0.75rem 0",
  },
  ".cm-content": {
    padding: "0 1rem",
    caretColor: "var(--accent)",
    minHeight: "100%",
  },
  ".cm-gutters": {
    backgroundColor: "var(--surface)",
    color: "var(--muted)",
    borderRight: "1px solid var(--border)",
    fontSize: "0.875rem",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--surface-2)",
    color: "var(--ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--surface) 65%, transparent)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "var(--sel) !important",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  ".cm-placeholder": {
    color: "var(--muted)",
  },
});

const EDIT_RESPONSIVE_CSS = `
.md-editor-host .cm-editor.cm-focused[data-kb-focus="true"],
.md-editor-host .cm-editor:focus-within[data-kb-focus="true"],
.editor-pane .cm-editor.cm-focused[data-kb-focus="true"],
.editor-pane .cm-editor:focus-within[data-kb-focus="true"] {
  outline: var(--focus-ring) solid var(--focus);
  outline-offset: calc(-1 * var(--focus-ring));
}

@media (hover: hover) and (pointer: fine) {
  .md-editor-host .cm-editor,
  .editor-pane .cm-editor {
    font-size: 0.9375rem;
  }
}
`;

function ensureEditStyles(doc: Document): void {
  if (doc.getElementById("atom-editor-cm-styles")) return;
  const style = doc.createElement("style");
  style.id = "atom-editor-cm-styles";
  style.textContent = EDIT_RESPONSIVE_CSS;
  doc.head.append(style);
}

function kindPlaceholder(kind: EditorFileKind): string {
  if (kind === "markdown") return "Write Markdown…";
  if (kind === "json") return "Write JSON…";
  if (kind === "yaml") return "Write YAML…";
  return "Write text…";
}

function kindAriaLabel(kind: EditorFileKind): string {
  if (kind === "markdown") return "Markdown editor";
  if (kind === "json") return "JSON editor";
  if (kind === "yaml") return "YAML editor";
  return "Text editor";
}

async function loadKindLanguage(kind: EditorFileKind): Promise<Extension[]> {
  if (kind === "markdown") {
    const mod = await import("./lang-markdown");
    return [mod.loadLanguage()];
  }
  if (kind === "json") {
    const mod = await import("./lang-json");
    return [mod.loadLanguage()];
  }
  if (kind === "yaml") {
    const mod = await import("./lang-yaml");
    return [mod.loadLanguage()];
  }
  return [];
}

function shaOfAtom(atom: AtomRecord): string | null {
  return typeof atom.doc.sha256 === "string" && atom.doc.sha256.length > 0 ? atom.doc.sha256 : null;
}

export async function mountEditor(opts: {
  container: HTMLElement;
  client: EditorClient;
  atom: AtomRecord;
  initialDraft: DraftRecord | null;
  canEdit: boolean;
  draftsEnabled?: boolean;
  initialCaret?: "end";
  parentOrigin?: string | null;
}): Promise<{ dispose(): void }> {
  const { container, client } = opts;
  const draftsEnabled = opts.draftsEnabled !== false;
  const parentOrigin = opts.parentOrigin ?? null;
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  ensureEditStyles(doc);
  const kind = fileKindForType(opts.atom.type);

  // Lazily load only the language and companion modules needed for this exact file kind.
  const loadEditChunk = <T>(loader: () => Promise<T>): Promise<T> =>
    loader().catch(err => {
      if (parentOrigin !== null) {
        try {
          win?.parent?.postMessage({ atom: "chunk-failed" }, parentOrigin);
        } catch {
          // ignore cross-frame post failure
        }
      }
      throw err;
    });
  const [langExts, mdMods, structuredMod] = await Promise.all([
    loadEditChunk(() => loadKindLanguage(kind)),
    kind === "markdown"
      ? loadEditChunk(() => Promise.all([import("./sanitize"), import("./frontmatter"), import("./styles")])).then(([san, fm, sty]) => {
          sty.ensureMarkdownStyles(doc);
          return { san, fm };
        })
      : Promise.resolve(null),
    kind === "json" || kind === "yaml" ? loadEditChunk(() => import("./structured")) : Promise.resolve(null),
  ]);

  const mdRenderer = mdMods !== null && win !== null ? mdMods.san.createMarkdownRenderer(win) : null;

  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";
  root.dataset.mode = opts.canEdit ? "edit" : "read";
  root.dataset.fileKind = kind;

  const toolbar = doc.createElement("header");
  toolbar.className = "toolbar";

  const leftGroup = doc.createElement("div");
  leftGroup.className = "toolbar-group toolbar-meta";

  const statusText = doc.createElement("span");
  statusText.className = "status-text";
  statusText.setAttribute("role", "status");
  statusText.setAttribute("aria-live", "polite");
  statusText.textContent = "";

  const lineEndingPill = doc.createElement("span");
  lineEndingPill.className = "pill";
  lineEndingPill.dataset.role = "line-ending";
  lineEndingPill.textContent = "Mixed line endings";
  lineEndingPill.title = "Mixed line endings (LF and CRLF)";
  lineEndingPill.hidden = true;

  const bomPill = doc.createElement("span");
  bomPill.className = "pill";
  bomPill.dataset.role = "bom";
  bomPill.textContent = "BOM";
  bomPill.title = "UTF-8 byte order mark";
  bomPill.hidden = true;

  leftGroup.append(statusText, lineEndingPill, bomPill);

  const rightGroup = doc.createElement("div");
  rightGroup.className = "toolbar-group toolbar-right";

  const modeTabsHost = doc.createElement("div");
  modeTabsHost.className = "toolbar-group toolbar-tabs";

  const discardBtn = doc.createElement("button");
  discardBtn.type = "button";
  discardBtn.className = "btn toolbar-discard";
  discardBtn.dataset.role = "discard";
  discardBtn.textContent = "Discard";
  discardBtn.disabled = true;

  const moreWrap = doc.createElement("div");
  moreWrap.className = "menu-wrap";

  const moreBtn = doc.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "btn menu-btn";
  moreBtn.dataset.role = "more-menu";
  moreBtn.setAttribute("aria-label", "More options");
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", "false");
  const moreSvg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  moreSvg.setAttribute("viewBox", "0 0 24 24");
  moreSvg.setAttribute("fill", "none");
  moreSvg.setAttribute("stroke", "currentColor");
  moreSvg.setAttribute("stroke-width", "3");
  moreSvg.setAttribute("stroke-linecap", "round");
  moreSvg.setAttribute("stroke-linejoin", "round");
  moreSvg.setAttribute("aria-hidden", "true");
  const morePath = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  morePath.setAttribute("d", "M6 12h.01M12 12h.01M18 12h.01");
  moreSvg.append(morePath);
  moreBtn.append(moreSvg);

  const morePopover = doc.createElement("div");
  morePopover.className = "menu-popover";
  morePopover.dataset.role = "more-popover";
  morePopover.setAttribute("role", "menu");
  morePopover.hidden = true;

  const menuStatus = doc.createElement("div");
  menuStatus.className = "menu-status";
  menuStatus.dataset.role = "menu-status";
  menuStatus.textContent = "";

  const menuLineEndingBtn = doc.createElement("button");
  menuLineEndingBtn.type = "button";
  menuLineEndingBtn.className = "menu-item";
  menuLineEndingBtn.setAttribute("role", "menuitem");
  menuLineEndingBtn.dataset.role = "menu-line-ending";

  const menuBomBtn = doc.createElement("button");
  menuBomBtn.type = "button";
  menuBomBtn.className = "menu-item";
  menuBomBtn.setAttribute("role", "menuitem");
  menuBomBtn.dataset.role = "menu-bom";
  menuBomBtn.hidden = true;

  const menuDiscardBtn = doc.createElement("button");
  menuDiscardBtn.type = "button";
  menuDiscardBtn.className = "menu-item menu-item-danger menu-item-phone";
  menuDiscardBtn.setAttribute("role", "menuitem");
  menuDiscardBtn.dataset.role = "menu-discard";
  menuDiscardBtn.textContent = "Discard draft";
  menuDiscardBtn.disabled = true;

  morePopover.append(menuStatus, menuLineEndingBtn, menuBomBtn, menuDiscardBtn);
  moreWrap.append(moreBtn, morePopover);

  const saveBtn = doc.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.dataset.role = "save";
  saveBtn.textContent = "Save";
  saveBtn.disabled = true;

  const actionsPair = doc.createElement("div");
  actionsPair.className = "toolbar-group";
  actionsPair.style.flexWrap = "nowrap";
  actionsPair.append(discardBtn, moreWrap, saveBtn);

  rightGroup.append(modeTabsHost, actionsPair);
  toolbar.append(leftGroup, rightGroup);

  // Conflict banner (`412 atom.changed` or reopened draft whose base changed)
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
  conflictBanner.append(makeBannerIcon(doc, "warn"), conflictMsg, conflictActions);

  // Draft warning banner (> 1 MiB too large for draft, or 409 draft.full)
  const draftBanner = doc.createElement("div");
  draftBanner.className = "banner banner-warn";
  draftBanner.dataset.role = "draft-banner";
  draftBanner.setAttribute("role", "status");
  draftBanner.hidden = true;
  const draftBannerMsg = doc.createElement("span");
  draftBanner.append(makeBannerIcon(doc, "warn"), draftBannerMsg);

  // Error banner (`file.schema_invalid`, `file.too_large`, permission denied, save failure)
  const errorBanner = doc.createElement("div");
  errorBanner.className = "banner banner-error";
  errorBanner.dataset.role = "error-banner";
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;
  const errorMsg = doc.createElement("span");
  errorBanner.append(makeBannerIcon(doc, "error"), errorMsg);

  // Derived parse_error / frontmatter_error banner (never blocks saving)
  const diagBanner = doc.createElement("div");
  diagBanner.className = "banner banner-warn";
  diagBanner.dataset.role = kind === "markdown" ? "frontmatter-banner" : "parse-banner";
  diagBanner.setAttribute("role", "status");
  diagBanner.hidden = true;
  const diagMsg = doc.createElement("span");
  diagBanner.append(makeBannerIcon(doc, "warn"), diagMsg);

  // Workspace
  const workspace = doc.createElement("main");
  workspace.className = kind === "markdown" ? "md-workspace" : kind === "json" || kind === "yaml" ? "workspace workspace-split" : "workspace";

  const writePane = doc.createElement("section");
  writePane.className = kind === "markdown" ? "pane md-pane-write" : "pane pane-edit";
  if (kind === "markdown") writePane.id = "md-pane-write";
  else if (kind === "json" || kind === "yaml") {
    writePane.id = `avioos-pane-edit-${kind}`;
    writePane.dataset.role = "pane-edit";
  }

  const editorHost = doc.createElement("div");
  editorHost.className = "md-editor-host";
  writePane.append(editorHost);
  workspace.append(writePane);

  // Markdown companion panes (Preview + Fields)
  let writeTab: HTMLButtonElement | null = null;
  let previewTab: HTMLButtonElement | null = null;
  let fieldsTab: HTMLButtonElement | null = null;
  let previewPane: HTMLElement | null = null;
  let previewContent: HTMLElement | null = null;
  let fieldsPane: HTMLElement | null = null;
  let fieldsContent: HTMLElement | null = null;
  let linkBar: HTMLElement | null = null;
  let linkPrompt: HTMLElement | null = null;
  let linkUrlInput: HTMLInputElement | null = null;
  let linkCopyBtn: HTMLButtonElement | null = null;
  let linkCloseBtn: HTMLButtonElement | null = null;

  // JSON/YAML companion pane (Tree)
  let structEditTab: HTMLButtonElement | null = null;
  let structTreeTab: HTMLButtonElement | null = null;
  let treePane: HTMLElement | null = null;

  if (kind === "markdown") {
    const modeTabs = doc.createElement("div");
    modeTabs.className = "mode-tabs";
    modeTabs.setAttribute("role", "tablist");
    modeTabs.setAttribute("aria-label", "Markdown view");

    const makeTab = (id: MdViewMode, label: string, panelId: string, extraClass?: string): HTMLButtonElement => {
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

    writeTab = makeTab("write", "Write", "md-pane-write", "md-tab-write");
    previewTab = makeTab("preview", "Preview", "md-pane-preview");
    fieldsTab = makeTab("fields", "Properties", "md-pane-fields");
    modeTabs.append(writeTab, previewTab, fieldsTab);
    modeTabsHost.append(modeTabs);

    previewPane = doc.createElement("section");
    previewPane.id = "md-pane-preview";
    previewPane.className = "pane md-pane-right";
    previewPane.dataset.pane = "preview";
    previewPane.setAttribute("role", "tabpanel");
    previewPane.setAttribute("aria-labelledby", "md-tab-preview");

    linkBar = doc.createElement("div");
    linkBar.className = "md-link-bar";
    linkBar.dataset.role = "link-bar";
    linkBar.setAttribute("role", "region");
    linkBar.setAttribute("aria-label", "Link address");
    linkBar.hidden = true;

    linkPrompt = doc.createElement("span");
    linkPrompt.className = "md-link-prompt";
    linkPrompt.dataset.role = "link-prompt";

    linkUrlInput = doc.createElement("input");
    linkUrlInput.type = "text";
    linkUrlInput.readOnly = true;
    linkUrlInput.className = "md-field-input md-link-url";
    linkUrlInput.dataset.role = "link-url";
    linkUrlInput.setAttribute("aria-label", "Link address");

    const linkActions = doc.createElement("div");
    linkActions.className = "banner-actions";
    linkCopyBtn = doc.createElement("button");
    linkCopyBtn.type = "button";
    linkCopyBtn.className = "btn btn-primary";
    linkCopyBtn.dataset.role = "link-copy";
    linkCopyBtn.textContent = "Copy";
    linkCloseBtn = doc.createElement("button");
    linkCloseBtn.type = "button";
    linkCloseBtn.className = "btn";
    linkCloseBtn.dataset.role = "link-close";
    linkCloseBtn.textContent = "Close";
    linkActions.append(linkCopyBtn, linkCloseBtn);
    linkBar.append(linkPrompt, linkUrlInput, linkActions);

    previewContent = doc.createElement("article");
    previewContent.className = "md-preview";
    previewContent.dataset.role = "preview-content";
    previewPane.append(linkBar, previewContent);

    fieldsPane = doc.createElement("section");
    fieldsPane.id = "md-pane-fields";
    fieldsPane.className = "pane md-pane-right md-pane-hidden";
    fieldsPane.dataset.pane = "fields";
    fieldsPane.setAttribute("role", "tabpanel");
    fieldsPane.setAttribute("aria-labelledby", "md-tab-fields");
    fieldsContent = doc.createElement("div");
    fieldsContent.className = "md-fields";
    fieldsContent.dataset.role = "fields-content";
    fieldsPane.append(fieldsContent);

    workspace.append(previewPane, fieldsPane);

    modeTabs.addEventListener("keydown", event => {
      const visibleTabs: Array<{ mode: MdViewMode; el: HTMLButtonElement }> = isDesktop()
        ? [
            { mode: "preview", el: previewTab! },
            { mode: "fields", el: fieldsTab! },
          ]
        : [
            { mode: "write", el: writeTab! },
            { mode: "preview", el: previewTab! },
            { mode: "fields", el: fieldsTab! },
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
      switchMdMode(target.mode);
      target.el.focus();
    });
  } else if (kind === "json" || kind === "yaml") {
    const tabs = doc.createElement("div");
    tabs.className = "mode-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "View mode");

    const editTabId = `avioos-tab-edit-${kind}`;
    const treeTabId = `avioos-tab-tree-${kind}`;
    const editPaneId = `avioos-pane-edit-${kind}`;
    const treePaneId = `avioos-pane-tree-${kind}`;

    writePane.setAttribute("role", "tabpanel");
    writePane.setAttribute("aria-labelledby", editTabId);

    structEditTab = doc.createElement("button");
    structEditTab.type = "button";
    structEditTab.id = editTabId;
    structEditTab.className = "mode-tab";
    structEditTab.dataset.role = "tab-edit";
    structEditTab.setAttribute("role", "tab");
    structEditTab.setAttribute("aria-selected", "true");
    structEditTab.setAttribute("aria-controls", editPaneId);
    structEditTab.tabIndex = 0;
    structEditTab.textContent = "Edit";

    structTreeTab = doc.createElement("button");
    structTreeTab.type = "button";
    structTreeTab.id = treeTabId;
    structTreeTab.className = "mode-tab";
    structTreeTab.dataset.role = "tab-tree";
    structTreeTab.setAttribute("role", "tab");
    structTreeTab.setAttribute("aria-selected", "false");
    structTreeTab.setAttribute("aria-controls", treePaneId);
    structTreeTab.tabIndex = -1;
    structTreeTab.textContent = "Tree";

    tabs.append(structEditTab, structTreeTab);
    modeTabsHost.append(tabs);

    treePane = doc.createElement("section");
    treePane.id = treePaneId;
    treePane.className = "pane pane-tree tree-pane pane-inactive";
    treePane.dataset.role = "pane-tree";
    treePane.setAttribute("role", "tabpanel");
    treePane.setAttribute("aria-labelledby", treeTabId);
    workspace.append(treePane);

    const setStructMode = (m: "edit" | "tree") => {
      const isEdit = m === "edit";
      structEditTab!.setAttribute("aria-selected", isEdit ? "true" : "false");
      structTreeTab!.setAttribute("aria-selected", isEdit ? "false" : "true");
      structEditTab!.tabIndex = isEdit ? 0 : -1;
      structTreeTab!.tabIndex = isEdit ? -1 : 0;
      writePane.classList.toggle("pane-inactive", !isEdit);
      treePane!.classList.toggle("pane-inactive", isEdit);
    };
    structEditTab.addEventListener("click", () => setStructMode("edit"));
    structTreeTab.addEventListener("click", () => setStructMode("tree"));
    tabs.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const nextMode =
          event.key === "Home"
            ? "edit"
            : event.key === "End"
              ? "tree"
              : structEditTab!.getAttribute("aria-selected") === "true"
                ? "tree"
                : "edit";
        setStructMode(nextMode);
        (nextMode === "edit" ? structEditTab! : structTreeTab!).focus();
      }
    });
  }

  root.append(toolbar, conflictBanner, draftBanner, errorBanner, diagBanner, workspace);
  container.append(root);

  let disposed = false;
  let loadedAtom: AtomRecord = opts.atom;
  let loadedText: ParsedLoadedText = detectTextFormat(typeof opts.atom.doc.text === "string" ? opts.atom.doc.text : "");
  let currentFormat: TextFormat = { ...loadedText.format };
  let currentDisplay = loadedText.display;
  let baseSha: string | null = shaOfAtom(opts.atom);
  let draftRevision: number = opts.atom.revision;
  let draftBase: string | null = baseSha;
  let hasUnresolvedConflict = false;
  let canEdit = opts.canEdit;
  let saving = false;
  let savedInSession = false;
  let editedDuringSave = false;
  let discarding = false;
  let hasServerDraft = false;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let phoneMode: MdViewMode = "write";
  let desktopRight: "preview" | "fields" = "preview";
  let lastClickedLink: HTMLAnchorElement | null = null;
  let currentLinkUrl = "";

  // FL15: serialized 1-at-a-time draft writer state (supports both PUT and DELETE in order).
  type PendingDraftOp =
    | { kind: "put"; text: string; revision: number; base: string | null; keepalive?: boolean }
    | { kind: "delete"; keepalive?: boolean };
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let draftRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let draftRetryAttempt = 0;
  let draftInFlight: Promise<void> | null = null;
  let pendingDraftOp: PendingDraftOp | null = null;
  let draftEpoch = 0;
  let lastFlushedKey: string | null = null;

  function isDesktop(): boolean {
    return win !== null && typeof win.matchMedia === "function" && win.matchMedia("(min-width: 43.75em)").matches;
  }

  function isDirty(): boolean {
    return (
      currentDisplay !== loadedText.display ||
      currentFormat.hasBom !== loadedText.format.hasBom ||
      currentFormat.lineEnding !== loadedText.format.lineEnding
    );
  }

  function currentWireText(): string {
    return restoreWireText(currentDisplay, currentFormat, loadedText);
  }

  function draftKeyFor(wire: string): string {
    const rev = hasUnresolvedConflict ? draftRevision : loadedAtom.revision;
    const base = hasUnresolvedConflict ? draftBase : baseSha;
    return `${rev}:${base ?? ""}:${wire}`;
  }

  function isCurrentTextDrafted(): boolean {
    return draftsEnabled && hasServerDraft && lastFlushedKey !== null && lastFlushedKey === draftKeyFor(currentWireText());
  }

  function clearWaitTimer(): void {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function clearDraftTimer(): void {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
  }

  function clearDraftRetryTimer(): void {
    if (draftRetryTimer !== null) {
      clearTimeout(draftRetryTimer);
      draftRetryTimer = null;
    }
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

  function setDraftNotice(message: string | null): void {
    if (message === null) {
      draftBanner.hidden = true;
      draftBannerMsg.textContent = "";
    } else {
      draftBannerMsg.textContent = message;
      draftBanner.hidden = false;
    }
  }

  function setDiag(message: string | null): void {
    if (message === null || message.trim() === "") {
      diagBanner.hidden = true;
      diagMsg.textContent = "";
    } else {
      const prefix = kind === "markdown" ? "Properties note: " : "Parse note: ";
      diagMsg.textContent = `${prefix}${message}`;
      diagBanner.hidden = false;
    }
  }

  function hideConflictConfirm(msg = "This file changed elsewhere since you opened it."): void {
    conflictMsg.textContent = msg;
    reloadBtn.hidden = false;
    saveAnywayBtn.hidden = false;
    confirmDiscardBtn.hidden = true;
    cancelDiscardBtn.hidden = true;
  }

  // ---- FL15 serialized draft queue ----

  function scheduleDraftRetry(): void {
    clearDraftRetryTimer();
    if (disposed || !draftsEnabled || !canEdit || discarding) return;
    if (!isDirty() && !hasServerDraft) return;
    const delay = DRAFT_RETRY_DELAYS_MS[Math.min(draftRetryAttempt, DRAFT_RETRY_DELAYS_MS.length - 1)]!;
    draftRetryAttempt++;
    draftRetryTimer = setTimeout(() => {
      draftRetryTimer = null;
      if (disposed || !canEdit || discarding) return;
      if (isDirty()) enqueueDraft(false);
      else if (hasServerDraft) enqueueDraftDelete(false);
    }, delay);
  }

  function startDraftLoop(): void {
    if (draftInFlight !== null || pendingDraftOp === null) return;
    const myEpoch = draftEpoch;
    const item = pendingDraftOp;
    pendingDraftOp = null;
    const run = (async () => {
      if (item.kind === "delete") {
        const ok = await client.deleteDraft(item.keepalive ? { keepalive: true } : undefined);
        if (disposed || myEpoch !== draftEpoch) return;
        if (ok) {
          draftRetryAttempt = 0;
          clearDraftRetryTimer();
          hasServerDraft = false;
          lastFlushedKey = null;
          setDraftNotice(null);
          syncToolbar();
        } else {
          syncToolbar();
          scheduleDraftRetry();
        }
        return;
      }
      const outcome = await client.putDraft(
        { text: item.text, revision: item.revision, base: item.base },
        item.keepalive ? { keepalive: true } : undefined,
      );
      if (disposed || myEpoch !== draftEpoch) return;
      if (outcome.kind === "ok") {
        draftRetryAttempt = 0;
        clearDraftRetryTimer();
        hasServerDraft = true;
        lastFlushedKey = `${item.revision}:${item.base ?? ""}:${item.text}`;
        setDraftNotice(null);
        syncToolbar();
      } else if (outcome.kind === "full") {
        const parts: string[] = [];
        if (outcome.in_bin > 0) parts.push(`${outcome.in_bin} in the Bin`);
        if (outcome.unreadable > 0) parts.push(`${outcome.unreadable} on files you can no longer read`);
        const extra = parts.length > 0 ? ` (${parts.join(", ")})` : "";
        setDraftNotice(`Draft limit reached (50 drafts${extra}). Save still works.`);
        syncToolbar();
      } else if (outcome.kind === "too_large") {
        setDraftNotice("This file is too large to keep a draft. Save still works.");
        syncToolbar();
      } else if (outcome.kind === "error") {
        // Transient failure: keep status truthful ("Unsaved changes") and retry automatically.
        syncToolbar();
        scheduleDraftRetry();
      } else {
        syncToolbar();
      }
    })().finally(() => {
      draftInFlight = null;
      if (!disposed && pendingDraftOp !== null) {
        startDraftLoop();
      }
    });
    draftInFlight = run;
  }

  function enqueueDraftDelete(keepalive = false): void {
    if (disposed || !draftsEnabled || !canEdit || discarding) return;
    clearDraftRetryTimer();
    pendingDraftOp = { kind: "delete", keepalive };
    startDraftLoop();
  }

  function enqueueDraft(keepalive = false): void {
    if (disposed || !draftsEnabled || !canEdit || discarding || !isDirty()) return;
    const wire = currentWireText();
    const bytes = utf8ByteLength(wire);
    if (bytes > DRAFT_MAX_BYTES) {
      setDraftNotice("This file is too large to keep a draft. Save still works.");
      return;
    }
    setDraftNotice(null);
    // Preserve the original conflicting `(revision, base)` until the conflict is explicitly resolved.
    const rev = hasUnresolvedConflict ? draftRevision : loadedAtom.revision;
    const base = hasUnresolvedConflict ? draftBase : baseSha;
    const key = `${rev}:${base ?? ""}:${wire}`;
    if (lastFlushedKey === key && pendingDraftOp === null) return;
    const payload = { text: wire, revision: rev, base };
    // FL15: use `keepalive` only on real pagehide and only when serialized JSON fits safely under 64 KiB.
    let useKeepalive = false;
    if (keepalive) {
      const bodyBytes = utf8ByteLength(JSON.stringify(payload));
      useKeepalive = bodyBytes <= KEEPALIVE_MAX_BODY_BYTES;
    }
    clearDraftRetryTimer();
    pendingDraftOp = { kind: "put", ...payload, keepalive: useKeepalive };
    startDraftLoop();
  }

  function scheduleDraft(): void {
    clearDraftTimer();
    clearDraftRetryTimer();
    draftRetryAttempt = 0;
    if (disposed || !draftsEnabled || !canEdit || discarding) return;
    if (!isDirty()) {
      setDraftNotice(null);
      // FL15: undoing back to the exact saved text removes the server draft in the same serialized queue.
      if (hasServerDraft || lastFlushedKey !== null) {
        draftTimer = setTimeout(() => {
          draftTimer = null;
          if (!isDirty() && (hasServerDraft || lastFlushedKey !== null)) {
            enqueueDraftDelete(false);
          }
        }, DRAFT_DEBOUNCE_SMALL_MS);
      }
      return;
    }
    const wire = currentWireText();
    const bytes = utf8ByteLength(wire);
    if (bytes > DRAFT_MAX_BYTES) {
      pendingDraftOp = null;
      setDraftNotice("This file is too large to keep a draft. Save still works.");
      return;
    }
    setDraftNotice(null);
    // FL15: 300 ms <= 256 KiB; 2 s for 256 KiB..1 MiB.
    const delay = bytes > DRAFT_LARGE_THRESHOLD_BYTES ? DRAFT_DEBOUNCE_LARGE_MS : DRAFT_DEBOUNCE_SMALL_MS;
    draftTimer = setTimeout(() => {
      draftTimer = null;
      enqueueDraft(false);
    }, delay);
  }

  function flushDraftNow(mode: "blur" | "unload"): void {
    clearDraftTimer();
    clearDraftRetryTimer();
    if (disposed || !draftsEnabled || !canEdit || discarding) return;
    if (mode === "unload") {
      // FL15: during real pagehide/unload the event loop terminates immediately, so fire directly
      // without waiting behind any earlier `draftInFlight` promise.
      if (isDirty()) {
        const wire = currentWireText();
        if (utf8ByteLength(wire) > DRAFT_MAX_BYTES) return;
        const rev = hasUnresolvedConflict ? draftRevision : loadedAtom.revision;
        const base = hasUnresolvedConflict ? draftBase : baseSha;
        const key = `${rev}:${base ?? ""}:${wire}`;
        if (lastFlushedKey === key && pendingDraftOp === null) return;
        const payload = { text: wire, revision: rev, base };
        const useKeepalive = utf8ByteLength(JSON.stringify(payload)) <= KEEPALIVE_MAX_BODY_BYTES;
        pendingDraftOp = null;
        lastFlushedKey = key;
        void client.putDraft(payload, useKeepalive ? { keepalive: true } : undefined);
      } else if (hasServerDraft || lastFlushedKey !== null) {
        pendingDraftOp = null;
        hasServerDraft = false;
        lastFlushedKey = null;
        void client.deleteDraft({ keepalive: true });
      }
      return;
    }
    if (isDirty()) {
      enqueueDraft(false);
    } else if (hasServerDraft || lastFlushedKey !== null) {
      enqueueDraftDelete(false);
    }
  }

  /** FL15: stops timers, drops coalesced draft ops, and waits for any in-flight draft op to settle before Save/Discard/Reload. */
  async function awaitDraftIdleForAction(): Promise<void> {
    clearDraftTimer();
    clearDraftRetryTimer();
    pendingDraftOp = null;
    draftEpoch++;
    while (draftInFlight !== null) {
      await draftInFlight;
    }
  }

  // ---- Markdown helpers ----

  function closeLinkBar(restoreFocus: boolean): void {
    if (linkBar === null || linkUrlInput === null || linkCopyBtn === null) return;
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
    if (mdMods === null || linkBar === null || linkPrompt === null || linkUrlInput === null || linkCopyBtn === null || linkCloseBtn === null) return;
    lastClickedLink = sourceLink;
    const formatted = mdMods.san.formatDisplayLinkUrl(rawHref);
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
    if (linkBar === null || linkPrompt === null || linkUrlInput === null || linkCopyBtn === null || linkCloseBtn === null) return;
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
    if (!currentLinkUrl || linkUrlInput === null || linkCopyBtn === null) return;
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

  function syncMdPanes(): void {
    if (kind !== "markdown" || writeTab === null || previewTab === null || fieldsTab === null || previewPane === null || fieldsPane === null) return;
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

  function switchMdMode(mode: MdViewMode): void {
    phoneMode = mode;
    if (mode === "preview" || mode === "fields") desktopRight = mode;
    syncMdPanes();
    if (mode === "write") view.focus();
  }

  function effectiveServerFmError(): string | null {
    if (mdMods === null) return null;
    const srvErr = typeof loadedAtom.doc.frontmatter_error === "string" ? loadedAtom.doc.frontmatter_error : null;
    if (srvErr === null) return null;
    const loadedSplit = mdMods.fm.splitFrontmatter(loadedText.display);
    const currentSplit = mdMods.fm.splitFrontmatter(currentDisplay);
    if (loadedSplit.hasFrontmatter === currentSplit.hasFrontmatter && loadedSplit.rawFrontmatter === currentSplit.rawFrontmatter) {
      return srvErr;
    }
    return null;
  }

  function renderMdPreview(): void {
    if (mdMods === null || previewContent === null) return;
    const { body } = mdMods.fm.splitFrontmatter(currentDisplay);
    if (body.trim() === "") {
      previewContent.textContent = "";
      const empty = doc.createElement("p");
      empty.className = "md-empty";
      empty.textContent = "Nothing to preview yet.";
      previewContent.append(empty);
      return;
    }
    if (mdRenderer === null) {
      previewContent.textContent = body;
      return;
    }
    previewContent.innerHTML = mdRenderer.render(body);
    const taken = new Set<string>();
    for (const heading of previewContent.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const base = mdMods.san.slugifyHeading(heading.textContent ?? "");
      let slug = base;
      let n = 2;
      while (taken.has(slug)) slug = `${base}-${n++}`;
      taken.add(slug);
      heading.id = `${mdMods.san.HEADING_ID_PREFIX}${slug}`;
    }
  }

  function renderMdFields(): void {
    if (mdMods === null || fieldsContent === null) return;
    const parsed = mdMods.fm.parseFrontmatter(currentDisplay, effectiveServerFmError());
    setDiag(parsed.error);
    fieldsContent.textContent = "";

    if (parsed.error !== null) {
      const box = doc.createElement("div");
      box.className = "md-fields-error";
      box.dataset.role = "fields-error";
      box.setAttribute("role", "alert");

      const title = doc.createElement("p");
      title.className = "md-fields-error-title";
      title.textContent = "These properties could not be read.";

      const msg = doc.createElement("p");
      msg.className = "md-fields-error-msg";
      msg.textContent = `${parsed.error} Your raw text draft is intact — fix the block in Write.`;

      const actions = doc.createElement("div");
      actions.className = "banner-actions";
      const editRawBtn = doc.createElement("button");
      editRawBtn.type = "button";
      editRawBtn.className = "btn";
      editRawBtn.dataset.role = "edit-raw";
      editRawBtn.textContent = "Edit raw text";
      editRawBtn.addEventListener("click", () => switchMdMode("write"));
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
      empty.textContent = canEdit ? "No properties yet. Add one below." : "No properties yet.";
      list.append(empty);
    }

    const applyFieldsUpdate = (
      nextFields: typeof parsed.fields,
      body: string,
      closeDelimiter: "---" | "...",
      rerenderFields = true,
    ) => {
      const nextDisplay = mdMods.fm.serializeWithFrontmatter(nextFields, body, closeDelimiter);
      currentDisplay = nextDisplay;
      if (saving) editedDuringSave = true;
      setEditorText(nextDisplay);
      renderMdPreview();
      if (rerenderFields) renderMdFields();
      syncToolbar();
      scheduleDraft();
    };

    const liveFields = parsed.fields.map(f => ({ ...f }));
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

      const syncFieldValue = (nextVal: typeof field.value, rerender: boolean) => {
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
        cb.addEventListener("change", () => syncFieldValue(cb.checked, true));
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
          const nextVal = input.value.trim() === "" ? null : Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : input.value;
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
      keyInput.placeholder = "Field name";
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
        const k = kindSelect.value;
        let nextVal: typeof parsed.fields[number]["value"];
        if (k === "boolean") {
          nextVal = valInput.value.trim().toLowerCase() !== "false";
        } else if (k === "number") {
          const n = Number(valInput.value);
          nextVal = Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : 0;
        } else if (k === "list") {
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

  function renderCompanions(): void {
    if (kind === "markdown") {
      renderMdPreview();
      renderMdFields();
    } else if ((kind === "json" || kind === "yaml") && structuredMod !== null && treePane !== null) {
      structuredMod.renderTree(treePane, currentDisplay, kind);
    }
  }

  function closeMoreMenu(restoreFocus: boolean): void {
    if (morePopover.hidden) return;
    morePopover.hidden = true;
    moreBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus && moreBtn.isConnected) moreBtn.focus();
  }

  function openMoreMenu(): void {
    if (!canEdit) return;
    morePopover.hidden = false;
    moreBtn.setAttribute("aria-expanded", "true");
    const first = Array.from(morePopover.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      el => !el.hidden && !el.disabled && el.offsetParent !== null,
    );
    first?.focus();
  }

  function syncToolbar(): void {
    const busy = saving || discarding;
    reloadBtn.disabled = busy;
    confirmDiscardBtn.disabled = busy;
    cancelDiscardBtn.disabled = busy;
    saveAnywayBtn.disabled = busy;

    const dirty = isDirty();
    const showSave = canEdit && dirty && !hasUnresolvedConflict;
    const showDiscard = canEdit && (dirty || hasServerDraft);
    saveBtn.hidden = !showSave;
    saveBtn.disabled = !showSave || busy;
    saveBtn.setAttribute("aria-busy", saving ? "true" : "false");

    discardBtn.hidden = !showDiscard;
    discardBtn.disabled = !showDiscard || busy;

    moreWrap.hidden = !canEdit;
    moreBtn.disabled = !canEdit || busy;
    if (!canEdit) closeMoreMenu(false);

    const isCrlf = currentFormat.lineEnding === "\r\n";
    lineEndingPill.hidden = loadedText.format.lineEndings !== "mixed";
    bomPill.hidden = true;

    menuLineEndingBtn.disabled = !canEdit || busy;
    menuLineEndingBtn.textContent = isCrlf ? "Line endings: Windows (CRLF)" : "Line endings: Unix (LF)";
    menuLineEndingBtn.setAttribute(
      "aria-label",
      `Line endings: ${isCrlf ? "Windows (CRLF)" : "Unix (LF)"}. Switch to ${isCrlf ? "Unix (LF)" : "Windows (CRLF)"}`,
    );

    menuBomBtn.hidden = !currentFormat.hasBom && !loadedText.format.hasBom;
    menuBomBtn.disabled = !canEdit || busy;
    menuBomBtn.textContent = currentFormat.hasBom ? "UTF-8 BOM: Present" : "UTF-8 BOM: None";
    menuBomBtn.setAttribute(
      "aria-label",
      currentFormat.hasBom ? "UTF-8 BOM: Present. Remove BOM" : "UTF-8 BOM: None. Restore BOM",
    );

    menuDiscardBtn.disabled = !canEdit || busy || (!dirty && !hasServerDraft);

    if (saving || discarding) return;
    let label: string;
    if (!canEdit) {
      statusText.dataset.state = "clean";
      label = "Read only";
    } else if (dirty) {
      savedInSession = false;
      statusText.dataset.state = "dirty";
      label = isCurrentTextDrafted() ? "Draft kept, not saved yet" : "Unsaved changes";
    } else if (savedInSession) {
      statusText.dataset.state = "saved";
      label = "Saved";
    } else {
      statusText.dataset.state = "clean";
      label = "";
    }
    statusText.textContent = label;
    menuStatus.textContent = label || "Saved";
  }

  // ---- CodeMirror 6 instance ----
  const readOnlyComp = new Compartment();
  const editableComp = new Compartment();
  let suppressChange = false;

  const state = EditorState.create({
    doc: "",
    extensions: [
      // FL16: canonical LF separator inside CodeMirror so `restoreWireText()` restores original CRLF/BOM byte-exact.
      EditorState.lineSeparator.of("\n"),
      lineNumbers(),
      drawSelection(),
      highlightActiveLine(),
      bracketMatching(),
      history(),
      ...langExts,
      syntaxHighlighting(editorHighlightStyle),
      editorTheme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": kindAriaLabel(kind) }),
      placeholder(kindPlaceholder(kind)),
      readOnlyComp.of(EditorState.readOnly.of(!canEdit)),
      editableComp.of(EditorView.editable.of(canEdit)),
      keymap.of([
        {
          key: "Mod-s",
          run() {
            void performSave(false);
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !suppressChange) {
          currentDisplay = update.state.doc.toString();
          if (saving) editedDuringSave = true;
          renderCompanions();
          syncToolbar();
          scheduleDraft();
        }
      }),
    ],
  });

  const view = new EditorView({ state, parent: editorHost });

  function setEditorText(display: string): void {
    const current = view.state.doc.toString();
    if (current === display) return;
    suppressChange = true;
    try {
      view.dispatch({ changes: { from: 0, to: current.length, insert: display } });
    } finally {
      suppressChange = false;
    }
  }

  function setEditorReadOnly(ro: boolean): void {
    view.dispatch({
      effects: [
        readOnlyComp.reconfigure(EditorState.readOnly.of(ro)),
        editableComp.reconfigure(EditorView.editable.of(!ro)),
      ],
    });
  }

  function applyAtom(atom: AtomRecord, editable: boolean, draft: DraftRecord | null): void {
    clearWaitTimer();
    clearDraftTimer();
    clearDraftRetryTimer();
    savedInSession = false;
    draftRetryAttempt = 0;
    lastFlushedKey = null;
    loadedAtom = atom;
    canEdit = editable;
    const serverRaw = typeof atom.doc.text === "string" ? atom.doc.text : "";
    loadedText = detectTextFormat(serverRaw);
    baseSha = shaOfAtom(atom);

    let showDraftConflict = false;
    let cleanupEqualDraft = false;
    if (draft !== null) {
      // Format 15 `base` conflict rule:
      // - Same non-null `base` as atom's current `sha256` -> no conflict (rename/move/config-only change).
      // - Different `base`, or `base === null` (unknown) with differing revision -> FL15 conflict!
      const sameTextBase = draft.base !== null && baseSha !== null && draft.base === baseSha;
      if (!sameTextBase && draft.revision !== atom.revision) {
        showDraftConflict = true;
      } else if (draft.base !== null && baseSha !== null && draft.base !== baseSha) {
        showDraftConflict = true;
      }

      if (!showDraftConflict && draft.text === serverRaw) {
        // Stale draft equal to the saved atom (e.g., after a post-commit cleanup failure): treat as clean and delete quietly.
        hasServerDraft = true;
        hasUnresolvedConflict = false;
        draftRevision = atom.revision;
        draftBase = baseSha;
        currentFormat = { ...loadedText.format };
        currentDisplay = loadedText.display;
        cleanupEqualDraft = true;
      } else {
        hasServerDraft = true;
        const draftParsed = detectTextFormat(draft.text);
        currentFormat = { ...draftParsed.format };
        currentDisplay = draftParsed.display;
        if (showDraftConflict) {
          hasUnresolvedConflict = true;
          draftRevision = draft.revision;
          draftBase = draft.base;
        } else {
          hasUnresolvedConflict = false;
          draftRevision = atom.revision;
          draftBase = baseSha;
        }
        lastFlushedKey = draftKeyFor(draft.text);
      }
    } else {
      hasServerDraft = false;
      hasUnresolvedConflict = false;
      draftRevision = atom.revision;
      draftBase = baseSha;
      currentFormat = { ...loadedText.format };
      currentDisplay = loadedText.display;
    }

    setEditorReadOnly(!canEdit);
    setEditorText(currentDisplay);
    renderCompanions();

    if (kind === "json" || kind === "yaml") {
      const parseErr = typeof atom.doc.parse_error === "string" ? atom.doc.parse_error : null;
      setDiag(parseErr);
    }

    if (showDraftConflict) {
      hideConflictConfirm("This file changed elsewhere since you started this draft.");
      conflictBanner.hidden = false;
    } else {
      conflictBanner.hidden = true;
      hideConflictConfirm();
    }
    closeLinkBar(false);
    setError(null);
    setDraftNotice(null);
    syncMdPanes();
    syncToolbar();
    if (cleanupEqualDraft && draftsEnabled && canEdit) {
      enqueueDraftDelete(false);
    }
  }

  function resumeDraftingAfterRefusedSave(): void {
    editedDuringSave = false;
    if (!canEdit || !draftsEnabled) return;
    if (isDirty() || hasServerDraft) {
      scheduleDraft();
    }
  }

  async function performSave(forceLatest: boolean): Promise<void> {
    if (disposed || saving || discarding || !canEdit) return;
    if (!forceLatest && hasUnresolvedConflict) {
      hideConflictConfirm("This file changed elsewhere since you started this draft.");
      conflictBanner.hidden = false;
      reloadBtn.focus();
      return;
    }
    if (!forceLatest && !isDirty()) return;

    const savedDisplay = currentDisplay;
    const savedFormat: TextFormat = { ...currentFormat };
    const savedWire = currentWireText();
    const prevLoadedOriginalRaw = loadedText.originalRaw;
    const restoreFocusToEditor = document.activeElement === saveBtn || document.activeElement === saveAnywayBtn;
    editedDuringSave = false;

    saving = true;
    setError(null);
    syncToolbar();
    clearWaitTimer();
    waitTimer = setTimeout(() => {
      if (!disposed && saving) {
        statusText.dataset.state = "saving";
        statusText.textContent = "Saving…";
        menuStatus.textContent = "Saving…";
      }
    }, 100);

    try {
      // FL15: stop timers & wait for any in-flight draft op before saving so older PUTs settle first.
      await awaitDraftIdleForAction();
      if (disposed) return;

      // FL15: ensure the server draft holds `savedWire` BEFORE issuing PATCH so leaving during a slow
      // or refused save never loses typed text (if the draft PUT fails, still proceed to PATCH).
      let prePutOk = true;
      if (draftsEnabled && utf8ByteLength(savedWire) <= DRAFT_MAX_BYTES) {
        const rev = hasUnresolvedConflict ? draftRevision : loadedAtom.revision;
        const base = hasUnresolvedConflict ? draftBase : baseSha;
        const key = `${rev}:${base ?? ""}:${savedWire}`;
        if (lastFlushedKey !== key) {
          const prePut = await client.putDraft({ text: savedWire, revision: rev, base });
          if (disposed) return;
          if (prePut.kind === "ok") {
            hasServerDraft = true;
            lastFlushedKey = key;
          } else {
            prePutOk = false;
          }
        }
      } else if (draftsEnabled) {
        prePutOk = false;
      }

      let targetAtom = loadedAtom;
      if (forceLatest) {
        targetAtom = await client.fetchAtom();
        if (disposed) return;
      }
      let outcome = await client.save(targetAtom.doc, savedWire, targetAtom.revision);
      if (disposed) return;

      // Format 15 smart 412 rule: if atom's text is still the exact one editing began on (e.g. renamed/moved/config-edited),
      // adopt the new `doc` & `revision` and retry Save automatically without prompting!
      if (outcome.kind === "conflict" && !forceLatest && baseSha !== null) {
        const latest = await client.fetchAtom();
        if (disposed) return;
        const latestSha = shaOfAtom(latest);
        if (latestSha !== null && latestSha === baseSha) {
          loadedAtom = latest;
          loadedText = detectTextFormat(typeof latest.doc.text === "string" ? latest.doc.text : "");
          outcome = await client.save(latest.doc, savedWire, latest.revision);
          if (disposed) return;
        }
      }

      clearWaitTimer();
      saving = false;

      if (outcome.kind === "ok") {
        // FL15: never overwrite newer text typed while PATCH was in flight!
        const changedDuringSave =
          currentDisplay !== savedDisplay ||
          currentFormat.hasBom !== savedFormat.hasBom ||
          currentFormat.lineEnding !== savedFormat.lineEnding;
        const hadEditDuringSave = editedDuringSave;
        editedDuringSave = false;

        if (!changedDuringSave) {
          // Server `reconcileDraftAfterSave` deletes matching drafts when `prePutOk` and text changed;
          // clean up explicitly only if pre-PUT failed, user edited-then-undid during save, or saved text matched prior text.
          if (
            draftsEnabled &&
            (hasServerDraft || hadEditDuringSave || !prePutOk) &&
            (!prePutOk || hadEditDuringSave || savedWire === prevLoadedOriginalRaw)
          ) {
            await awaitDraftIdleForAction();
            if (disposed) return;
            await client.deleteDraft();
            if (disposed) return;
          }
          hasServerDraft = false;
          lastFlushedKey = null;
        } else {
          // Ignore callbacks from any pre-save PUT still in flight; a fresh PUT will sync `(newRevision, newBase)`.
          draftEpoch++;
          lastFlushedKey = null;
        }

        hasUnresolvedConflict = false;
        loadedAtom = outcome.atom;
        const savedRaw = typeof outcome.atom.doc.text === "string" ? outcome.atom.doc.text : savedWire;
        loadedText = detectTextFormat(savedRaw);
        baseSha = shaOfAtom(outcome.atom);
        draftRevision = outcome.atom.revision;
        draftBase = baseSha;

        if (!changedDuringSave) {
          currentFormat = { ...loadedText.format };
          currentDisplay = loadedText.display;
          if (view.state.doc.toString() !== currentDisplay) setEditorText(currentDisplay);
        }
        renderCompanions();
        if (kind === "json" || kind === "yaml") {
          const parseErr = typeof outcome.atom.doc.parse_error === "string" ? outcome.atom.doc.parse_error : null;
          setDiag(parseErr);
        }
        conflictBanner.hidden = true;
        hideConflictConfirm();
        setError(null);
        setDraftNotice(null);
        savedInSession = !changedDuringSave;
        syncToolbar();
        if (
          restoreFocusToEditor &&
          (document.activeElement === document.body ||
            document.activeElement === null ||
            document.activeElement === saveBtn ||
            document.activeElement === saveAnywayBtn)
        ) {
          view.focus();
        }
        if (changedDuringSave) {
          scheduleDraft();
        }
        return;
      }

      if (outcome.kind === "conflict") {
        hasUnresolvedConflict = true;
        hideConflictConfirm();
        conflictBanner.hidden = false;
        syncToolbar();
        reloadBtn.focus();
        resumeDraftingAfterRefusedSave();
        return;
      }

      if (outcome.kind === "too_large") {
        setError("This file is too large to save (1 MiB maximum).");
        syncToolbar();
        resumeDraftingAfterRefusedSave();
        return;
      }

      if (outcome.kind === "denied") {
        editedDuringSave = false;
        canEdit = false;
        setEditorReadOnly(true);
        setError("You don't have permission to edit this file.");
        renderCompanions();
        syncToolbar();
        return;
      }

      if (outcome.kind === "schema_invalid") {
        const where = outcome.path ? ` (${outcome.path})` : "";
        setError(`This file does not match its required format${where}.`);
        syncToolbar();
        resumeDraftingAfterRefusedSave();
        return;
      }

      setError(outcome.message);
      syncToolbar();
      resumeDraftingAfterRefusedSave();
    } catch (err) {
      if (disposed) return;
      clearWaitTimer();
      saving = false;
      setError(err instanceof Error ? err.message : "Could not save file.");
      syncToolbar();
      resumeDraftingAfterRefusedSave();
    }
  }

  async function performDiscard(): Promise<void> {
    if (disposed || saving || discarding || !canEdit) return;
    if (!isDirty() && !hasServerDraft) return;
    closeMoreMenu(false);
    discarding = true;
    setError(null);
    syncToolbar();
    try {
      // FL15: wait for any in-flight draft op before deleting draft and reverting text.
      await awaitDraftIdleForAction();
      if (disposed) return;
      if (draftsEnabled) {
        await client.deleteDraft();
        if (disposed) return;
      }
      discarding = false;
      applyAtom(loadedAtom, canEdit, null);
      view.focus();
    } catch (err) {
      if (disposed) return;
      discarding = false;
      setError(err instanceof Error ? err.message : "Could not discard draft.");
      syncToolbar();
    }
  }

  // ---- Wire events ----

  writeTab?.addEventListener("click", () => switchMdMode("write"));
  previewTab?.addEventListener("click", () => switchMdMode("preview"));
  fieldsTab?.addEventListener("click", () => switchMdMode("fields"));

  linkCopyBtn?.addEventListener("click", () => void copyCurrentLink());
  linkCloseBtn?.addEventListener("click", () => closeLinkBar(true));
  linkUrlInput?.addEventListener("focus", () => linkUrlInput?.select());
  linkBar?.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLinkBar(true);
    }
  });

  previewContent?.addEventListener("click", event => {
    if (mdMods === null || previewContent === null) return;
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
      const wantedId = rawFrag.startsWith(mdMods.san.HEADING_ID_PREFIX)
        ? rawFrag
        : `${mdMods.san.HEADING_ID_PREFIX}${mdMods.san.slugifyHeading(rawFrag)}`;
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

  saveBtn.addEventListener("click", () => void performSave(false));
  discardBtn.addEventListener("click", () => void performDiscard());
  saveAnywayBtn.addEventListener("click", () => void performSave(true));

  moreBtn.addEventListener("click", () => {
    if (morePopover.hidden) openMoreMenu();
    else closeMoreMenu(false);
  });

  morePopover.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeMoreMenu(true);
      return;
    }
    const items = Array.from(morePopover.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).filter(
      el => !el.hidden && !el.disabled && el.offsetParent !== null,
    );
    if (items.length === 0) return;
    const idx = items.indexOf(doc.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === "ArrowDown") next = (idx + 1) % items.length;
    else if (event.key === "ArrowUp") next = (idx - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next >= 0) {
      event.preventDefault();
      items[next]!.focus();
    }
  });

  const onDocPointerDown = (event: Event) => {
    if (morePopover.hidden) return;
    const target = event.target instanceof Node ? event.target : null;
    if (target !== null && !moreWrap.contains(target)) {
      closeMoreMenu(false);
    }
  };
  doc.addEventListener("pointerdown", onDocPointerDown);

  menuLineEndingBtn.addEventListener("click", () => {
    if (!canEdit || saving || discarding) return;
    currentFormat = { ...currentFormat, lineEnding: currentFormat.lineEnding === "\r\n" ? "\n" : "\r\n" };
    syncToolbar();
    scheduleDraft();
    closeMoreMenu(true);
  });

  menuBomBtn.addEventListener("click", () => {
    if (!canEdit || saving || discarding) return;
    currentFormat = { ...currentFormat, hasBom: !currentFormat.hasBom };
    syncToolbar();
    scheduleDraft();
    closeMoreMenu(true);
  });

  menuDiscardBtn.addEventListener("click", () => void performDiscard());

  async function reloadLatestFromServer(focusEditor: boolean): Promise<void> {
    if (disposed || saving || discarding) return;
    closeMoreMenu(false);
    discarding = true;
    setError(null);
    syncToolbar();
    try {
      await awaitDraftIdleForAction();
      if (disposed) return;
      if (draftsEnabled) {
        await client.deleteDraft();
        if (disposed) return;
      }
      const latest = await client.fetchAtom();
      if (disposed) return;
      discarding = false;
      applyAtom(latest, canEdit, null);
      if (focusEditor) view.focus();
    } catch (err) {
      if (disposed) return;
      discarding = false;
      setError(err instanceof Error ? err.message : "Could not reload file.");
      syncToolbar();
    }
  }

  reloadBtn.addEventListener("click", () => {
    if (saving || discarding) return;
    if (isDirty()) {
      conflictMsg.textContent = "Discard your unsaved changes and load the latest version?";
      reloadBtn.hidden = true;
      saveAnywayBtn.hidden = true;
      confirmDiscardBtn.hidden = false;
      cancelDiscardBtn.hidden = false;
      // MK7: focus the safe non-destructive choice on confirmation.
      cancelDiscardBtn.focus();
      return;
    }
    void reloadLatestFromServer(false);
  });

  confirmDiscardBtn.addEventListener("click", () => {
    void reloadLatestFromServer(true);
  });

  cancelDiscardBtn.addEventListener("click", () => {
    hideConflictConfirm();
    reloadBtn.focus();
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (canEdit && !saving && !discarding && (isDirty() || hasUnresolvedConflict)) {
        void performSave(false);
      }
    }
  };

  // FL15: ordinary fetch on blur / visibilitychange (no 64 KiB keepalive cap); keepalive <= 48 KiB on real pagehide.
  const onBlur = () => flushDraftNow("blur");
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") flushDraftNow("blur");
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    flushDraftNow("unload");
  };

  win?.addEventListener("keydown", onKeyDown);
  win?.addEventListener("blur", onBlur);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("pagehide", onPageHide);

  const mq = win && typeof win.matchMedia === "function" ? win.matchMedia("(min-width: 43.75em)") : null;
  const onMqChange = () => syncMdPanes();
  mq?.addEventListener("change", onMqChange);

  // UX4: track Tab-key focus modality so programmatic Edit open / touch tap shows only the blinking
  // caret while keyboard Tab arrival into the editor displays the clear inset accent ring.
  let lastKeyWasTab = false;
  const onCaptureKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Tab") lastKeyWasTab = true;
  };
  const onCapturePointerDown = () => {
    lastKeyWasTab = false;
    delete view.dom.dataset.kbFocus;
  };
  const onEditorFocusIn = () => {
    if (lastKeyWasTab) view.dom.dataset.kbFocus = "true";
    else delete view.dom.dataset.kbFocus;
    lastKeyWasTab = false;
  };
  const onEditorFocusOut = () => {
    delete view.dom.dataset.kbFocus;
  };
  doc.addEventListener("keydown", onCaptureKeyDown, true);
  doc.addEventListener("pointerdown", onCapturePointerDown, true);
  view.dom.addEventListener("focusin", onEditorFocusIn);
  view.dom.addEventListener("focusout", onEditorFocusOut);

  // Place caret inside the editor once the shell grants focus (SH11 `focus-editor`) or on later window focus while idle.
  const focusEditorIfIdle = () => {
    if (disposed || !canEdit) return;
    const active = doc.activeElement;
    if (active === null || active === doc.body || active === doc.documentElement) {
      if (!lastKeyWasTab) delete view.dom.dataset.kbFocus;
      view.focus();
    }
  };
  const onWinFocus = () => focusEditorIfIdle();
  win?.addEventListener("focus", onWinFocus);

  // SH11, SH22: accept `focus-editor` and pre-Reload `flush-draft` from the parent shell origin alone.
  const onParentMessage = (event: MessageEvent) => {
    if (parentOrigin === null || event.source !== win?.parent || event.origin !== parentOrigin) return;
    if (event.data?.atom === "focus-editor") {
      focusEditorIfIdle();
      return;
    }
    if (event.data?.atom !== "flush-draft" || typeof event.data.id !== "number") return;
    const reqId = event.data.id as number;
    const reply = (ok: boolean, reason?: "too_large") => {
      try {
        win?.parent?.postMessage({ atom: "flush-draft-result", id: reqId, ok, ...(reason !== undefined ? { reason } : {}) }, parentOrigin);
      } catch {
        // ignore
      }
    };
    if (disposed || !draftsEnabled || !canEdit || !isDirty()) {
      reply(true);
      return;
    }
    const wire = currentWireText();
    if (utf8ByteLength(wire) > DRAFT_MAX_BYTES) {
      reply(false, "too_large");
      return;
    }
    clearDraftTimer();
    clearDraftRetryTimer();
    const rev = hasUnresolvedConflict ? draftRevision : loadedAtom.revision;
    const base = hasUnresolvedConflict ? draftBase : baseSha;
    void client
      .putDraft({ text: wire, revision: rev, base })
      .then(outcome => {
        if (outcome.kind === "ok") {
          hasServerDraft = true;
          lastFlushedKey = `${rev}:${base ?? ""}:${wire}`;
          reply(true);
        } else if (outcome.kind === "too_large") {
          reply(false, "too_large");
        } else {
          reply(false);
        }
      })
      .catch(() => {
        reply(false);
      });
  };
  win?.addEventListener("message", onParentMessage);

  applyAtom(opts.atom, opts.canEdit, opts.initialDraft);

  // UX12: when resuming a draft from Home Carry on, place the caret at the end and scroll it into view.
  if (opts.canEdit && opts.initialCaret === "end") {
    const end = view.state.doc.length;
    view.dispatch({ selection: { anchor: end }, scrollIntoView: true });
  }

  // SH11: signal readiness once mounted, draft applied, and caret placed so the shell can hand over focus once.
  if (opts.canEdit) {
    if (parentOrigin !== null) {
      try {
        win?.parent?.postMessage({ atom: "editor-ready" }, parentOrigin);
      } catch {
        // ignore cross-frame post failure
      }
    } else {
      focusEditorIfIdle();
    }
  }

  return {
    dispose() {
      // FL15: flush any pending draft before tearing down so `frame.js`'s `pagehide` -> `dispose()`
      // hook (registered before `edit.ts` mounts) sends the keepalive draft before `disposed = true`.
      flushDraftNow("unload");
      disposed = true;
      clearWaitTimer();
      clearDraftTimer();
      clearDraftRetryTimer();
      doc.removeEventListener("pointerdown", onDocPointerDown);
      doc.removeEventListener("keydown", onCaptureKeyDown, true);
      doc.removeEventListener("pointerdown", onCapturePointerDown, true);
      view.dom.removeEventListener("focusin", onEditorFocusIn);
      view.dom.removeEventListener("focusout", onEditorFocusOut);
      win?.removeEventListener("message", onParentMessage);
      win?.removeEventListener("keydown", onKeyDown);
      win?.removeEventListener("blur", onBlur);
      win?.removeEventListener("focus", onWinFocus);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("pagehide", onPageHide);
      mq?.removeEventListener("change", onMqChange);
      view.destroy();
    },
  };
}

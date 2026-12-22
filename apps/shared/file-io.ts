// FL15, SH11, SH14, UX5, UX6: shared Atom file I/O, byte-exact CRLF/BOM preservation,
// explicit Save with `If-Match`, `412 atom.changed` conflict recovery, schema/size/parse
// diagnostics, and read-only mode for `@avioos/{text,json,yaml}`.

export interface AppRunProps {
  atom: { id: string; type: string };
  token: string;
  api: string;
}

export interface AtomRecord {
  id: string;
  name: string;
  type: string;
  revision: number;
  doc: Record<string, unknown>;
  config: Record<string, unknown> | null;
}

export interface TextFormat {
  hasBom: boolean;
  lineEnding: "\r\n" | "\n";
}

export interface ParsedLoadedText {
  format: TextFormat;
  display: string;
  originalRaw: string;
}

const DERIVED_KEYS = new Set(["size", "sha256", "parse_error", "fields", "frontmatter_error"]);

/** Detects leading UTF-8 BOM and CRLF vs LF line endings while producing textarea-safe LF text. */
export function detectTextFormat(raw: string): ParsedLoadedText {
  const hasBom = raw.startsWith("\uFEFF");
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const lineEnding: "\r\n" | "\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const display = withoutBom.replace(/\r\n/g, "\n");
  return { format: { hasBom, lineEnding }, display, originalRaw: raw };
}

/** Restores original BOM and line endings byte-exact unless the user explicitly changed them. */
export function restoreWireText(
  display: string,
  format: TextFormat,
  loaded: ParsedLoadedText,
): string {
  if (
    display === loaded.display &&
    format.hasBom === loaded.format.hasBom &&
    format.lineEnding === loaded.format.lineEnding
  ) {
    return loaded.originalRaw;
  }
  const normalized = format.lineEnding === "\r\n" ? display.replace(/\n/g, "\r\n") : display;
  return format.hasBom ? `\uFEFF${normalized}` : normalized;
}

/** Preserves all non-text `doc` fields while updating `text` and letting the server recompute derived fields. */
export function buildPatchedDoc(baseDoc: Record<string, unknown>, wireText: string): Record<string, unknown> {
  const next: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(baseDoc)) {
    if (DERIVED_KEYS.has(k) || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    next[k] = v;
  }
  next.text = wireText;
  return next;
}

export type SaveOutcome =
  | { kind: "ok"; atom: AtomRecord }
  | { kind: "conflict" }
  | { kind: "schema_invalid"; path?: string; rule?: string }
  | { kind: "too_large" }
  | { kind: "denied" }
  | { kind: "error"; message: string };

export interface FileClient {
  load(): Promise<{ atom: AtomRecord; canEdit: boolean }>;
  fetchLatest(): Promise<AtomRecord>;
  save(baseDoc: Record<string, unknown>, wireText: string, revision: number): Promise<SaveOutcome>;
}

export function createFileClient(props: AppRunProps): FileClient {
  const baseUrl = props.api.replace(/\/$/, "");
  const atomUrl = `${baseUrl}/api/v1/atoms/${encodeURIComponent(props.atom.id)}`;
  const authHeader = { Authorization: `Bearer ${props.token}` };

  async function fetchLatest(): Promise<AtomRecord> {
    const res = await fetch(atomUrl, { headers: authHeader });
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error("Your session expired. Close and reopen this file.");
      }
      if (res.status === 403) {
        throw new Error("You don't have permission to open this file.");
      }
      throw new Error(res.status === 404 ? "This file is no longer available." : `Could not load file (${res.status}).`);
    }
    return (await res.json()) as AtomRecord;
  }

  async function load(): Promise<{ atom: AtomRecord; canEdit: boolean }> {
    const [atom, canRes] = await Promise.all([
      fetchLatest(),
      fetch(`${atomUrl}/can/atom.edit`, { headers: authHeader }).catch(() => null),
    ]);
    let canEdit = false;
    if (canRes !== null && canRes.ok) {
      const body = (await canRes.json().catch(() => null)) as { held?: unknown } | null;
      canEdit = body?.held === true;
    }
    return { atom, canEdit };
  }

  async function save(baseDoc: Record<string, unknown>, wireText: string, revision: number): Promise<SaveOutcome> {
    const doc = buildPatchedDoc(baseDoc, wireText);
    const res = await fetch(atomUrl, {
      method: "PATCH",
      headers: {
        ...authHeader,
        "Content-Type": "application/json",
        "If-Match": `"${revision}"`,
      },
      body: JSON.stringify({ doc }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && body !== null) {
      return { kind: "ok", atom: body as unknown as AtomRecord };
    }
    const errCode = typeof body?.error === "string" ? body.error : "";
    if (res.status === 412 || errCode === "atom.changed") {
      return { kind: "conflict" };
    }
    if (res.status === 413 || errCode === "file.too_large" || errCode === "atom.too_large") {
      return { kind: "too_large" };
    }
    if (errCode === "file.schema_invalid") {
      const path = typeof body?.path === "string" ? body.path : undefined;
      const rule = typeof body?.rule === "string" ? body.rule : undefined;
      return { kind: "schema_invalid", path, rule };
    }
    if (res.status === 401) {
      return { kind: "error", message: "Your session expired. Close and reopen this file." };
    }
    if (res.status === 403 || errCode === "permission.denied") {
      return { kind: "denied" };
    }
    return { kind: "error", message: errCode ? `Could not save (${errCode}).` : `Could not save (${res.status}).` };
  }

  return { load, fetchLatest, save };
}

export interface EditorShellOptions {
  container: HTMLElement;
  props: AppRunProps;
  kindLabel: string;
  /** Optional custom workspace builder (e.g., syntax-highlighted split view for JSON/YAML). */
  buildWorkspace?: (opts: {
    workspace: HTMLElement;
    modeTabsHost: HTMLElement;
    onTextChange: (nextDisplay: string) => void;
    onSaveShortcut: () => void;
  }) => {
    setText(display: string): void;
    getText(): string;
    setReadOnly(readOnly: boolean): void;
    focus(): void;
  };
}

export function mountFileEditor(opts: EditorShellOptions): { dispose(): void } {
  const { container, props, kindLabel } = opts;
  const doc = container.ownerDocument;
  const client = createFileClient(props);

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
  // Empty until the 100ms `UX5` wait threshold elapses or load settles.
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

  const modeTabsHost = doc.createElement("div");
  modeTabsHost.className = "toolbar-group";

  const saveBtn = doc.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.dataset.role = "save";
  saveBtn.textContent = "Save";
  saveBtn.disabled = true;

  rightGroup.append(modeTabsHost, saveBtn);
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

  // Error banner (`file.schema_invalid`, `file.too_large`, permission denied, load failure)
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

  // Derived parse_error diagnostic banner (never blocks saving)
  const parseBanner = doc.createElement("div");
  parseBanner.className = "banner banner-warn";
  parseBanner.dataset.role = "parse-banner";
  parseBanner.setAttribute("role", "status");
  parseBanner.hidden = true;

  const parseMsg = doc.createElement("span");
  parseBanner.append(parseMsg);

  const workspace = doc.createElement("main");
  workspace.className = "workspace";

  root.append(toolbar, conflictBanner, errorBanner, parseBanner, workspace);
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

  function setParseDiagnostic(message: string | null): void {
    if (message === null || message.trim() === "") {
      parseBanner.hidden = true;
      parseMsg.textContent = "";
    } else {
      parseMsg.textContent = `Parse note: ${message}`;
      parseBanner.hidden = false;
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

    if (saving) {
      // Wait indicator (`UX5`) updates text after 100ms timer.
      return;
    }
    if (!canEdit) {
      statusText.dataset.state = "clean";
      statusText.textContent = loadedAtom ? `${kindLabel} · Read only` : "Read only";
    } else if (dirty) {
      statusText.dataset.state = "dirty";
      statusText.textContent = "Unsaved changes";
    } else if (loadedAtom !== null) {
      statusText.dataset.state = "saved";
      statusText.textContent = "Saved";
    }
  }

  const editor = opts.buildWorkspace
    ? opts.buildWorkspace({
        workspace,
        modeTabsHost,
        onTextChange(nextDisplay) {
          currentDisplay = nextDisplay;
          syncToolbar();
        },
        onSaveShortcut() {
          void performSave(false);
        },
      })
    : (() => {
        const pane = doc.createElement("div");
        pane.className = "pane pane-edit";
        const textarea = doc.createElement("textarea");
        textarea.className = "editor-textarea";
        textarea.setAttribute("aria-label", `${kindLabel} editor`);
        textarea.spellcheck = false;
        textarea.addEventListener("input", () => {
          currentDisplay = textarea.value;
          syncToolbar();
        });
        pane.append(textarea);
        workspace.append(pane);
        return {
          setText(display: string) {
            textarea.value = display;
          },
          getText() {
            return textarea.value;
          },
          setReadOnly(ro: boolean) {
            textarea.readOnly = ro;
          },
          focus() {
            textarea.focus();
          },
        };
      })();

  editor.setReadOnly(true);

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
    const parseErr = typeof atom.doc.parse_error === "string" ? atom.doc.parse_error : null;
    setParseDiagnostic(parseErr);
    conflictBanner.hidden = true;
    hideConflictConfirm();
    setError(null);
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
        const parseErr = typeof outcome.atom.doc.parse_error === "string" ? outcome.atom.doc.parse_error : null;
        setParseDiagnostic(parseErr);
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

      if (outcome.kind === "schema_invalid") {
        const where = outcome.path ? ` at ${outcome.path}` : "";
        const why = outcome.rule ? `: ${outcome.rule}` : "";
        setError(`Schema check failed${where}${why}.`);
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

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (canEdit && !saving && isDirty()) {
        void performSave(false);
      }
    }
  };
  const win = doc.defaultView;
  win?.addEventListener("keydown", onKeyDown);

  loadInitial();

  return {
    dispose() {
      disposed = true;
      clearWaitTimer();
      win?.removeEventListener("keydown", onKeyDown);
    },
  };
}

// FL13, FL15, FL16, #297: lightweight entry point for `@avioos/editor`.
// Stays minimal (`<= 64 KiB` gzipped even together with `read-markdown.js`), imports ZERO
// CodeMirror in read mode, and lazily loads the reader or editor chunks on demand.

import { createEditorClient, fileKindForType, type AtomRecord, type EditorRunProps } from "./io";
import { ensureStyles, makeBannerIcon } from "./theme";

function mountReadText(container: HTMLElement, atom: AtomRecord): { dispose(): void } {
  const doc = container.ownerDocument;
  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";
  root.dataset.mode = "read";

  const raw = typeof atom.doc.text === "string" ? atom.doc.text : "";
  const display = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n");
  if (display === "") {
    const empty = doc.createElement("p");
    empty.className = "read-empty";
    empty.dataset.role = "read-text";
    empty.textContent = "Empty file.";
    root.append(empty);
  } else {
    const pre = doc.createElement("pre");
    pre.className = "read-text";
    pre.dataset.role = "read-text";
    pre.textContent = display;
    root.append(pre);
  }
  container.append(root);
  return { dispose() {} };
}

function mountLoadError(container: HTMLElement, message: string, onRetry: () => void): void {
  const doc = container.ownerDocument;
  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";

  const banner = doc.createElement("div");
  banner.className = "banner banner-error";
  banner.dataset.role = "error-banner";
  banner.setAttribute("role", "alert");

  const span = doc.createElement("span");
  span.textContent = message;

  const actions = doc.createElement("div");
  actions.className = "banner-actions";
  const retryBtn = doc.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn";
  retryBtn.dataset.role = "retry-load";
  retryBtn.textContent = "Try again";
  retryBtn.addEventListener("click", onRetry);
  actions.append(retryBtn);

  banner.append(makeBannerIcon(doc, "error"), span, actions);
  root.append(banner);
  container.append(root);
}

function createEditorApp(container: HTMLElement, props: EditorRunProps): { dispose(): void } {
  const doc = container.ownerDocument;
  ensureStyles(doc);
  const client = createEditorClient(props);
  let parentOrigin: string | null = null;
  try {
    parentOrigin = new URL(props.api).origin;
  } catch {
    parentOrigin = null;
  }

  let disposed = false;
  let activeHandle: { dispose(): void } | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;

  function clearWait(): void {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function loadChunk<T>(loader: () => Promise<T>): Promise<T> {
    return loader().catch(err => {
      if (parentOrigin !== null) {
        try {
          doc.defaultView?.parent?.postMessage({ atom: "chunk-failed" }, parentOrigin);
        } catch {
          // ignore cross-frame post failure
        }
      }
      throw err;
    });
  }

  function start(): void {
    if (disposed) return;
    activeHandle?.dispose();
    activeHandle = null;
    container.textContent = "";
    clearWait();
    waitTimer = setTimeout(() => {
      if (!disposed && activeHandle === null && container.childElementCount === 0) {
        const p = doc.createElement("p");
        p.className = "loading-state";
        p.textContent = "Loading…";
        container.append(p);
      }
    }, 100);

    const hintedKind = fileKindForType(props.atom.type);

    void (async () => {
      try {
        if (props.mode === "read") {
          // Fast read path: fetch atom in parallel with ONLY the lightweight reader chunk (zero CodeMirror!).
          const readerPromise =
            hintedKind === "markdown"
              ? loadChunk(() => import("./read-markdown"))
              : hintedKind === "json" || hintedKind === "yaml"
                ? loadChunk(() => import("./read-structured"))
                : Promise.resolve(null);
          const [atom, readerMod] = await Promise.all([client.fetchAtom(), readerPromise]);
          if (disposed) return;
          clearWait();
          const kind = fileKindForType(atom.type);
          if (kind === "markdown") {
            const mod = readerMod && "mountReadMarkdown" in readerMod ? readerMod : await loadChunk(() => import("./read-markdown"));
            if (disposed) return;
            activeHandle = mod.mountReadMarkdown(container, atom, { showProperties: props.show?.properties, parentOrigin, canEdit: props.canEdit === true });
          } else if (kind === "json" || kind === "yaml") {
            const mod = readerMod && "mountReadStructured" in readerMod ? readerMod : await loadChunk(() => import("./read-structured"));
            if (disposed) return;
            activeHandle = mod.mountReadStructured(container, atom, kind);
          } else {
            activeHandle = mountReadText(container, atom);
          }
          return;
        }

        if (props.mode === "edit") {
          // Edit path: load atom, draft, and lazy CodeMirror editor chunk in parallel.
          // A failed draft read throws into `mountLoadError` so the editor never opens over an unread draft.
          const [atom, draft, editMod] = await Promise.all([client.fetchAtom(), client.getDraft(), loadChunk(() => import("./edit"))]);
          if (disposed) return;
          clearWait();
          activeHandle = await editMod.mountEditor({
            container,
            client,
            atom,
            initialDraft: draft,
            canEdit: true,
            draftsEnabled: true,
            initialCaret: props.initialCaret,
            parentOrigin,
          });
          return;
        }

        // Legacy omitted-mode opening: check live `atom.edit`; stay in zero-CodeMirror reader when read-only.
        const [atom, canEdit] = await Promise.all([client.fetchAtom(), client.checkCanEdit()]);
        if (disposed) return;
        clearWait();
        if (!canEdit) {
          const kind = fileKindForType(atom.type);
          if (kind === "markdown") {
            const mod = await loadChunk(() => import("./read-markdown"));
            if (disposed) return;
            activeHandle = mod.mountReadMarkdown(container, atom);
          } else if (kind === "json" || kind === "yaml") {
            const mod = await loadChunk(() => import("./read-structured"));
            if (disposed) return;
            activeHandle = mod.mountReadStructured(container, atom, kind);
          } else {
            activeHandle = mountReadText(container, atom);
          }
          return;
        }
        // Legacy omitted-mode tokens are not permitted on `/draft` (FL15); open without draft writes.
        const editMod = await loadChunk(() => import("./edit"));
        if (disposed) return;
        activeHandle = await editMod.mountEditor({ container, client, atom, initialDraft: null, canEdit: true, draftsEnabled: false, parentOrigin });
      } catch (err) {
        if (disposed) return;
        clearWait();
        mountLoadError(container, err instanceof Error ? err.message : "Could not load file.", () => start());
      }
    })();
  }

  start();

  return {
    dispose() {
      disposed = true;
      clearWait();
      activeHandle?.dispose();
      activeHandle = null;
    },
  };
}

export function createApp({ container }: { container: HTMLElement }) {
  return {
    run(props: EditorRunProps) {
      return createEditorApp(container, props);
    },
  };
}

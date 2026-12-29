// FL15, #297: lightweight read-only JSON/YAML view for `@avioos/editor` (zero CodeMirror).
// Shows syntax-highlighted source + collapsible tree (Source/Tree switcher on phone `< 43.75em`,
// split view `>= 43.75em`), without Save/Discard/LF/BOM editing chrome.

import type { AtomRecord } from "./io";
import { makeBannerIcon } from "./theme";
import { renderHighlight, renderTree, type StructuredLanguage } from "./structured";

export function mountReadStructured(
  container: HTMLElement,
  atom: AtomRecord,
  lang: StructuredLanguage,
): { dispose(): void } {
  const doc = container.ownerDocument;
  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";
  root.dataset.mode = "read";

  // Phone-only Source/Tree switcher (`< 43.75em`), hidden via CSS at `>= 43.75em`.
  const bar = doc.createElement("div");
  bar.className = "read-structured-bar";

  const tabs = doc.createElement("div");
  tabs.className = "mode-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", `${lang.toUpperCase()} view`);

  const srcTabId = `read-tab-src-${lang}`;
  const treeTabId = `read-tab-tree-${lang}`;
  const srcPaneId = `read-pane-src-${lang}`;
  const treePaneId = `read-pane-tree-${lang}`;

  const srcTab = doc.createElement("button");
  srcTab.type = "button";
  srcTab.id = srcTabId;
  srcTab.className = "mode-tab";
  srcTab.dataset.role = "tab-source";
  srcTab.setAttribute("role", "tab");
  srcTab.setAttribute("aria-selected", "true");
  srcTab.setAttribute("aria-controls", srcPaneId);
  srcTab.tabIndex = 0;
  srcTab.textContent = "Source";

  const treeTab = doc.createElement("button");
  treeTab.type = "button";
  treeTab.id = treeTabId;
  treeTab.className = "mode-tab";
  treeTab.dataset.role = "tab-tree";
  treeTab.setAttribute("role", "tab");
  treeTab.setAttribute("aria-selected", "false");
  treeTab.setAttribute("aria-controls", treePaneId);
  treeTab.tabIndex = -1;
  treeTab.textContent = "Tree";

  tabs.append(srcTab, treeTab);
  bar.append(tabs);

  const parseErr = typeof atom.doc.parse_error === "string" && atom.doc.parse_error.trim() !== "" ? atom.doc.parse_error : null;
  let parseBanner: HTMLElement | null = null;
  if (parseErr !== null) {
    parseBanner = doc.createElement("div");
    parseBanner.className = "banner banner-warn";
    parseBanner.dataset.role = "parse-banner";
    parseBanner.setAttribute("role", "status");
    const msg = doc.createElement("span");
    msg.textContent = `Parse note: ${parseErr}`;
    parseBanner.append(makeBannerIcon(doc, "warn"), msg);
  }

  const workspace = doc.createElement("main");
  workspace.className = "workspace workspace-split";

  const srcPane = doc.createElement("section");
  srcPane.id = srcPaneId;
  srcPane.className = "pane pane-edit";
  srcPane.dataset.role = "pane-source";
  srcPane.setAttribute("role", "tabpanel");
  srcPane.setAttribute("aria-labelledby", srcTabId);

  const pre = doc.createElement("pre");
  pre.className = "read-structured-pre";
  pre.dataset.role = "source-view";
  srcPane.append(pre);

  const treePane = doc.createElement("section");
  treePane.id = treePaneId;
  treePane.className = "pane pane-tree tree-pane pane-inactive";
  treePane.dataset.role = "pane-tree";
  treePane.setAttribute("role", "tabpanel");
  treePane.setAttribute("aria-labelledby", treeTabId);

  workspace.append(srcPane, treePane);
  if (parseBanner !== null) root.append(bar, parseBanner, workspace);
  else root.append(bar, workspace);
  container.append(root);

  const raw = typeof atom.doc.text === "string" ? atom.doc.text : "";
  const display = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n");
  if (display === "") {
    pre.textContent = "";
    const empty = doc.createElement("p");
    empty.className = "read-empty";
    empty.textContent = "Empty file.";
    srcPane.replaceChildren(empty);
  } else {
    renderHighlight(pre, display, lang);
  }
  renderTree(treePane, display, lang);

  function setTab(mode: "source" | "tree"): void {
    const isSrc = mode === "source";
    srcTab.setAttribute("aria-selected", isSrc ? "true" : "false");
    treeTab.setAttribute("aria-selected", isSrc ? "false" : "true");
    srcTab.tabIndex = isSrc ? 0 : -1;
    treeTab.tabIndex = isSrc ? -1 : 0;
    srcPane.classList.toggle("pane-inactive", !isSrc);
    treePane.classList.toggle("pane-inactive", isSrc);
  }

  srcTab.addEventListener("click", () => setTab("source"));
  treeTab.addEventListener("click", () => setTab("tree"));
  tabs.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const nextMode =
        event.key === "Home"
          ? "source"
          : event.key === "End"
            ? "tree"
            : srcTab.getAttribute("aria-selected") === "true"
              ? "tree"
              : "source";
      setTab(nextMode);
      (nextMode === "source" ? srcTab : treeTab).focus();
    }
  });

  return { dispose() {} };
}

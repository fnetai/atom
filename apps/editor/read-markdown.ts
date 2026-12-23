// FL16, #297: lightweight read-only Markdown view for `@avioos/editor`.
// Renders ONLY the DOMPurify-sanitized rendered text (no toolbar, no Write/Save/LF/BOM chrome,
// no CodeMirror loaded; works identically on phone, tablet, and desktop).

import { splitFrontmatter } from "./frontmatter";
import type { AtomRecord } from "./io";
import { createMarkdownRenderer, formatDisplayLinkUrl, HEADING_ID_PREFIX, slugifyHeading } from "./sanitize";
import { ensureMarkdownStyles } from "./styles";

export function mountReadMarkdown(container: HTMLElement, atom: AtomRecord): { dispose(): void } {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  ensureMarkdownStyles(doc);

  const renderer = win !== null ? createMarkdownRenderer(win) : null;
  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";
  root.dataset.mode = "read";

  // Safe in-app link bar for external/mailto addresses and missing `#section` anchors (SH8 has no allow-popups).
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

  const article = doc.createElement("article");
  article.className = "md-preview";
  article.dataset.role = "preview-content";

  root.append(linkBar, article);
  container.append(root);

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

  const raw = typeof atom.doc.text === "string" ? atom.doc.text : "";
  const normalized = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n");
  const { body } = splitFrontmatter(normalized);

  if (body.trim() === "") {
    const empty = doc.createElement("p");
    empty.className = "md-empty";
    empty.textContent = "Empty note.";
    article.append(empty);
  } else if (renderer === null) {
    article.textContent = body;
  } else {
    article.innerHTML = renderer.render(body);
    const taken = new Set<string>();
    for (const heading of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const base = slugifyHeading(heading.textContent ?? "");
      let slug = base;
      let n = 2;
      while (taken.has(slug)) slug = `${base}-${n++}`;
      taken.add(slug);
      heading.id = `${HEADING_ID_PREFIX}${slug}`;
    }
  }

  linkCopyBtn.addEventListener("click", () => void copyCurrentLink());
  linkCloseBtn.addEventListener("click", () => closeLinkBar(true));
  linkUrlInput.addEventListener("focus", () => linkUrlInput.select());
  linkBar.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLinkBar(true);
    }
  });

  article.addEventListener("click", event => {
    const targetEl = event.target instanceof Element ? event.target : null;
    const link = targetEl?.closest("a[href]") as HTMLAnchorElement | null;
    if (link === null || !article.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      let rawFrag = href.slice(1);
      try {
        rawFrag = decodeURIComponent(rawFrag);
      } catch {}
      const wantedId = rawFrag.startsWith(HEADING_ID_PREFIX) ? rawFrag : `${HEADING_ID_PREFIX}${slugifyHeading(rawFrag)}`;
      let headingTarget: HTMLElement | null = null;
      for (const h of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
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

  return { dispose() {} };
}

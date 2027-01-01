// GR1, GR2, GR4, d7: browser-safe wiki-link scanner and post-DOMPurify DOM hydration for
// `@avioos/editor`'s read-only Markdown view.
// Security invariants:
// - Runs strictly on text nodes after DOMPurify sanitization (never loosens `sanitize.ts`).
// - Uses `createElement` + `textContent` inside `<bdi dir="auto">` (never `innerHTML`).
// - Frame state is strictly `"pending"` / `"resolved"` / `"unresolved"` (dashed ONLY when the
//   shell reports `complete: true`). Missing and closed targets share identical markup, styles,
//   and accessible labels, and nothing inside the frame mentions creating a note.

import { fold } from "../../src/shared/fold";

export const WIKI_LINK_MAX_PER_NOTE = 500;
export const WIKI_LINK_KEY_MAX_BYTES = 255;
export const WIKI_TARGET_PREFOLD_MAX = 512;
export const WIKI_SPAN_MAX = 2048;

const WIKI_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SKIP_TAGS = new Set(["CODE", "PRE", "A", "KBD", "SAMP", "BUTTON", "SCRIPT", "STYLE"]);
const utf8 = new TextEncoder();

export interface ParsedWikiLink {
  readonly key: string;
  readonly name: string;
  readonly display: string;
}

export interface WikiLinkMatch {
  readonly start: number;
  readonly end: number;
  readonly link: ParsedWikiLink;
}

export interface WikiLinkNode {
  readonly el: HTMLButtonElement;
  readonly key: string;
  readonly name: string;
  readonly display: string;
}

export interface HydratedWikiLinksResult {
  readonly links: WikiLinkNode[];
  readonly byElement: WeakMap<HTMLButtonElement, WikiLinkNode>;
}

function hasEmptyPathStep(path: string): boolean {
  const parts = path.split("/");
  if (parts.length <= 1) return false;
  let allEmpty = true;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg.length > 0) allEmpty = false;
    else if (i >= 1) return true;
  }
  return allEmpty;
}

function splitAlias(raw: string): { targetPart: string; alias: string | null } {
  const pipe = raw.indexOf("|");
  if (pipe < 0) return { targetPart: raw, alias: null };
  const escaped = pipe > 0 && raw.charCodeAt(pipe - 1) === 92;
  return {
    targetPart: escaped ? raw.slice(0, pipe - 1) : raw.slice(0, pipe),
    alias: raw.slice(pipe + 1),
  };
}

/**
 * Parses the inner body of a `[[...]]` or `![[...]]` wiki-link using the same target rules as
 * `src/kernel/links.ts`. Heading suffixes like `Plan#Goals` resolve by `Plan` while keeping
 * `Plan#Goals` as the visible display text when no alias is provided.
 */
export function parseWikiLinkInner(rawInner: string): ParsedWikiLink | null {
  const { targetPart, alias } = splitAlias(rawInner);
  let rawTargetPart = targetPart.trim();
  if (rawTargetPart.endsWith("\\")) rawTargetPart = rawTargetPart.slice(0, -1).trim();
  if (rawTargetPart.length === 0 || rawTargetPart.startsWith("#") || rawTargetPart.startsWith("//")) {
    return null;
  }
  if (WIKI_SCHEME_RE.test(rawTargetPart)) return null;

  const hash = rawTargetPart.indexOf("#");
  const target = hash >= 0 ? rawTargetPart.slice(0, hash).trim() : rawTargetPart;
  if (target.length === 0) return null;
  if (target.includes("/") && hasEmptyPathStep(target)) return null;
  if (target.includes("\n") || target.includes("\r") || CONTROL_CHAR_RE.test(target)) return null;
  if (!target.isWellFormed()) return null;
  if (target.length > WIKI_TARGET_PREFOLD_MAX) return null;

  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > WIKI_LINK_KEY_MAX_BYTES) return null;

  const trimmedAlias = alias !== null ? alias.trim() : "";
  const display = trimmedAlias.length > 0 ? trimmedAlias : rawTargetPart;
  return { key, name: target, display };
}

/**
 * Scans a single plain-text string for valid `[[...]]` and `![[...]]` spans without crossing
 * line breaks. Runs of three or more closing brackets (e.g. `[[[Nested]]]`) consume the last
 * `]]` pair so inner brackets stay inside the link name.
 */
export function scanWikiLinksInText(text: string): WikiLinkMatch[] {
  const out: WikiLinkMatch[] = [];
  if (!text.includes("[[")) return out;

  let pos = 0;
  let nextClose = -1;
  let closeEnd = -1;
  let nextNl = -1;
  let nextCr = -1;
  let nlSearched = false;
  let crSearched = false;

  while (pos < text.length) {
    const open = text.indexOf("[[", pos);
    if (open < 0) break;

    const innerStart = open + 2;
    if (nextClose < innerStart) {
      nextClose = text.indexOf("]]", innerStart);
      if (nextClose < 0) break;
      closeEnd = nextClose;
      while (closeEnd + 2 < text.length && text.charCodeAt(closeEnd + 2) === 93) {
        closeEnd++;
      }
    }

    if (!nlSearched || (nextNl >= 0 && nextNl < innerStart)) {
      nextNl = text.indexOf("\n", innerStart);
      nlSearched = true;
    }
    if (!crSearched || (nextCr >= 0 && nextCr < innerStart)) {
      nextCr = text.indexOf("\r", innerStart);
      crSearched = true;
    }
    const lineEnd =
      nextNl >= 0 && nextCr >= 0 ? Math.min(nextNl, nextCr) : nextNl >= 0 ? nextNl : nextCr;
    if (lineEnd >= 0 && lineEnd < nextClose) {
      pos = lineEnd + 1;
      continue;
    }

    if (closeEnd - innerStart > WIKI_SPAN_MAX) {
      // Skip directly into the trailing bounded window before this `]]`, keeping room for a leading `!`.
      const jump = closeEnd - WIKI_SPAN_MAX - 3;
      pos = jump > innerStart ? jump : innerStart;
      continue;
    }

    const inner = text.slice(innerStart, closeEnd);
    const link = parseWikiLinkInner(inner);
    if (link === null) {
      pos = innerStart;
      continue;
    }

    const start = open > pos && text.charCodeAt(open - 1) === 33 ? open - 1 : open;
    out.push({ start, end: closeEnd + 2, link });
    pos = closeEnd + 2;
  }

  return out;
}

function isInsideSkippedElement(node: Node, root: HTMLElement): boolean {
  let cur: Node | null = node.parentNode;
  while (cur !== null && cur !== root) {
    if (cur.nodeType === 1 && SKIP_TAGS.has((cur as Element).tagName.toUpperCase())) {
      return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

function labelForState(display: string, state: "pending" | "resolved" | "unresolved"): string {
  if (state === "resolved") return `${display}, opens note`;
  if (state === "unresolved") return `${display}, no note you can open`;
  return `${display}, checking note link`;
}

/**
 * Replaces valid wiki-link text spans inside `article` with native `<button>` elements in
 * reading order, respecting the 500 unique-key cap and skipping code/link/interactive elements.
 */
export function hydrateWikiLinks(article: HTMLElement, doc: Document = article.ownerDocument): HydratedWikiLinksResult {
  const textNodes: Text[] = [];
  const walker = doc.createTreeWalker(article, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const val = node.nodeValue;
    if (val === null || !val.includes("[[")) continue;
    if (isInsideSkippedElement(node, article)) continue;
    textNodes.push(node as Text);
  }

  const links: WikiLinkNode[] = [];
  const byElement = new WeakMap<HTMLButtonElement, WikiLinkNode>();
  const seenKeys = new Set<string>();

  for (const textNode of textNodes) {
    const text = textNode.nodeValue ?? "";
    const matches = scanWikiLinksInText(text);
    if (matches.length === 0) continue;

    let anyReplaced = false;
    const frag = doc.createDocumentFragment();
    let cursor = 0;

    for (const match of matches) {
      const { link } = match;
      if (!seenKeys.has(link.key)) {
        if (seenKeys.size >= WIKI_LINK_MAX_PER_NOTE) continue;
        seenKeys.add(link.key);
      }

      if (match.start > cursor) {
        frag.append(doc.createTextNode(text.slice(cursor, match.start)));
      }

      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "md-wiki-link";
      btn.dataset.role = "wiki-link";
      btn.dataset.wikiState = "pending";
      btn.dataset.wikiKey = link.key;
      btn.setAttribute("aria-label", labelForState(link.display, "pending"));

      const bdi = doc.createElement("bdi");
      bdi.setAttribute("dir", "auto");
      bdi.textContent = link.display;
      btn.append(bdi);

      frag.append(btn);
      const entry: WikiLinkNode = { el: btn, key: link.key, name: link.name, display: link.display };
      links.push(entry);
      byElement.set(btn, entry);
      cursor = match.end;
      anyReplaced = true;
    }

    if (!anyReplaced) continue;
    if (cursor < text.length) {
      frag.append(doc.createTextNode(text.slice(cursor)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }

  return { links, byElement };
}

/**
 * Updates hydrated wiki-link states in place (never replacing DOM nodes so keyboard focus stays
 * intact). Unresolved links turn dashed strictly when `complete === true`.
 */
export function applyWikiLinksState(
  links: readonly WikiLinkNode[],
  resolved: ReadonlySet<string>,
  complete: boolean,
): void {
  for (const item of links) {
    const state: "pending" | "resolved" | "unresolved" = resolved.has(item.key)
      ? "resolved"
      : complete
        ? "unresolved"
        : "pending";
    item.el.dataset.wikiState = state;
    item.el.setAttribute("aria-label", labelForState(item.display, state));
  }
}

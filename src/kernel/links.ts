// GR1, GR2, GR3: pure Markdown wiki-link and path-link parser (zero store or I/O dependencies).
// Extracts `[[Name]]`, `[[Name|Display]]`, and `[label](target)` from note text while skipping
// fenced code blocks, inline code spans, images, external schemes, and fragments.

import { fold } from "./fold";

/** GR3: parser version fingerprint stored by the background link sweep (`store['link_parser']`). */
export const LINK_PARSER_FINGERPRINT = "links-v1";

/** GR1: maximum unique link anchors kept per note; link 501 and beyond stay plain text. */
export const LINK_MAX_PER_NOTE = 500;

/** GR1: maximum UTF-8 byte length of a folded `anchor_key`. */
export const LINK_KEY_MAX_BYTES = 255;

export type ParsedLinkKind = "wiki" | "markdown";

export interface ParsedLink {
  /** Folded written target stored as `anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written target (`%20` decoded for Markdown path links; alias removed for `[[Name|Display]]`). */
  readonly target: string;
  /** True when `target` contains `/` (resolved relative to the note's folder; never woken by name). */
  readonly isPath: boolean;
  /** Source link syntax. */
  readonly kind: ParsedLinkKind;
}

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const ENCODED_SPACE_RE = /%20/gi;
const utf8 = new TextEncoder();

function isEscaped(text: string, pos: number): boolean {
  let backslashes = 0;
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) backslashes++;
  return (backslashes & 1) === 1;
}

function stripFragmentAndQuery(raw: string, stripQuery: boolean): string {
  const hash = raw.indexOf("#");
  let out = hash >= 0 ? raw.slice(0, hash) : raw;
  if (stripQuery) {
    const q = out.indexOf("?");
    if (q >= 0) out = out.slice(0, q);
  }
  return out;
}

/**
 * GR1, GR2: normalizes a raw written link target into `{ key, target, isPath }`, or returns `null`
 * for empty, external, fragment-only, or overlong (`> 255` UTF-8 bytes) targets.
 */
export function normalizeLinkTarget(rawTarget: string, kind: ParsedLinkKind): Omit<ParsedLink, "kind"> | null {
  let target = rawTarget.trim();
  if (target.length === 0) return null;

  if (kind === "markdown") {
    if (target.startsWith("<") && target.endsWith(">")) {
      target = target.slice(1, -1).trim();
    }
    if (target.length === 0 || target.startsWith("#") || target.startsWith("?") || target.startsWith("//")) return null;
    if (SCHEME_RE.test(target)) return null;
    target = stripFragmentAndQuery(target, true).replace(ENCODED_SPACE_RE, " ").trim();
  } else {
    const pipe = target.indexOf("|");
    if (pipe >= 0) target = target.slice(0, pipe);
    target = target.trim();
    if (target.length === 0 || target.startsWith("#") || target.startsWith("//")) return null;
    if (SCHEME_RE.test(target)) return null;
    target = stripFragmentAndQuery(target, false).trim();
  }

  if (target.length === 0) return null;
  if (target.includes("\n") || target.includes("\r") || target.includes("\0")) return null;

  const isPath = target.includes("/");
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > LINK_KEY_MAX_BYTES) return null;
  return { key, target, isPath };
}

/**
 * Advances past a fenced code block starting at line-start index `i`, returning the index right
 * after the closing fence line (or `text.length` if unclosed).
 */
function skipFence(text: string, i: number): number {
  const ch = text.charCodeAt(i);
  let len = 0;
  while (i + len < text.length && text.charCodeAt(i + len) === ch) len++;
  let pos = text.indexOf("\n", i + len);
  if (pos < 0) return text.length;
  pos++;
  while (pos < text.length) {
    let lead = pos;
    let spaces = 0;
    while (lead < text.length && text.charCodeAt(lead) === 32 && spaces < 3) {
      lead++;
      spaces++;
    }
    if (text.charCodeAt(lead) === ch) {
      let run = 0;
      while (lead + run < text.length && text.charCodeAt(lead + run) === ch) run++;
      if (run >= len) {
        let tail = lead + run;
        while (tail < text.length && (text.charCodeAt(tail) === 32 || text.charCodeAt(tail) === 9 || text.charCodeAt(tail) === 13)) {
          tail++;
        }
        if (tail >= text.length || text.charCodeAt(tail) === 10) {
          return tail < text.length ? tail + 1 : text.length;
        }
      }
    }
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
  }
  return text.length;
}

/** Skips a Markdown inline code span opening with `ticks` backticks at index `i`. */
function skipInlineCode(text: string, i: number): number {
  let ticks = 0;
  while (i + ticks < text.length && text.charCodeAt(i + ticks) === 96) ticks++;
  let pos = i + ticks;
  while (pos < text.length) {
    const next = text.indexOf("`", pos);
    if (next < 0) return i + ticks;
    let run = 0;
    while (next + run < text.length && text.charCodeAt(next + run) === 96) run++;
    if (run === ticks) return next + run;
    pos = next + run;
  }
  return i + ticks;
}

/** Reads a Markdown link destination starting right after `(` (handles `<...>` and balanced parens). */
function readMarkdownDestination(text: string, start: number): { raw: string; end: number } | null {
  let i = start;
  while (i < text.length && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
  if (i >= text.length) return null;
  if (text.charCodeAt(i) === 60) {
    // Angle-bracket destination: <...>
    const close = text.indexOf(">", i + 1);
    if (close < 0) return null;
    const raw = text.slice(i, close + 1);
    if (raw.includes("\n") || raw.includes("\r")) return null;
    const paren = text.indexOf(")", close + 1);
    if (paren < 0) return null;
    const between = text.slice(close + 1, paren);
    if (between.includes("\n")) return null;
    return { raw, end: paren + 1 };
  }
  let depth = 0;
  let destEnd = -1;
  let end = -1;
  for (let p = i; p < text.length; p++) {
    const c = text.charCodeAt(p);
    if (c === 10 || c === 13) return null;
    if (c === 92 && p + 1 < text.length) {
      p++;
      continue;
    }
    if (c === 40) {
      depth++;
      continue;
    }
    if (c === 41) {
      if (depth === 0) {
        if (destEnd < 0) destEnd = p;
        end = p + 1;
        break;
      }
      depth--;
      continue;
    }
    if ((c === 32 || c === 9) && depth === 0 && destEnd < 0) {
      destEnd = p;
    }
  }
  if (end < 0 || destEnd < 0) return null;
  return { raw: text.slice(i, destEnd), end };
}

/**
 * Skips optional BOM and top-of-file YAML front matter (`---`..`---`/`...`), matching
 * `parseMarkdownHeadings` in `src/kernel/text.ts`. Unclosed front matter skips to EOF.
 */
function skipFrontmatter(text: string): number {
  const len = text.length;
  let pos = text.startsWith("\uFEFF") ? 1 : 0;
  if (!text.startsWith("---\n", pos) && !text.startsWith("---\r\n", pos)) return pos;
  const openLen = text[pos + 3] === "\r" ? 5 : 4;
  let scan = pos + openLen;
  while (scan <= len) {
    const nl = text.indexOf("\n", scan);
    const lineEnd = nl === -1 ? len : nl;
    const rawEnd = lineEnd > scan && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const line = text.slice(scan, rawEnd);
    if (line === "---" || line === "...") {
      return nl === -1 ? len : nl + 1;
    }
    if (nl === -1) return len;
    scan = nl + 1;
  }
  return len;
}

/**
 * GR1, GR2: extracts up to `LINK_MAX_PER_NOTE` (`500`) unique links from Markdown text in a single
 * linear pass, deduplicated by folded `anchor_key` in first-occurrence order.
 */
export function parseLinks(text: string, limit: number = LINK_MAX_PER_NOTE): ParsedLink[] {
  if (text.length === 0 || limit <= 0) return [];
  const out: ParsedLink[] = [];
  const seen = new Set<string>();
  const add = (raw: string, kind: ParsedLinkKind): void => {
    if (out.length >= limit) return;
    const norm = normalizeLinkTarget(raw, kind);
    if (norm === null || seen.has(norm.key)) return;
    seen.add(norm.key);
    out.push({ ...norm, kind });
  };

  let i = skipFrontmatter(text);
  let lineStart = true;
  let lineEnd = -1;
  let nextWikiClose = -1;
  let nextWikiOpen = -1;
  let nextMdClose = -1;
  let nextCloseParen = -1;
  const ensureLine = (pos: number): void => {
    if (lineEnd < pos) {
      const nl = text.indexOf("\n", pos);
      lineEnd = nl < 0 ? text.length : nl;
      nextWikiClose = -1;
      nextWikiOpen = -1;
      nextMdClose = -1;
      nextCloseParen = -1;
    }
  };
  while (i < text.length && out.length < limit) {
    if (lineStart) {
      let lead = i;
      let spaces = 0;
      while (lead < text.length && text.charCodeAt(lead) === 32 && spaces < 3) {
        lead++;
        spaces++;
      }
      const fc = text.charCodeAt(lead);
      if (fc === 96 || fc === 126) {
        let run = 0;
        while (lead + run < text.length && text.charCodeAt(lead + run) === fc) run++;
        if (run >= 3) {
          i = skipFence(text, lead);
          lineEnd = -1;
          lineStart = true;
          continue;
        }
      }
      lineStart = false;
    }

    const c = text.charCodeAt(i);
    if (c === 10) {
      lineStart = true;
      i++;
      continue;
    }
    if (c === 96 && !isEscaped(text, i)) {
      i = skipInlineCode(text, i);
      continue;
    }
    if (c === 91 && !isEscaped(text, i)) {
      ensureLine(i);
      // Wiki-link: [[target]] or [[target|display]] (do not swallow a later `[[` on the same line)
      if (text.charCodeAt(i + 1) === 91) {
        if (nextWikiClose < i + 2 && nextWikiClose !== -2) {
          const found = text.indexOf("]]", i + 2);
          nextWikiClose = found < 0 || found >= lineEnd ? -2 : found;
        }
        if (nextWikiClose > i + 2) {
          if (nextWikiOpen < i + 2 && nextWikiOpen !== -2) {
            const found = text.indexOf("[[", i + 2);
            nextWikiOpen = found < 0 || found >= lineEnd ? -2 : found;
          }
          if (nextWikiOpen < 0 || nextWikiClose < nextWikiOpen) {
            add(text.slice(i + 2, nextWikiClose), "wiki");
            i = nextWikiClose + 2;
            continue;
          }
        }
        i += 2;
        continue;
      }
      // Markdown link or image: `[label](target)` / `![alt](target)` (images skip their destination too)
      const isImage = i > 0 && text.charCodeAt(i - 1) === 33 && !isEscaped(text, i - 1);
      if (nextMdClose === -2) {
        i++;
        continue;
      }
      let closeBracket = -1;
      for (let p = i + 1; p < lineEnd; p++) {
        const bc = text.charCodeAt(p);
        if (bc === 13) break;
        if (bc === 92 && p + 1 < lineEnd) {
          p++;
          continue;
        }
        if (bc === 96) {
          p = skipInlineCode(text, p) - 1;
          continue;
        }
        if (bc === 93) {
          closeBracket = p;
          break;
        }
      }
      if (closeBracket < 0) nextMdClose = -2;
      if (closeBracket > i && text.charCodeAt(closeBracket + 1) === 40) {
        if (nextCloseParen < closeBracket + 2 && nextCloseParen !== -2) {
          const found = text.indexOf(")", closeBracket + 2);
          nextCloseParen = found < 0 || found >= lineEnd ? -2 : found;
        }
        if (nextCloseParen >= 0) {
          const dest = readMarkdownDestination(text, closeBracket + 2);
          if (dest !== null) {
            if (!isImage) add(dest.raw, "markdown");
            i = dest.end;
            continue;
          }
        }
      }
    }
    i++;
  }
  return out;
}

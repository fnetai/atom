// GR9: pure quoted-title extractor for Markdown notes built on `Bun.markdown.html` and
// `guardMarkdownInput` / `stripFrontmatter` from `./links`.
//
// Extracts single-line `"..."` and `“...”` spans from prose (ignoring frontmatter, code blocks,
// inline code, links, wiki-links, and Markdown-emitted HTML tag attributes such as `<a>`, `<img>`,
// and `<x-wikilink>`). Raw HTML stays literal text under `noHtmlBlocks`/`noHtmlSpans`, matching
// `src/kernel/links.ts`. Deduplicated by folded key and capped at `64` unique spans per note.

import { fold } from "./fold";
import { LINK_KEY_MAX_BYTES, stripFrontmatter } from "./links";
import { guardMarkdownInput } from "./links-guard";

/** GR9: maximum unique quoted spans kept per note. */
export const QUOTE_MAX_PER_ATOM = 64;

/** GR9: minimum Unicode code points in a trimmed quoted span. */
export const QUOTE_MIN_CP = 3;

const TARGET_PREFOLD_MAX = 512;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HTML_ENTITY_RE = /&(?:#x([0-9A-Fa-f]+)|#([0-9]+)|([A-Za-z]+));/g;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const utf8 = new TextEncoder();

const SKIP_TAGS = new Set(["code", "pre", "a", "x-wikilink"]);
const INLINE_PASSTHROUGH_TAGS = new Set(["em", "strong", "del", "s", "b", "i", "u", "mark", "small", "sub", "sup"]);

export interface ParsedQuote {
  /** Folded quoted text stored as `atom_edge.anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written text inside quotation marks. */
  readonly target: string;
}

export interface ExtractQuotesOptions {
  limit?: number;
  truncated?: boolean;
}

function unescapeHtmlText(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(HTML_ENTITY_RE, (full, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? full;
    const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return "\u0001";
    }
    return String.fromCodePoint(cp);
  });
}

function isLetterOrDigitBefore(line: string, idx: number): boolean {
  if (idx <= 0) return false;
  const c = line.charCodeAt(idx - 1);
  if (c >= 0xdc00 && c <= 0xdfff && idx >= 2) {
    const h = line.charCodeAt(idx - 2);
    if (h >= 0xd800 && h <= 0xdbff) {
      return LETTER_OR_DIGIT_RE.test(line.slice(idx - 2, idx));
    }
  }
  return LETTER_OR_DIGIT_RE.test(line[idx - 1]!);
}

function isLetterOrDigitAfter(line: string, idx: number): boolean {
  if (idx + 1 >= line.length) return false;
  const c = line.charCodeAt(idx + 1);
  if (c >= 0xd800 && c <= 0xdbff && idx + 2 < line.length) {
    const l = line.charCodeAt(idx + 2);
    if (l >= 0xdc00 && l <= 0xdfff) {
      return LETTER_OR_DIGIT_RE.test(line.slice(idx + 1, idx + 3));
    }
  }
  return LETTER_OR_DIGIT_RE.test(line[idx + 1]!);
}

function normalizeQuoteSpan(raw: string): ParsedQuote | null {
  let target = raw.trim();
  if (
    (target.endsWith(".") && !target.endsWith("..")) ||
    (target.endsWith(",") && !target.endsWith(",,"))
  ) {
    target = target.slice(0, -1).trimEnd();
  }
  if (target.length === 0 || target.length > TARGET_PREFOLD_MAX) return null;
  if (target.includes("/") || target.includes("\n") || target.includes("\r") || CONTROL_CHAR_RE.test(target)) return null;
  if (!target.isWellFormed()) return null;
  if ([...target].length < QUOTE_MIN_CP) return null;
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > LINK_KEY_MAX_BYTES) return null;
  return { key, target };
}

function scanQuotedRun(
  run: string,
  limit: number,
  seen: Set<string>,
  out: ParsedQuote[],
): void {
  if (out.length >= limit || (!run.includes('"') && !run.includes("\u201c"))) return;
  const lines = run.split(/\r?\n/);
  for (const line of lines) {
    if (out.length >= limit) break;
    let i = 0;
    let noMoreStraight = false;
    let noMoreCurly = false;
    const len = line.length;
    while (i < len && out.length < limit) {
      const ch = line.charCodeAt(i);
      if (ch === 0x22 /* " */ && !noMoreStraight) {
        if (isLetterOrDigitBefore(line, i)) {
          i++;
          continue;
        }
        let close = -1;
        let searchFrom = i + 1;
        while (searchFrom < len) {
          const found = line.indexOf('"', searchFrom);
          if (found < 0) break;
          if (!isLetterOrDigitAfter(line, found)) {
            close = found;
            break;
          }
          searchFrom = found + 1;
        }
        if (close < 0) {
          noMoreStraight = true;
          i++;
          continue;
        }
        const parsed = normalizeQuoteSpan(line.slice(i + 1, close));
        if (parsed !== null && !seen.has(parsed.key)) {
          seen.add(parsed.key);
          out.push(parsed);
        }
        i = close + 1;
        continue;
      }
      if (ch === 0x201c /* “ */ && !noMoreCurly) {
        const close = line.indexOf("\u201d", i + 1);
        if (close < 0) {
          noMoreCurly = true;
          i++;
          continue;
        }
        const parsed = normalizeQuoteSpan(line.slice(i + 1, close));
        if (parsed !== null && !seen.has(parsed.key)) {
          seen.add(parsed.key);
          out.push(parsed);
        }
        i = close + 1;
        continue;
      }
      i++;
    }
  }
}

/**
 * GR9: extracts up to `QUOTE_MAX_PER_ATOM` (`64`) unique single-line `"..."` and `“...”` spans
 * from Markdown prose (excluding frontmatter, code, links, wiki-links, and HTML attributes).
 */
export function extractQuotedTitles(text: string, options?: ExtractQuotesOptions): ParsedQuote[] {
  const limit = options?.limit ?? QUOTE_MAX_PER_ATOM;
  const truncated = options?.truncated ?? false;
  if (text.length === 0 || limit <= 0) return [];
  if (!text.includes('"') && !text.includes("\u201c")) return [];

  let body = stripFrontmatter(text, truncated);
  if (body.length === 0) return [];
  if (!body.isWellFormed()) body = body.replace(LONE_SURROGATE_RE, "\u0001");

  const guarded = guardMarkdownInput(body);
  const html = Bun.markdown.html(guarded.text, {
    wikiLinks: true,
    noHtmlBlocks: true,
    noHtmlSpans: true,
    tables: guarded.tables,
  });

  const out: ParsedQuote[] = [];
  const seen = new Set<string>();
  let codeDepth = 0;
  let preDepth = 0;
  let aDepth = 0;
  let wikiDepth = 0;
  const inSkip = (): boolean => codeDepth > 0 || preDepth > 0 || aDepth > 0 || wikiDepth > 0;
  let buf = "";

  const flush = (): void => {
    if (buf.length === 0) return;
    scanQuotedRun(buf, limit, seen, out);
    buf = "";
  };

  let p = 0;
  const len = html.length;
  while (p < len && out.length < limit) {
    const lt = html.indexOf("<", p);
    if (lt < 0) {
      if (!inSkip()) buf += unescapeHtmlText(html.slice(p));
      break;
    }
    if (lt > p && !inSkip()) {
      buf += unescapeHtmlText(html.slice(p, lt));
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) break;
    const rawTag = html.slice(lt + 1, gt).trim();
    p = gt + 1;
    if (rawTag.length === 0) continue;

    const isClosing = rawTag.charCodeAt(0) === 0x2f /* / */;
    const nameStart = isClosing ? 1 : 0;
    let nameEnd = nameStart;
    while (nameEnd < rawTag.length) {
      const c = rawTag.charCodeAt(nameEnd);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2f) break;
      nameEnd++;
    }
    const tagName = rawTag.slice(nameStart, nameEnd).toLowerCase();
    const isSelfClosing = !isClosing && rawTag.charCodeAt(rawTag.length - 1) === 0x2f;

    if (SKIP_TAGS.has(tagName)) {
      if (isClosing) {
        if (tagName === "code" && codeDepth > 0) codeDepth--;
        else if (tagName === "pre" && preDepth > 0) preDepth--;
        else if (tagName === "a" && aDepth > 0) aDepth--;
        else if (tagName === "x-wikilink" && wikiDepth > 0) wikiDepth--;
      } else if (!isSelfClosing) {
        flush();
        if (tagName === "code") codeDepth++;
        else if (tagName === "pre") preDepth++;
        else if (tagName === "a") aDepth++;
        else if (tagName === "x-wikilink") wikiDepth++;
      } else {
        flush();
      }
      continue;
    }

    if (INLINE_PASSTHROUGH_TAGS.has(tagName)) {
      continue;
    }

    // Block / break boundary: flush buffer so quotes never cross blocks.
    flush();
  }
  flush();
  return out;
}

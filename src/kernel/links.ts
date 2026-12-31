// GR1, GR2, GR3: pure Markdown wiki-link and path-link parser (zero store or I/O dependencies).
// Extracts `[[Name]]`, `[[Name|Display]]`, and `[label](target)` from note text in guaranteed
// linear time O(N), skipping YAML frontmatter, fenced code blocks, inline code spans (bounded to
// their paragraph), images, external schemes, and fragments.

import { fold } from "./fold";

/** GR3: parser version fingerprint stored by the background link sweep (`store['link_parser']`). */
export const LINK_PARSER_FINGERPRINT = "links-v1";

/** GR1: maximum unique link anchors kept per note; link 501 and beyond stay plain text. */
export const LINK_MAX_PER_NOTE = 500;

/** GR1: maximum UTF-8 byte length of a folded `anchor_key`. */
export const LINK_KEY_MAX_BYTES = 255;

/** Upper bound on raw destination bytes scanned before giving up on a malformed link destination. */
const DEST_RAW_MAX = 4096;

export type ParsedLinkKind = "wiki" | "markdown";

export interface ParsedLink {
  /** Folded written target stored as `anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written target (percent-decoded & unescaped for Markdown links; alias removed for `[[Name|Display]]`). */
  readonly target: string;
  /** True when `target` contains `/` (resolved relative to the note's folder; never woken by name). */
  readonly isPath: boolean;
  /** Source link syntax. */
  readonly kind: ParsedLinkKind;
}

const MD_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIKI_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const ASCII_PUNCT_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

/** Splits a wiki-link body on its first `|` separator, reading table-escaped `\|` as the separator too. */
function splitWikiAlias(raw: string): string {
  const pipe = raw.indexOf("|");
  if (pipe < 0) return raw;
  return pipe > 0 && raw.charCodeAt(pipe - 1) === 92 ? raw.slice(0, pipe - 1) : raw.slice(0, pipe);
}

/**
 * Decodes a Markdown destination segment-by-segment: malformed `%` escapes stay as written,
 * backslash escapes of ASCII punctuation are undone, and any segment containing `/` or a control
 * character after decoding rejects the link.
 */
function decodeMarkdownDestination(raw: string): string | null {
  const parts = raw.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let seg = parts[i]!;
    if (seg.includes("%")) {
      try {
        seg = decodeURIComponent(seg);
      } catch {
        // Keep malformed percent sequences as written.
      }
      if (seg.includes("/")) return null;
    }
    if (seg.includes("\\")) {
      seg = seg.replace(ASCII_PUNCT_RE, "$1");
      if (seg.includes("/")) return null;
    }
    if (CONTROL_CHAR_RE.test(seg)) return null;
    out.push(seg);
  }
  return out.join("/").trim();
}

/**
 * GR1, GR2: normalizes a raw written link target into `{ key, target, isPath }`, or returns `null`
 * for empty, external, fragment-only, control-containing, or overlong (`> 255` UTF-8 bytes) targets.
 */
export function normalizeLinkTarget(rawTarget: string, kind: ParsedLinkKind): Omit<ParsedLink, "kind"> | null {
  let target = rawTarget.trim();
  if (target.length === 0) return null;

  if (kind === "markdown") {
    if (target.startsWith("<") && target.endsWith(">")) {
      target = target.slice(1, -1).trim();
    }
    if (target.length === 0 || target.startsWith("#") || target.startsWith("?") || target.startsWith("//")) return null;
    if (MD_SCHEME_RE.test(target)) return null;
    const stripped = stripFragmentAndQuery(target, true);
    if (stripped.length === 0) return null;
    const decoded = decodeMarkdownDestination(stripped);
    if (decoded === null) return null;
    target = decoded;
  } else {
    target = splitWikiAlias(target).trim();
    if (target.length === 0 || target.startsWith("#") || target.startsWith("//")) return null;
    if (WIKI_SCHEME_RE.test(target)) return null;
    target = stripFragmentAndQuery(target, false).trim();
  }

  if (target.length === 0) return null;
  if (target.includes("\n") || target.includes("\r") || CONTROL_CHAR_RE.test(target)) return null;

  const isPath = target.includes("/");
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > LINK_KEY_MAX_BYTES) return null;
  return { key, target, isPath };
}

/** Helper that records exact character distance travelled by `indexOf`. */
function countedIndexOf(text: string, needle: string, from: number, steps: { count: number }): number {
  const found = text.indexOf(needle, from);
  steps.count += Math.max(0, (found < 0 ? text.length : found) - from) + 1;
  return found;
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

/** Finds the end of a fenced code block starting at `fenceStart`, or `text.length` if unclosed. */
function skipFence(text: string, fenceStart: number, steps: { count: number }): number {
  const ch = text.charCodeAt(fenceStart);
  let len = 0;
  while (fenceStart + len < text.length && text.charCodeAt(fenceStart + len) === ch) {
    len++;
    steps.count++;
  }
  let pos = countedIndexOf(text, "\n", fenceStart + len, steps);
  if (pos < 0) return text.length;
  pos++;
  while (pos < text.length) {
    steps.count++;
    let lead = pos;
    let spaces = 0;
    while (lead < text.length && text.charCodeAt(lead) === 32 && spaces < 3) {
      lead++;
      spaces++;
      steps.count++;
    }
    if (text.charCodeAt(lead) === ch) {
      let run = 0;
      while (lead + run < text.length && text.charCodeAt(lead + run) === ch) {
        run++;
        steps.count++;
      }
      if (run >= len) {
        let tail = lead + run;
        while (tail < text.length && (text.charCodeAt(tail) === 32 || text.charCodeAt(tail) === 9 || text.charCodeAt(tail) === 13)) {
          tail++;
          steps.count++;
        }
        if (tail >= text.length || text.charCodeAt(tail) === 10) {
          return tail < text.length ? tail + 1 : text.length;
        }
      }
    }
    const nl = countedIndexOf(text, "\n", pos, steps);
    if (nl < 0) return text.length;
    pos = nl + 1;
  }
  return text.length;
}

interface BacktickIndex {
  byLen: Map<number, number[]>;
  cursor: Map<number, number>;
  paraEnd: number;
}

/** Finds the end offset of the current CommonMark paragraph (stops at the next blank line). */
function findParagraphEnd(text: string, start: number, steps: { count: number }): number {
  let pos = start;
  while (pos < text.length) {
    steps.count++;
    const nl = countedIndexOf(text, "\n", pos, steps);
    if (nl < 0) return text.length;
    let next = nl + 1;
    // A blank line ends the paragraph (spaces/tabs/\r only before next \n or EOF).
    let p = next;
    while (p < text.length) {
      const c = text.charCodeAt(p);
      if (c === 32 || c === 9 || c === 13) {
        p++;
        steps.count++;
        continue;
      }
      break;
    }
    if (p < text.length && text.charCodeAt(p) === 10) return nl;
    pos = next;
  }
  return text.length;
}

/** Indexes all unescaped backtick runs in `[start, paraEnd)` once so matching is O(1) amortized. */
function indexParagraphBackticks(text: string, start: number, paraEnd: number, steps: { count: number }): BacktickIndex {
  const byLen = new Map<number, number[]>();
  const cursor = new Map<number, number>();
  let p = start;
  while (p < paraEnd) {
    const next = text.indexOf("`", p);
    const limitEnd = next < 0 || next >= paraEnd ? paraEnd : next;
    steps.count += Math.max(0, limitEnd - p) + 1;
    if (next < 0 || next >= paraEnd) break;
    let run = 0;
    while (next + run < paraEnd && text.charCodeAt(next + run) === 96) {
      run++;
      steps.count++;
    }
    if (!isEscaped(text, next)) {
      let arr = byLen.get(run);
      if (arr === undefined) {
        arr = [];
        byLen.set(run, arr);
        cursor.set(run, 0);
      }
      arr.push(next);
    }
    p = next + run;
  }
  return { byLen, cursor, paraEnd };
}

function findMatchingBacktickEnd(idx: BacktickIndex, openPos: number, ticks: number, steps: { count: number }): number {
  const arr = idx.byLen.get(ticks);
  if (arr === undefined) return openPos + ticks;
  let c = idx.cursor.get(ticks) ?? 0;
  while (c < arr.length && arr[c]! <= openPos) {
    c++;
    steps.count++;
  }
  idx.cursor.set(ticks, c);
  if (c >= arr.length) return openPos + ticks;
  const closePos = arr[c]!;
  idx.cursor.set(ticks, c + 1);
  return closePos + ticks;
}

interface LineParenTable {
  lineStart: number;
  lineEnd: number;
  matches: Map<number, number>;
  built: boolean;
}

/**
 * Lazily builds exact `(` -> `)` matches (respecting backslash escapes) for a single line in one
 * linear pass so nested or unclosed `((...` destinations never trigger quadratic rescans.
 */
function ensureLineParens(text: string, table: LineParenTable, steps: { count: number }): void {
  if (table.built) return;
  table.built = true;
  const stack: number[] = [];
  for (let p = table.lineStart; p < table.lineEnd; p++) {
    steps.count++;
    const c = text.charCodeAt(p);
    if (c === 92 && p + 1 < table.lineEnd) {
      p++;
      continue;
    }
    if (c === 40) {
      stack.push(p);
    } else if (c === 41 && stack.length > 0) {
      const open = stack.pop()!;
      table.matches.set(open, p);
    }
  }
}

/** Reads a Markdown link destination starting right after `(` in O(1) amortized using line tables. */
function readMarkdownDestinationLinear(
  text: string,
  start: number,
  line: LineParenTable,
  nextGtCache: { value: number },
  steps: { count: number },
): { raw: string; end: number } | null {
  let i = start;
  while (i < line.lineEnd && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) {
    i++;
    steps.count++;
  }
  if (i >= line.lineEnd) return null;

  // Angle-bracket destination: `<...>` (global monotonic `>` cache, restricted to current line and DEST_RAW_MAX).
  if (text.charCodeAt(i) === 60) {
    if (nextGtCache.value < i + 1 && nextGtCache.value !== -2) {
      const found = countedIndexOf(text, ">", i + 1, steps);
      nextGtCache.value = found < 0 ? -2 : found;
    }
    const close = nextGtCache.value;
    if (close < 0 || close >= line.lineEnd || close - i > DEST_RAW_MAX) return null;
    // Skip any whitespace/optional title before `)` using the prebuilt paren map.
    ensureLineParens(text, line, steps);
    const paren = line.matches.get(start - 1);
    if (paren === undefined || paren <= close || paren - i > DEST_RAW_MAX) return null;
    return { raw: text.slice(i, close + 1), end: paren + 1 };
  }

  // Regular destination: use the prebuilt paren match table to jump straight to the matching `)`.
  ensureLineParens(text, line, steps);
  const paren = line.matches.get(start - 1);
  if (paren === undefined || paren - i > DEST_RAW_MAX) return null;

  // Find the first unescaped space/tab inside the destination (before any optional title).
  let destEnd = paren;
  for (let p = i; p < paren; p++) {
    steps.count++;
    const c = text.charCodeAt(p);
    if (c === 92 && p + 1 < paren) {
      p++;
      continue;
    }
    if (c === 32 || c === 9) {
      destEnd = p;
      break;
    }
  }
  return { raw: text.slice(i, destEnd), end: paren + 1 };
}

/** Internal step-counted entry point used by `links.test.ts` to prove O(N) parsing bounds. */
export function parseLinksCounted(text: string, limit: number = LINK_MAX_PER_NOTE): { links: ParsedLink[]; steps: number } {
  const steps = { count: 0 };
  if (text.length === 0 || limit <= 0) return { links: [], steps: 0 };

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
  let paraIdx: BacktickIndex = { byLen: new Map(), cursor: new Map(), paraEnd: -1 };
  const line: LineParenTable = { lineStart: i, lineEnd: -1, matches: new Map(), built: false };
  // Global monotonic caches so failed searches never re-scan past a line break repeatedly.
  const nextGtCache = { value: -1 };
  let nextWikiClose = -1;
  let nextWikiOpen = -1;
  const bracketStack: Array<{ pos: number; isImage: boolean; hasInnerLink: boolean }> = [];

  const ensureLine = (pos: number): void => {
    if (line.lineEnd < pos) {
      const nl = countedIndexOf(text, "\n", pos, steps);
      line.lineStart = pos;
      line.lineEnd = nl < 0 ? text.length : nl;
      line.matches.clear();
      line.built = false;
    }
  };

  const ensureParaBackticks = (pos: number): BacktickIndex => {
    if (paraIdx.paraEnd <= pos) {
      const end = findParagraphEnd(text, pos, steps);
      paraIdx = indexParagraphBackticks(text, pos, end, steps);
    }
    return paraIdx;
  };

  const markOuterBracketsWithInnerLink = (): void => {
    for (let k = bracketStack.length - 1; k >= 0; k--) {
      if (bracketStack[k]!.hasInnerLink) break;
      bracketStack[k]!.hasInnerLink = true;
    }
  };

  while (i < text.length && out.length < limit) {
    steps.count++;
    if (lineStart) {
      let lead = i;
      let spaces = 0;
      while (lead < text.length && text.charCodeAt(lead) === 32 && spaces < 3) {
        lead++;
        spaces++;
        steps.count++;
      }
      const fc = text.charCodeAt(lead);
      if (fc === 96 || fc === 126) {
        let run = 0;
        while (lead + run < text.length && text.charCodeAt(lead + run) === fc) {
          run++;
          steps.count++;
        }
        if (run >= 3) {
          // CommonMark: a backtick fence's info string cannot contain a backtick (else it's an inline span).
          let validFence = true;
          if (fc === 96) {
            const nl = countedIndexOf(text, "\n", lead + run, steps);
            const infoEnd = nl < 0 ? text.length : nl;
            const bt = text.indexOf("`", lead + run);
            steps.count += Math.max(0, (bt < 0 || bt >= infoEnd ? infoEnd : bt) - (lead + run)) + 1;
            if (bt >= 0 && bt < infoEnd) validFence = false;
          }
          if (validFence) {
            i = skipFence(text, lead, steps);
            line.lineEnd = -1;
            paraIdx = { byLen: new Map(), cursor: new Map(), paraEnd: -1 };
            bracketStack.length = 0;
            lineStart = true;
            continue;
          }
        }
      }
      lineStart = false;
    }

    const c = text.charCodeAt(i);
    if (c === 10) {
      lineStart = true;
      // Clear bracket stack only on blank lines so hard-wrapped labels `[a\nb](c.md)` stay linked.
      let p = i + 1;
      while (p < text.length && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9 || text.charCodeAt(p) === 13)) {
        p++;
        steps.count++;
      }
      if (p >= text.length || text.charCodeAt(p) === 10) {
        bracketStack.length = 0;
      }
      i++;
      continue;
    }
    if (c === 92 && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (c === 96) {
      let ticks = 0;
      while (i + ticks < text.length && text.charCodeAt(i + ticks) === 96) {
        ticks++;
        steps.count++;
      }
      const idx = ensureParaBackticks(i);
      const nextPos = findMatchingBacktickEnd(idx, i, ticks, steps);
      i = nextPos;
      continue;
    }
    if (c === 91) {
      ensureLine(i);
      // Wiki-link: [[target]] or [[target|display]] (stays on one line; global monotonic caches).
      if (text.charCodeAt(i + 1) === 91) {
        if (nextWikiClose < i + 2 && nextWikiClose !== -2) {
          const found = countedIndexOf(text, "]]", i + 2, steps);
          nextWikiClose = found < 0 ? -2 : found;
        }
        if (nextWikiClose > i + 2 && nextWikiClose < line.lineEnd) {
          if (nextWikiOpen < i + 2 && nextWikiOpen !== -2) {
            const found = countedIndexOf(text, "[[", i + 2, steps);
            nextWikiOpen = found < 0 ? -2 : found;
          }
          if (nextWikiOpen < 0 || nextWikiClose < nextWikiOpen) {
            markOuterBracketsWithInnerLink();
            add(text.slice(i + 2, nextWikiClose), "wiki");
            i = nextWikiClose + 2;
            continue;
          }
        }
        // Not a wiki-link: keep the first `[` on the stack so `[[1](a.md), [2](b.md)]` finds `a.md`.
        const isImage = i > 0 && text.charCodeAt(i - 1) === 33 && !isEscaped(text, i - 1);
        bracketStack.push({ pos: i, isImage, hasInnerLink: false });
        i++;
        continue;
      }
      // Track open `[` for O(1) Markdown link / image matching on this line.
      const isImage = i > 0 && text.charCodeAt(i - 1) === 33 && !isEscaped(text, i - 1);
      bracketStack.push({ pos: i, isImage, hasInnerLink: false });
      i++;
      continue;
    }
    if (c === 93 && bracketStack.length > 0) {
      const open = bracketStack.pop()!;
      if (text.charCodeAt(i + 1) === 40) {
        ensureLine(i);
        const dest = readMarkdownDestinationLinear(text, i + 2, line, nextGtCache, steps);
        if (dest !== null) {
          if (!open.isImage && !open.hasInnerLink) {
            markOuterBracketsWithInnerLink();
            add(dest.raw, "markdown");
          }
          i = dest.end;
          continue;
        }
      }
      i++;
      continue;
    }
    i++;
  }
  return { links: out, steps: steps.count };
}

/**
 * GR1, GR2: extracts up to `LINK_MAX_PER_NOTE` (`500`) unique links from Markdown text in guaranteed
 * linear time O(N), deduplicated by folded `anchor_key` in first-occurrence order.
 */
export function parseLinks(text: string, limit: number = LINK_MAX_PER_NOTE): ParsedLink[] {
  return parseLinksCounted(text, limit).links;
}

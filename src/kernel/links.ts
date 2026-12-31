// GR1, GR2, GR3: pure Markdown wiki-link and path-link parser (zero store or I/O dependencies).
// Extracts `[[Name]]`, `[[Name|Display]]`, `![[Name]]`, and `[label](target)` from note text in
// guaranteed linear time O(N), skipping YAML frontmatter, fenced code blocks, inline code spans
// (bounded to their block), images, external schemes, and fragments.

import { FOLDING, fold } from "./fold";

/** GR3: parser version fingerprint for the sweep to store (`store['link_parser']`). */
export const LINK_PARSER_FINGERPRINT = `links-v1:${FOLDING}`;

/** GR1: maximum unique link anchors kept per note; link 501 and beyond stay plain text. */
export const LINK_MAX_PER_NOTE = 500;

/** GR1: maximum UTF-8 byte length of a folded `anchor_key`. */
export const LINK_KEY_MAX_BYTES = 255;

/** Upper bound on raw destination UTF-16 code units scanned before giving up on a malformed link destination. */
const DEST_RAW_MAX = 4096;

/** Pre-`fold` UTF-16 length guard so quadratic Unicode NFC cannot run on adversarial combining-mark runs. */
const TARGET_PREFOLD_MAX = 512;

export type ParsedLinkKind = "wiki" | "markdown";

export interface ParsedLink {
  /** Folded written target stored as `anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written target (unescaped & percent-decoded for Markdown links; alias removed for `[[Name|Display]]`). */
  readonly target: string;
  /** True when `target` contains `/`, or is `.` or `..` (resolved relative to the note's folder; never woken by name). */
  readonly isPath: boolean;
  /** Source link syntax. */
  readonly kind: ParsedLinkKind;
}

export interface ParseLinksOptions {
  /** Maximum unique links to return (default `LINK_MAX_PER_NOTE`). */
  limit?: number;
  /** When true, unclosed top-of-file YAML front matter skips to the end of the text, matching `parseMarkdownHeadings`. */
  truncated?: boolean;
}

interface StepCounter {
  count: number;
}

interface MonotonicCache {
  value: number;
}

const MD_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIKI_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const ASCII_PUNCT_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const PCT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const utf8 = new TextEncoder();

function isAsciiPunct(code: number): boolean {
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function isEscaped(text: string, pos: number, steps: StepCounter): boolean {
  let backslashes = 0;
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) {
    backslashes++;
    steps.count++;
  }
  return (backslashes & 1) === 1;
}

/** Helper that records exact character distance travelled by `indexOf`. */
function countedIndexOf(text: string, needle: string, from: number, steps: StepCounter): number {
  const found = text.indexOf(needle, from);
  steps.count += Math.max(0, (found < 0 ? text.length : found) - from) + 1;
  return found;
}

/** Global monotonic search for the first unescaped occurrence of `ch` at or after `from`. */
function nextUnescaped(text: string, ch: string, from: number, cache: MonotonicCache, steps: StepCounter): number {
  if (cache.value === -2) return -1;
  if (cache.value >= from) return cache.value;
  let p = from;
  while (p < text.length) {
    const found = countedIndexOf(text, ch, p, steps);
    if (found < 0) {
      cache.value = -2;
      return -1;
    }
    if (!isEscaped(text, found, steps)) {
      cache.value = found;
      return found;
    }
    p = found + 1;
  }
  cache.value = -2;
  return -1;
}

/** Global monotonic search for the first unescaped `<` or raw `\n` at or after `from` (angle destinations forbid both). */
function nextUnescapedLtOrNl(text: string, from: number, cache: MonotonicCache, steps: StepCounter): number {
  if (cache.value === -2) return -1;
  if (cache.value >= from) return cache.value;
  let p = from;
  while (p < text.length) {
    steps.count++;
    const c = text.charCodeAt(p);
    if (c === 92 && p + 1 < text.length) {
      p += 2;
      steps.count++;
      continue;
    }
    if (c === 60 || c === 10) {
      cache.value = p;
      return p;
    }
    p++;
  }
  cache.value = -2;
  return -1;
}

/** Global monotonic search for the first ASCII whitespace or control character at or after `from`. */
function nextWsOrCtl(text: string, from: number, cache: MonotonicCache, steps: StepCounter): number {
  if (cache.value === -2) return text.length;
  if (cache.value >= from) return cache.value;
  let p = from;
  while (p < text.length) {
    steps.count++;
    const c = text.charCodeAt(p);
    if (c <= 32 || c === 127) {
      cache.value = p;
      return p;
    }
    p++;
  }
  cache.value = -2;
  return text.length;
}

/** Cuts a Markdown destination at its first unescaped `#` or `?` (respecting `\\` + ASCII punctuation). */
function cutAtUnescapedHashOrQuery(raw: string, steps: StepCounter): string {
  for (let i = 0; i < raw.length; i++) {
    steps.count++;
    const c = raw.charCodeAt(i);
    if (c === 92 && i + 1 < raw.length && isAsciiPunct(raw.charCodeAt(i + 1))) {
      i++;
      steps.count++;
      continue;
    }
    if (c === 35 || c === 63) return raw.slice(0, i);
  }
  return raw;
}

/** Splits a wiki-link body on its first `|` separator, reading table-escaped `\|` as the separator too. */
function splitWikiAlias(raw: string, steps: StepCounter): string {
  const pipe = countedIndexOf(raw, "|", 0, steps);
  if (pipe < 0) return raw;
  return pipe > 0 && raw.charCodeAt(pipe - 1) === 92 ? raw.slice(0, pipe - 1) : raw.slice(0, pipe);
}

/** Rejects empty path segments (`a//b`, `plans/`, `/a/`, `//a`, `/`). Leading `/` in `/a/b` is kept so GR2 leaves it unresolved. */
function hasEmptyPathStep(path: string, steps: StepCounter): boolean {
  const parts = path.split("/");
  steps.count += parts.length;
  if (parts.length <= 1) return false;
  let allEmpty = true;
  for (let i = 0; i < parts.length; i++) {
    steps.count++;
    const seg = parts[i]!;
    if (seg.length > 0) allEmpty = false;
    else if (i >= 1) return true;
  }
  return allEmpty;
}

/**
 * GR1, GR2: decodes a Markdown destination in exact order:
 *   1. Cut at the first unescaped `#` or `?` (handled by caller).
 *   2. Undo ASCII punctuation backslash escapes.
 *   3. Split on `/` and reject empty path steps (`a//b`, `plans/`, `/`).
 *   4. Percent-decode valid hex runs per segment (`%ZZ` stays literal; invalid UTF-8 rejects the whole link;
 *      decoded `/` or control chars reject the whole link).
 */
function decodeMarkdownDestination(raw: string, steps: StepCounter): string | null {
  steps.count += raw.length;
  const unescaped = raw.includes("\\") ? raw.replace(ASCII_PUNCT_RE, "$1") : raw;
  steps.count += unescaped.length;
  if (unescaped.length === 0) return null;

  const parts = unescaped.split("/");
  if (parts.length > 1) {
    let allEmpty = true;
    for (let i = 0; i < parts.length; i++) {
      steps.count++;
      const seg = parts[i]!;
      if (seg.length > 0) allEmpty = false;
      else if (i >= 1) return null;
    }
    if (allEmpty) return null;
  }

  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let seg = parts[i]!;
    steps.count += seg.length;
    if (seg.includes("%")) {
      let failed = false;
      seg = seg.replace(PCT_RUN_RE, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          failed = true;
          return run;
        }
      });
      if (failed) return null;
      if (seg.includes("/")) return null;
    }
    if (CONTROL_CHAR_RE.test(seg)) return null;
    out.push(seg);
  }
  return out.join("/").trim();
}

/**
 * GR1, GR2: normalizes a raw written link target into `{ key, target, isPath }`, or returns `null`
 * for empty, external, fragment-only, empty-step, lone-surrogate, control-containing, or overlong targets.
 */
export function normalizeLinkTarget(
  rawTarget: string,
  kind: ParsedLinkKind,
  steps: StepCounter = { count: 0 },
): Omit<ParsedLink, "kind"> | null {
  if (rawTarget.length > DEST_RAW_MAX) return null;
  steps.count += rawTarget.length;
  let target = rawTarget.trim();
  if (target.length === 0) return null;

  if (kind === "markdown") {
    if (target.startsWith("<") && target.endsWith(">") && target.length >= 2) {
      target = target.slice(1, -1).trim();
    }
    if (target.length === 0 || target.startsWith("#") || target.startsWith("?") || target.startsWith("//")) return null;
    if (MD_SCHEME_RE.test(target)) return null;
    const stripped = cutAtUnescapedHashOrQuery(target, steps);
    if (stripped.length === 0) return null;
    const decoded = decodeMarkdownDestination(stripped, steps);
    if (decoded === null) return null;
    target = decoded;
  } else {
    target = splitWikiAlias(target, steps).trim();
    if (target.length === 0 || target.startsWith("#") || target.startsWith("//")) return null;
    if (WIKI_SCHEME_RE.test(target)) return null;
    const hash = countedIndexOf(target, "#", 0, steps);
    if (hash >= 0) target = target.slice(0, hash).trim();
    if (target.includes("/") && hasEmptyPathStep(target, steps)) return null;
  }

  if (target.length === 0) return null;
  if (target.includes("\n") || target.includes("\r") || CONTROL_CHAR_RE.test(target)) return null;
  // Reject lone UTF-16 surrogates so two distinct invalid strings never collapse to one SQLite key.
  if (!target.isWellFormed()) return null;
  // Guard length before `fold()` so quadratic NFC cannot run on huge combining-mark runs.
  if (target.length > TARGET_PREFOLD_MAX) return null;

  const isPath = target.includes("/") || target === "." || target === "..";
  steps.count += target.length;
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > LINK_KEY_MAX_BYTES) return null;
  return { key, target, isPath };
}

/**
 * Skips optional BOM and top-of-file YAML front matter (`---`..`---`/`...`), matching
 * `parseMarkdownHeadings` in `src/kernel/text.ts`: unclosed front matter stays ordinary text
 * unless `truncated === true`.
 */
function skipFrontmatter(text: string, truncated: boolean, steps: StepCounter): number {
  const len = text.length;
  let pos = text.startsWith("\uFEFF") ? 1 : 0;
  if (!text.startsWith("---\n", pos) && !text.startsWith("---\r\n", pos)) return pos;
  const openLen = text[pos + 3] === "\r" ? 5 : 4;
  let scan = pos + openLen;
  steps.count += openLen;
  while (scan <= len) {
    const nl = countedIndexOf(text, "\n", scan, steps);
    const lineEnd = nl === -1 ? len : nl;
    const rawEnd = lineEnd > scan && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const line = text.slice(scan, rawEnd);
    steps.count++;
    if (line === "---" || line === "...") {
      return nl === -1 ? len : nl + 1;
    }
    if (nl === -1) break;
    scan = nl + 1;
  }
  return truncated ? len : pos;
}

/** Checks whether the line starting at `lineStart` is blank or begins a block that ends a paragraph. */
function isBlockStart(text: string, lineStart: number, backtickCache: MonotonicCache, steps: StepCounter): boolean {
  const len = text.length;
  let p = lineStart;
  let spaces = 0;
  while (p < len && text.charCodeAt(p) === 32 && spaces < 4) {
    p++;
    spaces++;
    steps.count++;
  }
  if (p >= len) return true;
  const c = text.charCodeAt(p);
  if (c === 10 || c === 13) return true;
  // Check whitespace-only (blank) line regardless of leading space count.
  if (spaces === 4 || c === 9) {
    let q = p;
    while (q < len && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9 || text.charCodeAt(q) === 13)) {
      q++;
      steps.count++;
    }
    return q >= len || text.charCodeAt(q) === 10;
  }
  // Blockquote.
  if (c === 62) return true;
  // ATX heading: 1..6 `#` followed by space, tab, `\r`, `\n`, or EOF.
  if (c === 35) {
    let n = 0;
    while (p + n < len && text.charCodeAt(p + n) === 35 && n <= 6) {
      n++;
      steps.count++;
    }
    if (n <= 6) {
      const next = p + n < len ? text.charCodeAt(p + n) : 10;
      if (next === 32 || next === 9 || next === 10 || next === 13) return true;
    }
    return false;
  }
  // Fenced code block: 3+ backticks (no backtick in info string) or 3+ tildes.
  if (c === 96 || c === 126) {
    let n = 0;
    while (p + n < len && text.charCodeAt(p + n) === c) {
      n++;
      steps.count++;
    }
    if (n >= 3) {
      if (c === 126) return true;
      const nl = countedIndexOf(text, "\n", p + n, steps);
      const infoEnd = nl < 0 ? len : nl;
      if (backtickCache.value !== -2 && backtickCache.value < p + n) {
        const bt = countedIndexOf(text, "`", p + n, steps);
        backtickCache.value = bt < 0 ? -2 : bt;
      }
      if (backtickCache.value < 0 || backtickCache.value >= infoEnd) return true;
    }
    return false;
  }
  // Thematic break (`---`, `***`, `___`) or setext heading underline (`===`, `---`) with optional spaces/tabs.
  if (c === 45 || c === 42 || c === 95 || c === 61) {
    let q = p;
    let count = 0;
    while (q < len) {
      const qc = text.charCodeAt(q);
      if (qc === 10 || qc === 13) break;
      steps.count++;
      if (qc === c) count++;
      else if (qc !== 32 && qc !== 9) {
        count = 0;
        break;
      }
      q++;
    }
    if (count >= 3 || (c === 61 && count >= 1)) return true;
  }
  // Unordered list item (`-`, `+`, `*` followed by space/tab).
  if ((c === 45 || c === 43 || c === 42) && p + 1 < len) {
    const next = text.charCodeAt(p + 1);
    if (next === 32 || next === 9) return true;
  }
  // Ordered list item starting with `1.` or `1)` followed by space/tab (CommonMark paragraph interruption).
  if (c === 49 && p + 2 < len) {
    const sep = text.charCodeAt(p + 1);
    const sp = text.charCodeAt(p + 2);
    if ((sep === 46 || sep === 41) && (sp === 32 || sp === 9)) return true;
  }
  return false;
}

/** Finds the end of a fenced code block starting at `fenceStart`, or `text.length` if unclosed. */
function skipFence(text: string, fenceStart: number, steps: StepCounter): number {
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

/** Checks whether the line starting at `lineStart` is an ATX heading (1..6 `#` followed by space/tab/EOL). */
function isAtxHeadingStart(text: string, pos: number, steps: StepCounter): boolean {
  const len = text.length;
  if (pos >= len || text.charCodeAt(pos) !== 35) return false;
  let n = 0;
  while (pos + n < len && text.charCodeAt(pos + n) === 35 && n <= 6) {
    n++;
    steps.count++;
  }
  if (n > 6) return false;
  const next = pos + n < len ? text.charCodeAt(pos + n) : 10;
  return next === 32 || next === 9 || next === 10 || next === 13;
}

/** Finds the end offset of the current CommonMark paragraph (stops at a blank line or interrupting block). */
function findParagraphEnd(text: string, start: number, backtickCache: MonotonicCache, steps: StepCounter): number {
  let pos = start;
  const nl0 = countedIndexOf(text, "\n", pos, steps);
  if (nl0 >= 0) {
    // An ATX heading ends at its own line end so code spans inside it cannot cross onto the next line.
    let h = pos;
    let sp = 0;
    while (h < text.length && text.charCodeAt(h) === 32 && sp < 3) {
      h++;
      sp++;
      steps.count++;
    }
    if (isAtxHeadingStart(text, h, steps)) return nl0;
  }
  while (pos < text.length) {
    steps.count++;
    const nl = countedIndexOf(text, "\n", pos, steps);
    if (nl < 0) return text.length;
    const next = nl + 1;
    if (isBlockStart(text, next, backtickCache, steps)) return nl;
    pos = next;
  }
  return text.length;
}

/**
 * Indexes all backtick runs in `[start, paraEnd)` once so matching is O(1) amortized.
 * Escaped opening backticks are already skipped by the main loop; inside a code span a backslash
 * before a closing backtick is an ordinary character, so closing runs are indexed unconditionally.
 */
function indexParagraphBackticks(text: string, start: number, paraEnd: number, steps: StepCounter): BacktickIndex {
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
    let arr = byLen.get(run);
    if (arr === undefined) {
      arr = [];
      byLen.set(run, arr);
      cursor.set(run, 0);
    }
    arr.push(next);
    p = next + run;
  }
  return { byLen, cursor, paraEnd };
}

function findMatchingBacktickEnd(idx: BacktickIndex, openPos: number, ticks: number, steps: StepCounter): number {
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
function ensureLineParens(text: string, table: LineParenTable, steps: StepCounter): void {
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

interface DestCaches {
  gt: MonotonicCache;
  ltOrNl: MonotonicCache;
  wsOrCtl: MonotonicCache;
  dquote: MonotonicCache;
  squote: MonotonicCache;
  lparen: MonotonicCache;
  rparen: MonotonicCache;
  backtick: MonotonicCache;
}

/** Skips spaces/tabs, and at most one line ending (if the next line stays in the same paragraph) plus spaces/tabs. */
function skipOptionalWs(
  text: string,
  pos: number,
  backtickCache: MonotonicCache,
  steps: StepCounter,
): { pos: number; hadWs: boolean } {
  let p = pos;
  let hadWs = false;
  while (p < text.length && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) {
    p++;
    hadWs = true;
    steps.count++;
  }
  if (p < text.length) {
    let nlLen = 0;
    if (text.charCodeAt(p) === 10) nlLen = 1;
    else if (text.charCodeAt(p) === 13 && text.charCodeAt(p + 1) === 10) nlLen = 2;
    else if (text.charCodeAt(p) === 13) nlLen = 1;
    if (nlLen > 0) {
      const afterNl = p + nlLen;
      if (!isBlockStart(text, afterNl, backtickCache, steps)) {
        p = afterNl;
        hadWs = true;
        steps.count += nlLen;
        while (p < text.length && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) {
          p++;
          steps.count++;
        }
      }
    }
  }
  return { pos: p, hadWs };
}

/**
 * Reads a strict CommonMark inline link destination plus optional title (`"..."`, `'...'`, `(...)`)
 * followed by `)`, using monotonic caches and line paren tables for guaranteed O(N) time.
 */
function readMarkdownDestinationLinear(
  text: string,
  start: number,
  line: LineParenTable,
  ensureLine: (pos: number) => void,
  ensureParaEnd: (pos: number) => number,
  caches: DestCaches,
  steps: StepCounter,
): { raw: string; end: number } | null {
  const ws0 = skipOptionalWs(text, start, caches.backtick, steps);
  const i = ws0.pos;
  if (i >= text.length) return null;

  // Empty destination: `[]()` or `[a]()`.
  if (text.charCodeAt(i) === 41) return { raw: "", end: i + 1 };

  let raw = "";
  let p = i;

  if (text.charCodeAt(i) === 60) {
    // Angle-bracket destination: `<...>`, forbidding raw `<`, raw `\n`, and unescaped `>`.
    const close = nextUnescaped(text, ">", i + 1, caches.gt, steps);
    const bad = nextUnescapedLtOrNl(text, i + 1, caches.ltOrNl, steps);
    if (close < 0 || (bad >= 0 && bad < close) || close - i > DEST_RAW_MAX) return null;
    raw = text.slice(i, close + 1);
    p = close + 1;
  } else {
    // Bare destination: stops at whitespace/control or matching `)`; balanced `(`...`)` allowed inside.
    ensureLine(i);
    const ws = nextWsOrCtl(text, i, caches.wsOrCtl, steps);
    while (p < ws) {
      steps.count++;
      const c = text.charCodeAt(p);
      if (c === 92 && p + 1 < ws) {
        p += 2;
        steps.count++;
        continue;
      }
      if (c === 40) {
        ensureLineParens(text, line, steps);
        const match = line.matches.get(p);
        if (match === undefined || match >= ws) return null;
        p = match + 1;
        steps.count++;
        continue;
      }
      if (c === 41) break;
      p++;
    }
    if (p - i > DEST_RAW_MAX) return null;
    raw = text.slice(i, p);
  }

  const wsAfter = skipOptionalWs(text, p, caches.backtick, steps);
  if (wsAfter.pos >= text.length) return null;
  if (text.charCodeAt(wsAfter.pos) === 41) return { raw, end: wsAfter.pos + 1 };

  // After a destination, only blanks plus one optional title (`"..."`, `'...'`, `(...)`) then `)` are valid.
  if (!wsAfter.hadWs || raw.length === 0) return null;
  const tc = text.charCodeAt(wsAfter.pos);
  let titleClose = -1;
  if (tc === 34) {
    titleClose = nextUnescaped(text, '"', wsAfter.pos + 1, caches.dquote, steps);
  } else if (tc === 39) {
    titleClose = nextUnescaped(text, "'", wsAfter.pos + 1, caches.squote, steps);
  } else if (tc === 40) {
    titleClose = nextUnescaped(text, ")", wsAfter.pos + 1, caches.rparen, steps);
    if (titleClose >= 0) {
      const innerOpen = nextUnescaped(text, "(", wsAfter.pos + 1, caches.lparen, steps);
      if (innerOpen >= 0 && innerOpen < titleClose) return null;
    }
  } else {
    return null;
  }
  if (titleClose < 0) return null;
  // Titles may wrap inside a paragraph but cannot cross a blank line or interrupting block.
  const paraEnd = ensureParaEnd(wsAfter.pos);
  if (titleClose > paraEnd) return null;

  const wsEnd = skipOptionalWs(text, titleClose + 1, caches.backtick, steps);
  if (wsEnd.pos >= text.length || text.charCodeAt(wsEnd.pos) !== 41) return null;
  return { raw, end: wsEnd.pos + 1 };
}

function resolveOptions(options?: number | ParseLinksOptions): { limit: number; truncated: boolean } {
  if (typeof options === "number") return { limit: options, truncated: false };
  return {
    limit: options?.limit ?? LINK_MAX_PER_NOTE,
    truncated: options?.truncated ?? false,
  };
}

/** Internal step-counted entry point used by `links.test.ts` to prove O(N) parsing bounds. */
export function parseLinksCounted(
  text: string,
  options?: number | ParseLinksOptions,
): { links: ParsedLink[]; steps: number } {
  const { limit, truncated } = resolveOptions(options);
  const steps: StepCounter = { count: 0 };
  if (text.length === 0 || limit <= 0) return { links: [], steps: 0 };

  const out: ParsedLink[] = [];
  const seen = new Set<string>();
  const add = (raw: string, kind: ParsedLinkKind): void => {
    if (out.length >= limit) return;
    const norm = normalizeLinkTarget(raw, kind, steps);
    if (norm === null || seen.has(norm.key)) return;
    seen.add(norm.key);
    out.push({ ...norm, kind });
  };

  let i = skipFrontmatter(text, truncated, steps);
  let lineStart = true;
  let inHeadingLine = false;
  let paraIdx: BacktickIndex = { byLen: new Map(), cursor: new Map(), paraEnd: -1 };
  let cachedParaEnd = -1;
  const line: LineParenTable = { lineStart: i, lineEnd: -1, matches: new Map(), built: false };
  // Global monotonic caches so failed searches never re-scan repeatedly.
  const caches: DestCaches = {
    gt: { value: -1 },
    ltOrNl: { value: -1 },
    wsOrCtl: { value: -1 },
    dquote: { value: -1 },
    squote: { value: -1 },
    lparen: { value: -1 },
    rparen: { value: -1 },
    backtick: { value: -1 },
  };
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

  const ensureParaEnd = (pos: number): number => {
    if (cachedParaEnd < pos) {
      cachedParaEnd = findParagraphEnd(text, pos, caches.backtick, steps);
    }
    return cachedParaEnd;
  };

  const ensureParaBackticks = (pos: number): BacktickIndex => {
    if (paraIdx.paraEnd <= pos) {
      const end = ensureParaEnd(pos);
      paraIdx = indexParagraphBackticks(text, pos, end, steps);
    }
    return paraIdx;
  };

  const markOuterBracketsWithInnerLink = (): void => {
    for (let k = bracketStack.length - 1; k >= 0; k--) {
      steps.count++;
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
            if (caches.backtick.value !== -2 && caches.backtick.value < lead + run) {
              const bt = countedIndexOf(text, "`", lead + run, steps);
              caches.backtick.value = bt < 0 ? -2 : bt;
            }
            if (caches.backtick.value >= 0 && caches.backtick.value < infoEnd) validFence = false;
          }
          if (validFence) {
            i = skipFence(text, lead, steps);
            line.lineEnd = -1;
            cachedParaEnd = -1;
            paraIdx = { byLen: new Map(), cursor: new Map(), paraEnd: -1 };
            bracketStack.length = 0;
            lineStart = true;
            inHeadingLine = false;
            continue;
          }
        }
      }
      inHeadingLine = isAtxHeadingStart(text, lead, steps);
      lineStart = false;
    }

    const c = text.charCodeAt(i);
    if (c === 10) {
      lineStart = true;
      // Clear bracket stack when a heading line ends, or when the next line is blank or starts a block.
      if (inHeadingLine || isBlockStart(text, i + 1, caches.backtick, steps)) {
        bracketStack.length = 0;
      }
      inHeadingLine = false;
      i++;
      continue;
    }
    if (c === 92 && i + 1 < text.length) {
      const nc = text.charCodeAt(i + 1);
      if (nc !== 10 && nc !== 13) {
        i += 2;
        continue;
      }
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
      // Wiki-link: [[target]], [[target|display]], or ![[target]] (stays on one line; `[[[Plan]]]` keeps outer `[`).
      if (text.charCodeAt(i + 1) === 91 && text.charCodeAt(i + 2) !== 91) {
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
        const isImage = i > 0 && text.charCodeAt(i - 1) === 33 && !isEscaped(text, i - 1, steps);
        bracketStack.push({ pos: i, isImage, hasInnerLink: false });
        i++;
        continue;
      }
      // Track open `[` for O(1) Markdown link / image matching across the current paragraph.
      const isImage = i > 0 && text.charCodeAt(i - 1) === 33 && !isEscaped(text, i - 1, steps);
      bracketStack.push({ pos: i, isImage, hasInnerLink: false });
      i++;
      continue;
    }
    if (c === 93 && bracketStack.length > 0) {
      const open = bracketStack.pop()!;
      if (text.charCodeAt(i + 1) === 40) {
        const dest = readMarkdownDestinationLinear(text, i + 2, line, ensureLine, ensureParaEnd, caches, steps);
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
export function parseLinks(text: string, options?: number | ParseLinksOptions): ParsedLink[] {
  return parseLinksCounted(text, options).links;
}

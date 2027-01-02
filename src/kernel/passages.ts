// SM1, SM2c, SM4, SM6, SM7: linear-time Markdown/text passage cutter, frontmatter `queries:`
// extractor, bullet link-list filter, and passage-only `content_hash` verifier.
//
// Shared by both lexical `query` (no model required, SM1/SM2c) and the optional embedder (`atom_vec`,
// SM6/SM7). Model-specific `input_hash` and query/document prefixes live under `src/kernel/vec/`.
// Every scan advances monotonically in guaranteed O(N) time with explicit step accounting.

import type { JsonObject } from "../../contract/model";
import { HEADING_LIMIT, projectFieldsText, TEXT_LIMIT } from "./text";

/** SM2c: maximum code points in a returned/embedded passage. */
export const PASSAGE_MAX_CP = 1_500;

/** SM4: maximum frontmatter `queries:` rows extracted per atom for meaning embedding. */
export const QUERIES_MAX_PER_ATOM = 24;

/** SM15: maximum frontmatter `queries:` rows read per atom by the words arm (order preserved). */
export const QUERIES_WORDS_MAX_PER_ATOM = 256;

/** SM15: maximum UTF-8 bytes retained across extracted frontmatter `queries:` entries in the words arm. */
export const QUERIES_WORDS_BYTES_MAX = 32 * 1024;

const EMPTY_QUESTION_HASH = new Uint8Array(0);

/** Maximum code points retained for a single frontmatter `queries:` entry. */
export const QUERY_MAX_CP = 500;

/** SR4, SM7: maximum UTF-8 bytes read per atom text (aligns meaning with lexical search). */
export const PASSAGE_TEXT_BYTES_MAX = TEXT_LIMIT;

export type PassageKind = "passage" | "question";

export interface CutPassage {
  readonly kind: "passage";
  readonly startU16: number;
  readonly endU16: number;
  readonly headingU16: number;
  readonly heading: string;
  readonly text: string;
  /** 32-byte SHA-256 of passage body `text` ONLY (excludes atom title/heading so renames keep serving). */
  readonly contentHash: Uint8Array;
}

export interface CutQuestion {
  readonly kind: "question";
  readonly startU16: number;
  readonly endU16: number;
  readonly text: string;
  /** 32-byte SHA-256 of question `text`. */
  readonly contentHash: Uint8Array;
}

export interface CutDocumentResult {
  /** Text after applying `maxBytes` UTF-8 ceiling (every offset indexes into this string). */
  readonly boundedText: string;
  readonly truncated: boolean;
  /** UTF-16 offset where document body begins (after closed YAML frontmatter, else 0). */
  readonly bodyStartU16: number;
  readonly questions: readonly CutQuestion[];
  readonly passages: readonly CutPassage[];
}

export interface CutPassagesOptions {
  /** When `true` (default), parses YAML frontmatter `queries:`, ATX headings, fences, and link lists. */
  markdown?: boolean;
  /** Maximum UTF-8 bytes read from `text` (defaults to `TEXT_LIMIT` = 64 KiB). */
  maxBytes?: number;
  /** Maximum code points per passage (defaults to `PASSAGE_MAX_CP` = 1,500). */
  maxPassageCp?: number;
  /** Maximum frontmatter `queries:` rows extracted (defaults to `QUERIES_MAX_PER_ATOM` = 24). */
  maxQueries?: number;
  /** Optional UTF-8 byte ceiling across extracted frontmatter `queries:` entries (stops at first entry that would exceed). */
  maxQueryBytes?: number;
  /** When `false`, skips SHA-256 hashing of extracted `queries:` entries (defaults to `true`). */
  hashQuestions?: boolean;
}

interface StepCounter {
  count: number;
}

interface Block {
  startU16: number;
  endU16: number;
  heading: string;
  headingU16: number;
  cp: number;
  isFence: boolean;
  listLike: boolean;
  listHasLink: boolean;
  listHasProse: boolean;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
const isSpaceOrTab = (ch: number): boolean => ch === 0x20 || ch === 0x09;
const isWhitespace = (ch: number): boolean => ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
const isAsciiDigit = (ch: number): boolean => ch >= 0x30 && ch <= 0x39;
const isAsciiWordChar = (ch: number): boolean =>
  (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a) || (ch >= 0x30 && ch <= 0x39);
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/** SM6: 32-byte SHA-256 of passage body text only (title/heading excluded so renames keep serving). */
export function hashPassageBody(text: string): Uint8Array {
  return new Bun.CryptoHasher("sha256").update(text).digest();
}

/** Compares two 32-byte content hashes for exact equality. */
export function contentHashesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function cutUtf8Counted(text: string, maxBytes: number, steps: StepCounter): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  // Fast upper bound: if every UTF-16 unit took at most 3 UTF-8 bytes and fits, skip exact byte math?
  // Still count steps in one linear pass only when needed.
  if (text.length * 3 <= maxBytes) {
    steps.count += text.length;
    return { text, truncated: false };
  }
  let bytes = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    let unitLen = 1;
    let charBytes: number;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (isHighSurrogate(code) && i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
      charBytes = 4;
      unitLen = 2;
    } else {
      charBytes = 3;
    }
    steps.count += unitLen;
    if (bytes + charBytes > maxBytes) {
      return { text: text.slice(0, i), truncated: true };
    }
    bytes += charBytes;
    i += unitLen;
  }
  return { text, truncated: false };
}

function findNewline(text: string, pos: number, len: number, steps: StepCounter): number {
  let i = pos;
  while (i < len) {
    steps.count++;
    if (text.charCodeAt(i) === 0x0a) return i;
    i++;
  }
  return len;
}

function countCodePointsRange(text: string, start: number, end: number, steps: StepCounter): number {
  let cp = 0;
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code) && i + 1 < end && isLowSurrogate(text.charCodeAt(i + 1))) {
      steps.count += 2;
      i += 2;
    } else {
      steps.count++;
      i++;
    }
    cp++;
  }
  return cp;
}

function clipCodePoints(text: string, maxCp: number, steps: StepCounter): string {
  if (maxCp <= 0) return "";
  let cp = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    const step = isHighSurrogate(code) && i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1;
    steps.count += step;
    if (cp >= maxCp) return text.slice(0, i);
    cp++;
    i += step;
  }
  return text;
}

function trimRange(text: string, start: number, end: number, steps: StepCounter): [number, number] {
  let s = start;
  let e = end;
  while (s < e && isWhitespace(text.charCodeAt(s))) {
    steps.count++;
    s++;
  }
  while (e > s && isWhitespace(text.charCodeAt(e - 1))) {
    steps.count++;
    e--;
  }
  return [s, e];
}

function isBlankLine(text: string, start: number, rawEnd: number, steps: StepCounter): boolean {
  let i = start;
  while (i < rawEnd) {
    steps.count++;
    if (!isSpaceOrTab(text.charCodeAt(i))) return false;
    i++;
  }
  return true;
}

function countLeadingSpaces(text: string, start: number, rawEnd: number, limit: number, steps: StepCounter): { spaces: number; pos: number } {
  let spaces = 0;
  let i = start;
  while (i < rawEnd && spaces < limit) {
    steps.count++;
    if (text.charCodeAt(i) !== 0x20) break;
    spaces++;
    i++;
  }
  return { spaces, pos: i };
}

/**
 * Unquotes a single YAML scalar line item in O(len) time without regex backtracking.
 * Handles plain values (stripping trailing ` #comment` preceded by whitespace),
 * single-quoted `'...'` (`''` -> `'`), and double-quoted `"..."` (`\"`, `\\`, `\n`, `\t`, `\r`).
 */
function parseYamlListScalar(raw: string, steps: StepCounter): string {
  const len = raw.length;
  let s = 0;
  let e = len;
  while (s < e && isSpaceOrTab(raw.charCodeAt(s))) {
    steps.count++;
    s++;
  }
  while (e > s && isSpaceOrTab(raw.charCodeAt(e - 1))) {
    steps.count++;
    e--;
  }
  if (s >= e) return "";

  const first = raw.charCodeAt(s);
  if (first === 0x27) {
    // Single-quoted YAML string
    let out = "";
    let i = s + 1;
    let closed = false;
    while (i < e) {
      steps.count++;
      const ch = raw.charCodeAt(i);
      if (ch === 0x27) {
        if (i + 1 < e && raw.charCodeAt(i + 1) === 0x27) {
          steps.count++;
          out += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      out += raw[i]!;
      i++;
    }
    if (closed) {
      // Allow only spaces/tabs or `#comment` after closing quote.
      while (i < e && isSpaceOrTab(raw.charCodeAt(i))) {
        steps.count++;
        i++;
      }
      if (i === e || raw.charCodeAt(i) === 0x23) return out.trim();
    }
    return raw.slice(s, e).trim();
  }

  if (first === 0x22) {
    // Double-quoted YAML string
    let out = "";
    let i = s + 1;
    let closed = false;
    while (i < e) {
      steps.count++;
      const ch = raw.charCodeAt(i);
      if (ch === 0x5c && i + 1 < e) {
        steps.count++;
        const next = raw.charCodeAt(i + 1);
        if (next === 0x6e) out += "\n";
        else if (next === 0x74) out += "\t";
        else if (next === 0x72) out += "\r";
        else out += raw[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === 0x22) {
        closed = true;
        i++;
        break;
      }
      out += raw[i]!;
      i++;
    }
    if (closed) {
      while (i < e && isSpaceOrTab(raw.charCodeAt(i))) {
        steps.count++;
        i++;
      }
      if (i === e || raw.charCodeAt(i) === 0x23) return out.trim();
    }
    return raw.slice(s, e).trim();
  }

  // Plain scalar: strip inline comment (`#...` at start or ` #...` preceded by space/tab).
  let i = s;
  let cutEnd = e;
  while (i < e) {
    steps.count++;
    if (raw.charCodeAt(i) === 0x23 && (i === s || isSpaceOrTab(raw.charCodeAt(i - 1)))) {
      cutEnd = i;
      break;
    }
    i++;
  }
  while (cutEnd > s && isSpaceOrTab(raw.charCodeAt(cutEnd - 1))) {
    steps.count++;
    cutEnd--;
  }
  return raw.slice(s, cutEnd);
}

interface FrontmatterScan {
  bodyStartU16: number;
  questions: CutQuestion[];
  unclosedTruncated: boolean;
}

function scanFrontmatter(
  text: string,
  truncated: boolean,
  maxQueries: number,
  maxQueryBytes: number | undefined,
  hashQuestions: boolean,
  steps: StepCounter,
): FrontmatterScan {
  const len = text.length;
  const startPos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (startPos > 0) steps.count++;

  if (len - startPos < 4) return { bodyStartU16: startPos, questions: [], unclosedTruncated: false };
  if (
    text.charCodeAt(startPos) !== 0x2d ||
    text.charCodeAt(startPos + 1) !== 0x2d ||
    text.charCodeAt(startPos + 2) !== 0x2d
  ) {
    return { bodyStartU16: startPos, questions: [], unclosedTruncated: false };
  }
  const openAfter = text.charCodeAt(startPos + 3);
  if (openAfter !== 0x0a && !(openAfter === 0x0d && startPos + 4 < len && text.charCodeAt(startPos + 4) === 0x0a)) {
    return { bodyStartU16: startPos, questions: [], unclosedTruncated: false };
  }
  const openLen = openAfter === 0x0d ? 5 : 4;
  steps.count += openLen;

  let pos = startPos + openLen;
  let closed = false;
  let bodyStart = len;
  let inQueries = false;
  let queryBytes = 0;
  let bytesExhausted = false;
  const questions: CutQuestion[] = [];
  const seenQuestions = new Set<string>();

  while (pos <= len) {
    const lineStart = pos;
    const nl = findNewline(text, pos, len, steps);
    const rawEnd = nl > lineStart && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    const lineLen = rawEnd - lineStart;

    if (
      lineLen === 3 &&
      ((text.charCodeAt(lineStart) === 0x2d && text.charCodeAt(lineStart + 1) === 0x2d && text.charCodeAt(lineStart + 2) === 0x2d) ||
        (text.charCodeAt(lineStart) === 0x2e && text.charCodeAt(lineStart + 1) === 0x2e && text.charCodeAt(lineStart + 2) === 0x2e))
    ) {
      closed = true;
      bodyStart = nl < len ? nl + 1 : len;
      break;
    }

    // Check top-level `queries:` key (0 leading spaces) or sequence item inside `queries:`.
    let lead = 0;
    while (lead < lineLen && isSpaceOrTab(text.charCodeAt(lineStart + lead))) {
      steps.count++;
      lead++;
    }
    const contentStart = lineStart + lead;
    const isBlankOrComment = contentStart === rawEnd || text.charCodeAt(contentStart) === 0x23;

    if (!isBlankOrComment) {
      if (lead === 0 && rawEnd - lineStart >= 8 && text.startsWith("queries:", lineStart)) {
        // Confirm rest after `queries:` is only spaces/tabs or `#comment`.
        let k = lineStart + 8;
        while (k < rawEnd && isSpaceOrTab(text.charCodeAt(k))) {
          steps.count++;
          k++;
        }
        inQueries = k === rawEnd || text.charCodeAt(k) === 0x23;
      } else if (inQueries) {
        const isDashItem =
          text.charCodeAt(contentStart) === 0x2d &&
          contentStart + 1 < rawEnd &&
          isSpaceOrTab(text.charCodeAt(contentStart + 1));
        if (isDashItem) {
          if (!bytesExhausted && questions.length < maxQueries) {
            const valStart = contentStart + 2;
            const rawVal = text.slice(valStart, rawEnd);
            const cleaned = clipCodePoints(parseYamlListScalar(rawVal, steps), QUERY_MAX_CP, steps);
            if (cleaned.length > 0 && !seenQuestions.has(cleaned)) {
              const entryBytes = maxQueryBytes !== undefined ? Buffer.byteLength(cleaned, "utf8") : 0;
              if (maxQueryBytes !== undefined && queryBytes + entryBytes > maxQueryBytes) {
                bytesExhausted = true;
              } else {
                queryBytes += entryBytes;
                seenQuestions.add(cleaned);
                questions.push({
                  kind: "question",
                  startU16: valStart,
                  endU16: rawEnd,
                  text: cleaned,
                  contentHash: hashQuestions ? hashPassageBody(cleaned) : EMPTY_QUESTION_HASH,
                });
              }
            }
          }
        } else if (lead === 0) {
          inQueries = false;
        }
      }
    }

    if (nl === len) break;
    pos = nl + 1;
  }

  if (!closed) {
    if (truncated) {
      return { bodyStartU16: len, questions: [], unclosedTruncated: true };
    }
    return { bodyStartU16: startPos, questions: [], unclosedTruncated: false };
  }
  return { bodyStartU16: bodyStart, questions, unclosedTruncated: false };
}

/**
 * Classifies one non-blank line inside a potential bullet-link-list block in strictly O(lineLen)
 * time (every character visited at most once; unclosed `[[` or `[` immediately reports prose).
 */
function classifyListLine(
  text: string,
  lineStart: number,
  rawEnd: number,
  steps: StepCounter,
): { isListItem: boolean; isContinuation: boolean; hasLink: boolean; hasProse: boolean } {
  let lead = 0;
  let i = lineStart;
  while (i < rawEnd && isSpaceOrTab(text.charCodeAt(i))) {
    steps.count++;
    lead++;
    i++;
  }

  let isListItem = false;
  let contentStart = i;

  if (lead <= 3 && i < rawEnd) {
    const ch = text.charCodeAt(i);
    if ((ch === 0x2d || ch === 0x2a || ch === 0x2b) && i + 1 < rawEnd && isSpaceOrTab(text.charCodeAt(i + 1))) {
      isListItem = true;
      contentStart = i + 2;
    } else if (isAsciiDigit(ch)) {
      let d = i;
      while (d < rawEnd && d - i < 9 && isAsciiDigit(text.charCodeAt(d))) {
        steps.count++;
        d++;
      }
      if (d < rawEnd && (text.charCodeAt(d) === 0x2e || text.charCodeAt(d) === 0x29) && d + 1 < rawEnd && isSpaceOrTab(text.charCodeAt(d + 1))) {
        isListItem = true;
        contentStart = d + 2;
      }
    }
  }

  const isContinuation = !isListItem && lead >= 2;
  if (!isListItem && !isContinuation) {
    return { isListItem: false, isContinuation: false, hasLink: false, hasProse: true };
  }

  // Scan remainder strictly forward once: accept [[...]], [...](...), <https?://...>, `...`,
  // whitespace, and punctuation/separators; any unclosed link token or bare word marks prose.
  let p = contentStart;
  let hasLink = false;
  while (p < rawEnd) {
    const ch = text.charCodeAt(p);
    steps.count++;

    if (ch === 0x5b && p + 1 < rawEnd && text.charCodeAt(p + 1) === 0x5b) {
      // Wiki-link [[...]]
      steps.count++;
      let q = p + 2;
      let foundClose = false;
      while (q + 1 < rawEnd) {
        steps.count++;
        if (text.charCodeAt(q) === 0x5d && text.charCodeAt(q + 1) === 0x5d) {
          steps.count++;
          foundClose = q > p + 2;
          p = q + 2;
          break;
        }
        q++;
      }
      if (!foundClose) return { isListItem, isContinuation, hasLink, hasProse: true };
      hasLink = true;
      continue;
    }

    if (ch === 0x5b) {
      // Markdown link [label](target)
      let q = p + 1;
      let closeBracket = -1;
      while (q < rawEnd) {
        steps.count++;
        if (text.charCodeAt(q) === 0x5d) {
          closeBracket = q;
          break;
        }
        q++;
      }
      if (closeBracket === -1 || closeBracket + 1 >= rawEnd || text.charCodeAt(closeBracket + 1) !== 0x28) {
        return { isListItem, isContinuation, hasLink, hasProse: true };
      }
      let r = closeBracket + 2;
      let closeParen = -1;
      while (r < rawEnd) {
        steps.count++;
        if (text.charCodeAt(r) === 0x29) {
          closeParen = r;
          break;
        }
        r++;
      }
      if (closeParen === -1 || closeParen === closeBracket + 2) {
        return { isListItem, isContinuation, hasLink, hasProse: true };
      }
      hasLink = true;
      p = closeParen + 1;
      continue;
    }

    if (ch === 0x3c) {
      // Autolink <https://...> or <http://...>
      let q = p + 1;
      let closeAngle = -1;
      while (q < rawEnd) {
        steps.count++;
        if (text.charCodeAt(q) === 0x3e) {
          closeAngle = q;
          break;
        }
        q++;
      }
      if (closeAngle !== -1 && (text.startsWith("https://", p + 1) || text.startsWith("http://", p + 1))) {
        hasLink = true;
        p = closeAngle + 1;
        continue;
      }
      return { isListItem, isContinuation, hasLink, hasProse: true };
    }

    if (ch === 0x60) {
      // Backtick span accepted only if it looks like a URL or file path (contains `/` or `://`).
      let q = p + 1;
      let closeTick = -1;
      let hasSlash = false;
      while (q < rawEnd) {
        steps.count++;
        const qc = text.charCodeAt(q);
        if (qc === 0x60) {
          closeTick = q;
          break;
        }
        if (qc === 0x2f) hasSlash = true;
        q++;
      }
      if (closeTick !== -1 && hasSlash && closeTick > p + 1) {
        hasLink = true;
        p = closeTick + 1;
        continue;
      }
      return { isListItem, isContinuation, hasLink, hasProse: true };
    }

    // Reject any bare alphanumeric/Unicode word outside a link (surrogate-pair aware).
    const step = isHighSurrogate(ch) && p + 1 < rawEnd && isLowSurrogate(text.charCodeAt(p + 1)) ? 2 : 1;
    if (isAsciiWordChar(ch) || (ch >= 0x80 && WORD_CHAR_RE.test(text.slice(p, p + step)))) {
      return { isListItem, isContinuation, hasLink, hasProse: true };
    }

    p += step;
  }

  return { isListItem, isContinuation, hasLink, hasProse: false };
}

function parseAtxHeading(
  text: string,
  afterSpaces: number,
  rawEnd: number,
  steps: StepCounter,
): string | null {
  if (afterSpaces >= rawEnd || text.charCodeAt(afterSpaces) !== 0x23) return null;
  let hashes = 0;
  while (afterSpaces + hashes < rawEnd && hashes <= 6) {
    steps.count++;
    if (text.charCodeAt(afterSpaces + hashes) !== 0x23) break;
    hashes++;
  }
  if (hashes === 0 || hashes > 6) return null;
  const afterHashes = afterSpaces + hashes;
  if (afterHashes < rawEnd && !isSpaceOrTab(text.charCodeAt(afterHashes))) return null;

  let textStart = afterHashes;
  while (textStart < rawEnd && isSpaceOrTab(text.charCodeAt(textStart))) {
    steps.count++;
    textStart++;
  }
  let textEnd = rawEnd;
  while (textEnd > textStart && isSpaceOrTab(text.charCodeAt(textEnd - 1))) {
    steps.count++;
    textEnd--;
  }
  if (textEnd > textStart && text.charCodeAt(textEnd - 1) === 0x23) {
    let hashStart = textEnd;
    while (hashStart > textStart && text.charCodeAt(hashStart - 1) === 0x23) {
      steps.count++;
      hashStart--;
    }
    if (hashStart === textStart || isSpaceOrTab(text.charCodeAt(hashStart - 1))) {
      let trimmed = hashStart;
      while (trimmed > textStart && isSpaceOrTab(text.charCodeAt(trimmed - 1))) {
        steps.count++;
        trimmed--;
      }
      textEnd = trimmed;
    }
  }
  if (textEnd <= textStart) return null;

  // Replace tabs with single spaces in one linear pass (matching `text.ts` `parseMarkdownHeadings`).
  let out = "";
  let inTab = false;
  for (let i = textStart; i < textEnd; i++) {
    steps.count++;
    const ch = text.charCodeAt(i);
    if (ch === 0x09) {
      if (!inTab) {
        out += " ";
        inTab = true;
      }
    } else {
      out += text[i]!;
      inTab = false;
    }
  }
  return clipCodePoints(out, HEADING_LIMIT, steps);
}

/**
 * Splits a single block larger than `maxPassageCp` into chunks `<= maxPassageCp` code points,
 * preferring newline, then space/tab, then code-point boundaries (never splitting a surrogate pair).
 * Every chunk strictly satisfies `text.slice(startU16, endU16) === chunk.text`.
 */
function splitOversizedBlock(
  text: string,
  startU16: number,
  endU16: number,
  heading: string,
  headingU16: number,
  maxPassageCp: number,
  steps: StepCounter,
  out: CutPassage[],
): void {
  let cursor = startU16;
  while (cursor < endU16) {
    while (cursor < endU16 && isWhitespace(text.charCodeAt(cursor))) {
      steps.count++;
      cursor++;
    }
    if (cursor >= endU16) break;

    let cp = 0;
    let i = cursor;
    let lastNewline = -1;
    let lastSpace = -1;

    while (i < endU16 && cp < maxPassageCp) {
      const code = text.charCodeAt(i);
      const step = isHighSurrogate(code) && i + 1 < endU16 && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1;
      steps.count += step;
      if (code === 0x0a) lastNewline = i;
      else if (code === 0x20 || code === 0x09 || code === 0x0d) lastSpace = i;
      cp++;
      i += step;
    }

    let splitAt = i;
    if (i < endU16) {
      if (lastNewline > cursor) splitAt = lastNewline;
      else if (lastSpace > cursor) splitAt = lastSpace;
    }

    const [ts, te] = trimRange(text, cursor, splitAt, steps);
    if (te > ts) {
      const body = text.slice(ts, te);
      out.push({
        kind: "passage",
        startU16: ts,
        endU16: te,
        headingU16,
        heading,
        text: body,
        contentHash: hashPassageBody(body),
      });
    }
    cursor = splitAt === cursor ? i : splitAt;
  }
}

/**
 * Step-counted passage cutter used directly by tests (`passages.test.ts`) to prove strict O(N)
 * linear time across adversarial Markdown/text inputs and seeded fuzz (modeled on `parseLinksCounted`).
 */
export function cutPassagesCounted(
  text: string,
  options: CutPassagesOptions = {},
): CutDocumentResult & { readonly steps: number } {
  const steps: StepCounter = { count: 0 };
  const markdown = options.markdown !== false;
  const maxBytes = options.maxBytes ?? PASSAGE_TEXT_BYTES_MAX;
  const maxPassageCp = Math.max(1, options.maxPassageCp ?? PASSAGE_MAX_CP);
  const maxQueries = Math.max(0, options.maxQueries ?? QUERIES_MAX_PER_ATOM);
  const maxQueryBytes = options.maxQueryBytes !== undefined ? Math.max(0, options.maxQueryBytes) : undefined;
  const hashQuestions = options.hashQuestions !== false;

  const bounded = cutUtf8Counted(text, maxBytes, steps);
  const doc = bounded.text;
  const len = doc.length;
  if (len === 0) {
    return {
      boundedText: doc,
      truncated: bounded.truncated,
      bodyStartU16: 0,
      questions: [],
      passages: [],
      steps: steps.count,
    };
  }

  let bodyStartU16 = 0;
  let questions: CutQuestion[] = [];
  if (markdown) {
    const fm = scanFrontmatter(doc, bounded.truncated, maxQueries, maxQueryBytes, hashQuestions, steps);
    if (fm.unclosedTruncated) {
      return {
        boundedText: doc,
        truncated: true,
        bodyStartU16: len,
        questions: [],
        passages: [],
        steps: steps.count,
      };
    }
    bodyStartU16 = fm.bodyStartU16;
    questions = fm.questions;
  }

  // First pass (strictly monotonic O(N)): split body into heading-tagged blocks, keeping fenced
  // code blocks atomic and classifying bullet-link-list blocks.
  const blocks: Block[] = [];
  let pos = bodyStartU16;
  let currentHeading = "";
  let currentHeadingU16 = -1;
  let fenceChar = 0;
  let fenceLen = 0;
  let openBlock: Block | null = null;

  const closeBlock = () => {
    if (openBlock !== null) {
      const [ts, te] = trimRange(doc, openBlock.startU16, openBlock.endU16, steps);
      if (te > ts) {
        openBlock.startU16 = ts;
        openBlock.endU16 = te;
        openBlock.cp = countCodePointsRange(doc, ts, te, steps);
        blocks.push(openBlock);
      }
      openBlock = null;
    }
  };

  while (pos < len) {
    const lineStart = pos;
    const nl = findNewline(doc, pos, len, steps);
    const rawEnd = nl > lineStart && doc.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    const nextPos = nl < len ? nl + 1 : len;

    if (!markdown) {
      if (isBlankLine(doc, lineStart, rawEnd, steps)) {
        closeBlock();
      } else if (openBlock === null) {
        openBlock = {
          startU16: lineStart,
          endU16: rawEnd,
          heading: "",
          headingU16: -1,
          cp: 0,
          isFence: false,
          listLike: false,
          listHasLink: false,
          listHasProse: true,
        };
      } else {
        openBlock.endU16 = rawEnd;
      }
      pos = nextPos;
      continue;
    }

    const { spaces, pos: i } = countLeadingSpaces(doc, lineStart, rawEnd, 4, steps);

    if (fenceChar !== 0) {
      // Inside a fenced code block: blank lines stay inside the block.
      if (openBlock === null) {
        openBlock = {
          startU16: lineStart,
          endU16: rawEnd,
          heading: currentHeading,
          headingU16: currentHeadingU16,
          cp: 0,
          isFence: true,
          listLike: false,
          listHasLink: false,
          listHasProse: true,
        };
      } else {
        openBlock.endU16 = rawEnd;
      }
      if (spaces < 4) {
        let run = 0;
        while (i + run < rawEnd) {
          steps.count++;
          if (doc.charCodeAt(i + run) !== fenceChar) break;
          run++;
        }
        if (run >= fenceLen) {
          let j = i + run;
          while (j < rawEnd && isSpaceOrTab(doc.charCodeAt(j))) {
            steps.count++;
            j++;
          }
          if (j === rawEnd) {
            fenceChar = 0;
            fenceLen = 0;
            closeBlock();
          }
        }
      }
      pos = nextPos;
      continue;
    }

    if (isBlankLine(doc, lineStart, rawEnd, steps)) {
      closeBlock();
      pos = nextPos;
      continue;
    }

    if (spaces < 4 && i < rawEnd) {
      const ch = doc.charCodeAt(i);
      if (ch === 0x60 || ch === 0x7e) {
        let run = 0;
        while (i + run < rawEnd) {
          steps.count++;
          if (doc.charCodeAt(i + run) !== ch) break;
          run++;
        }
        if (run >= 3) {
          let hasBacktickInfo = false;
          if (ch === 0x60) {
            for (let k = i + run; k < rawEnd; k++) {
              steps.count++;
              if (doc.charCodeAt(k) === 0x60) {
                hasBacktickInfo = true;
                break;
              }
            }
          }
          if (!hasBacktickInfo) {
            closeBlock();
            fenceChar = ch;
            fenceLen = run;
            openBlock = {
              startU16: lineStart,
              endU16: rawEnd,
              heading: currentHeading,
              headingU16: currentHeadingU16,
              cp: 0,
              isFence: true,
              listLike: false,
              listHasLink: false,
              listHasProse: true,
            };
            pos = nextPos;
            continue;
          }
        }
      }

      if (ch === 0x23) {
        const headingText = parseAtxHeading(doc, i, rawEnd, steps);
        if (headingText !== null) {
          closeBlock();
          currentHeading = headingText;
          currentHeadingU16 = lineStart;
          pos = nextPos;
          continue;
        }
      }
    }

    // Ordinary paragraph or list line.
    const listInfo = classifyListLine(doc, lineStart, rawEnd, steps);
    if (openBlock === null) {
      openBlock = {
        startU16: lineStart,
        endU16: rawEnd,
        heading: currentHeading,
        headingU16: currentHeadingU16,
        cp: 0,
        isFence: false,
        listLike: listInfo.isListItem,
        listHasLink: listInfo.hasLink,
        listHasProse: listInfo.hasProse,
      };
    } else {
      openBlock.endU16 = rawEnd;
      if (openBlock.listLike && !openBlock.listHasProse) {
        if (listInfo.isListItem || listInfo.isContinuation) {
          if (listInfo.hasLink) openBlock.listHasLink = true;
          if (listInfo.hasProse) openBlock.listHasProse = true;
        } else {
          openBlock.listHasProse = true;
        }
      }
    }
    pos = nextPos;
  }
  closeBlock();

  // Second pass: skip link-only bullet lists (SM4) and pack consecutive whole paragraphs under
  // the same heading up to `maxPassageCp` code points (SM2c).
  const passages: CutPassage[] = [];
  let openPassage: { startU16: number; endU16: number; heading: string; headingU16: number; cp: number } | null = null;

  const flushPassage = () => {
    if (openPassage === null) return;
    const body = doc.slice(openPassage.startU16, openPassage.endU16);
    if (body.length > 0) {
      passages.push({
        kind: "passage",
        startU16: openPassage.startU16,
        endU16: openPassage.endU16,
        headingU16: openPassage.headingU16,
        heading: openPassage.heading,
        text: body,
        contentHash: hashPassageBody(body),
      });
    }
    openPassage = null;
  };

  for (const block of blocks) {
    // SM4: bullet lists of links alone make poor passages and are skipped; relations surface them.
    if (markdown && !block.isFence && block.listLike && block.listHasLink && !block.listHasProse) {
      flushPassage();
      continue;
    }

    if (openPassage !== null && openPassage.headingU16 !== block.headingU16) {
      flushPassage();
    }

    if (block.cp > maxPassageCp) {
      flushPassage();
      splitOversizedBlock(doc, block.startU16, block.endU16, block.heading, block.headingU16, maxPassageCp, steps, passages);
      continue;
    }

    if (openPassage === null) {
      openPassage = {
        startU16: block.startU16,
        endU16: block.endU16,
        heading: block.heading,
        headingU16: block.headingU16,
        cp: block.cp,
      };
      continue;
    }

    const gapCp = countCodePointsRange(doc, openPassage.endU16, block.startU16, steps);
    if (openPassage.cp + gapCp + block.cp <= maxPassageCp) {
      openPassage.endU16 = block.endU16;
      openPassage.cp += gapCp + block.cp;
    } else {
      flushPassage();
      openPassage = {
        startU16: block.startU16,
        endU16: block.endU16,
        heading: block.heading,
        headingU16: block.headingU16,
        cp: block.cp,
      };
    }
  }
  flushPassage();

  return {
    boundedText: doc,
    truncated: bounded.truncated,
    bodyStartU16,
    questions,
    passages,
    steps: steps.count,
  };
}

/**
 * SM1, SM2c, SM4, SM6, SM7: cuts Markdown or plain text into bounded whole-paragraph passages and
 * frontmatter `queries:` entries, skipping bullet lists of links and hashing passage bodies only.
 */
export function cutPassages(text: string, options?: CutPassagesOptions): CutDocumentResult {
  const { steps: _steps, ...result } = cutPassagesCounted(text, options);
  return result;
}

/**
 * SM6: verifies a stored vector row's `content_hash` against an already-computed `CutDocumentResult`.
 * Fast path checks the exact stored `(startU16, endU16)` passage directly (distinguishing identical
 * paragraphs under different headings); if offsets shifted after an edit elsewhere in the note,
 * falls back to matching `expectedHash` across live passages. Returns `null` when no live passage
 * matches (stale row must be dropped).
 */
export function verifyPassageInCut(
  cut: CutDocumentResult,
  startU16: number,
  endU16: number,
  expectedHash: Uint8Array,
): CutPassage | null {
  if (expectedHash.byteLength !== 32) return null;
  if (startU16 >= cut.bodyStartU16 && endU16 > startU16 && endU16 <= cut.boundedText.length) {
    for (const passage of cut.passages) {
      if (passage.startU16 === startU16 && passage.endU16 === endU16) {
        if (contentHashesEqual(passage.contentHash, expectedHash)) return passage;
        break;
      }
    }
  }
  for (const passage of cut.passages) {
    if (contentHashesEqual(passage.contentHash, expectedHash)) {
      return passage;
    }
  }
  return null;
}

/**
 * SM6: verifies a stored vector row's `content_hash` live against `docText`.
 * Fast path checks `startU16..endU16` directly; if offsets shifted after an edit elsewhere in the
 * note, falls back to matching `expectedHash` across live passages. Returns `null` when no live
 * passage matches (stale row must be dropped).
 */
export function verifyPassageAtOffset(
  docText: string,
  startU16: number,
  endU16: number,
  expectedHash: Uint8Array,
  options?: CutPassagesOptions,
): CutPassage | null {
  return verifyPassageInCut(cutPassages(docText, options), startU16, endU16, expectedHash);
}

const BODY_META_KEYS = ["date", "from", "state"] as const;
const BODY_META_VALUE_MAX_CP = 120;
const BODY_META_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\s]+/g;

function truncateCodePoints(text: string, maxCp: number): string {
  let count = 0;
  let end = 0;
  while (end < text.length && count < maxCp) {
    const cp = text.codePointAt(end)!;
    end += cp > 0xffff ? 2 : 1;
    count++;
  }
  return end < text.length ? text.slice(0, end).trimEnd() : text;
}

function collectBodyMetaEntries(doc: JsonObject): Array<{ key: (typeof BODY_META_KEYS)[number]; value: string }> {
  const fields = (doc as Record<string, unknown>).fields;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return [];
  const rec = fields as Record<string, unknown>;
  const out: Array<{ key: (typeof BODY_META_KEYS)[number]; value: string }> = [];
  for (const key of BODY_META_KEYS) {
    if (!Object.hasOwn(rec, key)) continue;
    const raw = rec[key];
    let text = "";
    if (typeof raw === "string") {
      text = truncateCodePoints(raw.replace(BODY_META_STRIP_RE, " ").trim(), BODY_META_VALUE_MAX_CP);
    } else if (typeof raw === "number" && Number.isFinite(raw)) {
      text = String(raw);
    }
    if (text.length > 0) out.push({ key, value: text });
  }
  return out;
}

/**
 * SM13: extracts the compact metadata line (`date: <v> · from: <v> · state: <v>`) from
 * `doc.fields` so body passages stay embeddable by date/from/state without ever emitting raw
 * `fields` (`tags`, `queries`, `summary`, etc.) as a returned passage.
 */
export function formatBodyMetaLine(doc: JsonObject): string {
  return collectBodyMetaEntries(doc)
    .map(e => `${e.key}: ${e.value}`)
    .join(" · ");
}

/**
 * SM13: extracts only the sanitized metadata *values* from `doc.fields` (`date`, `from`, `state`)
 * for BM25 matching so literal key labels like `"date"` or `"state"` never trigger false hits.
 */
export function formatBodyMetaValues(doc: JsonObject): string {
  return collectBodyMetaEntries(doc)
    .map(e => e.value)
    .join(" ");
}

const FALLBACK_EXCLUDED_FIELDS = new Set(["tags", "queries"]);

/**
 * SM13: bounded plain-text projection of `doc.fields` excluding `tags` and `queries` only
 * (keeping `summary` and other properties as real text) for properties-only Markdown notes that
 * have no body passage.
 */
export function projectFallbackFieldsText(doc: JsonObject): string {
  const fields = (doc as Record<string, unknown>).fields;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return "";
  const rec = fields as Record<string, unknown>;
  const filtered: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of Object.keys(rec)) {
    if (!Object.hasOwn(rec, key) || FALLBACK_EXCLUDED_FIELDS.has(key)) continue;
    filtered[key] = rec[key];
    hasAny = true;
  }
  if (!hasAny) return "";
  return projectFieldsText(filtered);
}

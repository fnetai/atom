// SR4, SR5, SR7, SR8: reading a type's searchable paths, extracting an atom's bounded UTF-8 text,
// fingerprinting a type's effective search paths for sweeps, and cutting a bounded passage with
// UTF-16 match ranges.

import type { Json, JsonObject, MatchRange } from "../../contract/model";
import type { EnglishFormPlan, EnglishFormSlot } from "./english";
import { mapRange, mapText, mergeRanges, nameWordSpans, strip, wordsOf } from "./fold";
import type { TextBand } from "./search-rank";

/** SR4: maximum bytes of UTF-8 indexed as an atom's text. */
export const TEXT_LIMIT = 64 * 1024;

/** SR8: maximum code points in a returned passage, including any `…`. */
export const PASSAGE_LIMIT = 160;

/** SR16: maximum code points in a returned Markdown heading, including any `…`. */
export const HEADING_LIMIT = 160;

/** SR16: maximum word span (inclusive) qualifying for proximity band 3. */
export const PROXIMITY_WINDOW_WORDS = 10;

/** SR16: standard BM25 length-normalised term-frequency constants (zero store-wide stats / zero IDF). */
export const TF_K1 = 1.2;
export const TF_B = 0.75;
export const TF_AVG_WORDS = 500;

/** SR16: per-document local ranking score computed solely from one visible atom's own name and text. */
export interface TextMatchScore {
  readonly band: TextBand;
  readonly nameHits: number;
  readonly tfScore: number;
}

/** SR6, SR16: partial fallback score combining distinct matched words across name and text. */
export interface PartialMatchScore extends TextMatchScore {
  readonly matchedWords: number;
  readonly bodyMatchedWords: number;
  readonly nameMatchedWords: number;
  readonly isForm: boolean;
}

/** SR7, SR11: maximum words accepted in a search query. */
export const SEARCH_WORDS_MAX = 8;

/** SR5: sweep transaction bounds. */
export const SWEEP_ATOMS_LIMIT = 1000;
export const SWEEP_TEXT_BYTES = 4 * 1024 * 1024;
export const SWEEP_DOC_BYTES = 64 * 1024 * 1024;

/** T2: maximum `extends` steps in a type chain (excluding `atom`). */
export const TYPE_CHAIN_MAX = 8;

/** FL9: exact closed 5-URN allowlist of Atom-owned file types allowed `search: true` text indexing. */
export const SEARCHABLE_BUILTIN_TYPE_URNS: ReadonlySet<string> = new Set([
  "type/atom.file",
  "type/atom.file.markdown",
  "type/atom.file.text",
  "type/atom.file.json",
  "type/atom.file.yaml",
]);

/** FL9: markdown file type URN that additionally contributes bounded plain-text `doc.fields` projection. */
export const MARKDOWN_FILE_TYPE_URN = "type/atom.file.markdown";

/** FL9: markdown file type name stored on `atom.type`. */
export const MARKDOWN_FILE_TYPE_NAME = "atom.file.markdown";

/** Returns `true` when an atom's `type` is the built-in Markdown file type (shared by search and vec filler). */
export function isMarkdownAtomType(type: string): boolean {
  return type === MARKDOWN_FILE_TYPE_NAME;
}

/** FL9: bounds for the kernel-side iterative plain-text projection of `doc.fields`. */
export const FIELDS_MAX_DEPTH = 16;
export const FIELDS_MAX_NODES = 1_000;

/** FL9, SR4: true for Atom-owned `type/*` URNs outside the closed 5-URN `type/atom.file*` allowlist. */
export function isNonSearchableBuiltinTypeUrn(urn: string | null | undefined): boolean {
  return urn !== null && urn !== undefined && urn.startsWith("type/") && !SEARCHABLE_BUILTIN_TYPE_URNS.has(urn);
}

export interface SearchPath {
  name: string;
  parts: string[];
  kind: "string" | "list" | "fields";
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const WORD_RE = /[\p{L}\p{N}\p{Co}\p{M}]+/gu;
const ASCII_WORD_RE = /[a-z0-9]+/g;
const IS_ASCII = /^[\x00-\x7f]*$/;
const IS_WORD_CHAR = /[\p{L}\p{N}\p{Co}\p{M}]/u;
const IS_MARK = /\p{General_Category=M}/u;

/** SR16: parsed ATX heading inside a Markdown document's `doc.text`. */
export interface MarkdownHeading {
  text: string;
  lineStart: number;
  textStart: number;
  lineEnd: number;
  sectionEnd: number;
}

/**
 * SR16: parses ATX headings (`#`..`######`) from Markdown text while strictly skipping
 * top-of-file YAML front matter (`---`..`---`/`...`, matching `parseMarkdownFrontmatter`)
 * and CommonMark fenced code blocks (```` ``` ```` and `~~~`).
 */
export function parseMarkdownHeadings(mdText: string, options?: { truncated?: boolean }): MarkdownHeading[] {
  const len = mdText.length;
  if (len === 0) return [];

  let pos = mdText.startsWith("\uFEFF") ? 1 : 0;

  // Skip YAML front matter at top of file (optional BOM already skipped).
  if (mdText.startsWith("---\n", pos) || mdText.startsWith("---\r\n", pos)) {
    const openLen = mdText[pos + 3] === "\r" ? 5 : 4;
    let scan = pos + openLen;
    let closed = false;
    while (scan <= len) {
      const nl = mdText.indexOf("\n", scan);
      const lineEnd = nl === -1 ? len : nl;
      const rawEnd = lineEnd > scan && mdText[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
      const line = mdText.slice(scan, rawEnd);
      if (line === "---" || line === "...") {
        pos = nl === -1 ? len : nl + 1;
        closed = true;
        break;
      }
      if (nl === -1) break;
      scan = nl + 1;
    }
    // Truncated inside front matter by TEXT_LIMIT: never treat YAML `#` comments as headings.
    if (!closed && options?.truncated === true) return [];
  }

  const headings: MarkdownHeading[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  while (pos < len) {
    const lineStart = pos;
    const nl = mdText.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const rawEnd = lineEnd > lineStart && mdText[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    pos = nl === -1 ? len : nl + 1;

    // Count up to 3 leading spaces (4+ spaces is indented code, not a fence or ATX heading).
    let spaces = 0;
    let i = lineStart;
    while (i < rawEnd && spaces < 4 && mdText[i] === " ") {
      spaces++;
      i++;
    }
    if (spaces >= 4) continue;

    if (fenceChar !== "") {
      // Check for closing fence: same char, length >= opening fenceLen, followed only by spaces/tabs.
      let run = 0;
      while (i + run < rawEnd && mdText[i + run] === fenceChar) run++;
      if (run >= fenceLen) {
        let j = i + run;
        while (j < rawEnd && (mdText[j] === " " || mdText[j] === "\t")) j++;
        if (j === rawEnd) {
          fenceChar = "";
          fenceLen = 0;
        }
      }
      continue;
    }

    const ch = i < rawEnd ? mdText[i] : "";
    if (ch === "`" || ch === "~") {
      let run = 0;
      while (i + run < rawEnd && mdText[i + run] === ch) run++;
      if (run >= 3) {
        // CommonMark: backtick fence info string cannot contain backticks.
        const tick = ch === "~" ? -1 : mdText.indexOf("`", i + run);
        if (ch === "~" || tick === -1 || tick >= rawEnd) {
          fenceChar = ch;
          fenceLen = run;
          continue;
        }
      }
      continue;
    }

    if (ch !== "#") continue;
    let hashes = 0;
    while (i + hashes < rawEnd && hashes <= 6 && mdText[i + hashes] === "#") hashes++;
    if (hashes === 0 || hashes > 6) continue;
    const afterHashes = i + hashes;
    if (afterHashes < rawEnd && mdText[afterHashes] !== " " && mdText[afterHashes] !== "\t") continue;

    // Trim leading spaces/tabs after `#` sequence.
    let textStart = afterHashes;
    while (textStart < rawEnd && (mdText[textStart] === " " || mdText[textStart] === "\t")) textStart++;
    // Trim trailing spaces/tabs.
    let textEnd = rawEnd;
    while (textEnd > textStart && (mdText[textEnd - 1] === " " || mdText[textEnd - 1] === "\t")) textEnd--;
    // Strip optional closing `#` sequence preceded by space/tab (or occupying the entire heading).
    if (textEnd > textStart && mdText[textEnd - 1] === "#") {
      let hashStart = textEnd;
      while (hashStart > textStart && mdText[hashStart - 1] === "#") hashStart--;
      if (hashStart === textStart || mdText[hashStart - 1] === " " || mdText[hashStart - 1] === "\t") {
        let trimmed = hashStart;
        while (trimmed > textStart && (mdText[trimmed - 1] === " " || mdText[trimmed - 1] === "\t")) trimmed--;
        textEnd = trimmed;
      }
    }
    if (textEnd <= textStart) continue;

    const text = mdText.slice(textStart, textEnd).replace(/\t+/g, " ");
    headings.push({ text, lineStart, textStart, lineEnd: rawEnd, sectionEnd: len });
  }

  for (let idx = 0; idx + 1 < headings.length; idx++) {
    headings[idx]!.sectionEnd = headings[idx + 1]!.lineStart;
  }
  return headings;
}

/**
 * SR4, SR5: reads `doc.paths` of a single type atom, keeping only paths where SR4 allows `search`:
 * `search === true`, `ref !== true`, kind `"string"` or `"list"`, and a well-formed dot path.
 * Any other entry (including what a format-7 store or snapshot may hold) is passed over.
 */
export function searchPathsFromDoc(doc: JsonObject): SearchPath[] {
  const raw = doc.paths;
  if (!Array.isArray(raw)) return [];
  const paths: SearchPath[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    if (entry.search !== true || entry.ref === true) continue;
    if (entry.type !== "string" && entry.type !== "list") continue;
    if (typeof entry.name !== "string" || entry.name === "") continue;
    const parts = entry.name.split(".");
    if (parts.some(part => part === "")) continue;
    paths.push({ name: entry.name, parts, kind: entry.type });
  }
  return paths;
}

/** SR5: stable fingerprint of a type's effective search paths (empty string when none). */
export function fingerprintOfPaths(paths: readonly SearchPath[]): string {
  if (paths.length === 0) return "";
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(paths.map(path => [path.name, path.kind])))
    .digest("hex")
    .slice(0, 16);
}

/** T4: reads a dot-separated field from `doc` using own keys only, never indexing into arrays. */
function fieldAt(doc: JsonObject, parts: readonly string[]): Json | undefined {
  let at: Json = doc;
  for (const part of parts) {
    if (!isObject(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part]!;
  }
  return at === null ? undefined : at;
}

/** SR4: cuts `text` to at most `maxBytes` of UTF-8, always at a code-point boundary. */
export function cutUtf8(text: string, maxBytes = TEXT_LIMIT): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const need = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + need > maxBytes) break;
    bytes += need;
    i += step;
    end = i;
  }
  return text.slice(0, end);
}

/**
 * FL9, SR4, SR5: search paths contributed by one type atom in an `extends` chain.
 * For `type/atom.file.markdown`, prepends the synthetic `fields` projection path before any
 * `doc.paths` entries (and therefore before inherited `atom.file`'s `text` path).
 * Returns `[]` for any `type/*` URN outside the closed 5-URN `type/atom.file*` allowlist.
 */
export function searchPathsOfTypeAtom(urn: string | null, doc: JsonObject): SearchPath[] {
  if (isNonSearchableBuiltinTypeUrn(urn)) return [];
  const own = searchPathsFromDoc(doc);
  if (urn !== MARKDOWN_FILE_TYPE_URN) return own;
  return [{ name: "fields", parts: ["fields"], kind: "fields" }, ...own.filter(p => p.name !== "fields")];
}

/**
 * FL9: iterative, bounded plain-text projection of string and string-list values inside `doc.fields`
 * in deterministic sorted own-key order (depth <= 16, total visited nodes <= 1,000, sharing SR4's
 * 64 KiB text ceiling). Safe against malformed or deeply nested snapshot-imported `doc.fields`.
 */
export function projectFieldsText(value: unknown): string {
  if (!isObject(value)) return "";
  const lines: string[] = [];
  const stack: Array<{ val: Json; depth: number }> = [{ val: value, depth: 0 }];
  let nodes = 0;
  let bytes = 0;
  while (stack.length > 0) {
    const frame = stack.pop()!;
    nodes += 1;
    if (nodes > FIELDS_MAX_NODES) break;
    const cur = frame.val;
    if (typeof cur === "string") {
      if (cur.length > 0) {
        lines.push(cur);
        bytes += Buffer.byteLength(cur, "utf8") + 1;
        if (bytes >= TEXT_LIMIT) break;
      }
      continue;
    }
    if (frame.depth >= FIELDS_MAX_DEPTH) continue;
    const remaining = FIELDS_MAX_NODES - nodes;
    if (remaining <= 0) break;
    if (Array.isArray(cur)) {
      const limit = Math.min(cur.length, remaining);
      for (let i = limit - 1; i >= 0; i--) {
        const item = cur[i];
        if (item !== undefined) stack.push({ val: item, depth: frame.depth + 1 });
      }
    } else if (isObject(cur)) {
      const keys = Object.keys(cur).sort();
      const limit = Math.min(keys.length, remaining);
      for (let i = limit - 1; i >= 0; i--) {
        const k = keys[i]!;
        const v = cur[k];
        if (v !== undefined) stack.push({ val: v, depth: frame.depth + 1 });
      }
    }
  }
  return cutUtf8(lines.join("\n"), TEXT_LIMIT);
}

/**
 * SR4, FL9: extracts an atom's searchable text from `doc` along `paths` in order. A `string` field
 * contributes itself; a `list` field contributes each string element on a line of its own; a
 * `fields` path contributes a bounded deterministic plain-text projection of `doc.fields`;
 * non-empty fields are joined with a blank line between; capped at 64 KiB of UTF-8.
 */
export function extractText(doc: JsonObject, paths: readonly SearchPath[]): string {
  return extractTextWithMarkdown(doc, paths, false).raw;
}

/**
 * SR4, SR16: extracts searchable text identically to `extractText`, and when `isMarkdown` is true
 * also records the bounded `[mdStart, mdEnd)` slice originating from `doc.text` so heading parsing
 * never inspects `doc.fields` or anything outside `SR4`'s 64 KiB text cap.
 */
export function extractTextWithMarkdown(
  doc: JsonObject,
  paths: readonly SearchPath[],
  isMarkdown: boolean,
): { raw: string; mdSlice: string; mdStart: number; mdEnd: number; mdTruncated: boolean } {
  if (paths.length === 0) return { raw: "", mdSlice: "", mdStart: -1, mdEnd: -1, mdTruncated: false };
  const blocks: string[] = [];
  let mdBlockIdx = -1;
  for (const path of paths) {
    const value = fieldAt(doc, path.parts);
    if (value === undefined) continue;
    if (path.kind === "string") {
      if (typeof value === "string" && value.length > 0) {
        if (isMarkdown && path.name === "text" && mdBlockIdx === -1) mdBlockIdx = blocks.length;
        blocks.push(value);
      }
    } else if (path.kind === "fields") {
      const projected = projectFieldsText(value);
      if (projected.length > 0) blocks.push(projected);
    } else if (Array.isArray(value)) {
      const lines: string[] = [];
      for (const item of value) {
        if (typeof item === "string" && item.length > 0) lines.push(item);
      }
      if (lines.length > 0) blocks.push(lines.join("\n"));
    }
  }
  if (blocks.length === 0) return { raw: "", mdSlice: "", mdStart: -1, mdEnd: -1, mdTruncated: false };
  let mdStartRaw = -1;
  let mdEndRaw = -1;
  if (mdBlockIdx !== -1) {
    let offset = 0;
    for (let i = 0; i < mdBlockIdx; i++) offset += blocks[i]!.length + 2;
    mdStartRaw = offset;
    mdEndRaw = offset + blocks[mdBlockIdx]!.length;
  }
  const joined = blocks.join("\n\n");
  const raw = cutUtf8(joined, TEXT_LIMIT);
  if (mdStartRaw === -1 || mdStartRaw >= raw.length) {
    return { raw, mdSlice: "", mdStart: -1, mdEnd: -1, mdTruncated: false };
  }
  const mdEnd = Math.min(mdEndRaw, raw.length);
  return { raw, mdSlice: raw.slice(mdStartRaw, mdEnd), mdStart: mdStartRaw, mdEnd, mdTruncated: mdEnd < mdEndRaw };
}

/** SR7: formats 1..8 accent-stripped words as an FTS5 MATCH expression (last word >= 3 chars as prefix). */
export function ftsQueryOfWords(words: readonly string[]): string {
  return words
    .map((word, index) => {
      const quoted = `"${word.replaceAll('"', '""')}"`;
      return index === words.length - 1 && [...word].length >= 3 ? `${quoted}*` : quoted;
    })
    .join(" ");
}

/** CL4: maximum UTF-8 bytes per lexeme passed to PostgreSQL `array_to_tsvector` (below PG's 2,046-byte limit). */
export const PG_LEXEME_MAX_BYTES = 2000;

/**
 * CL4: exact 3-codepoint sliding-window trigrams of a folded or stripped name, deduplicated.
 * Matches SQLite FTS5 `trigram` across spaces, punctuation, emoji, CJK, and every Unicode script.
 */
export function trigramsOf(text: string): string[] {
  const cps = [...text];
  if (cps.length < 3) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i <= cps.length - 3; i++) {
    const tri = cps[i]! + cps[i + 1]! + cps[i + 2]!;
    if (!seen.has(tri)) {
      seen.add(tri);
      out.push(tri);
    }
  }
  return out;
}

/**
 * CL4: extracts deduplicated, code-point-bounded (<= 2,000 UTF-8 bytes) SR5 word tokens from
 * already-`strip()`ped body text for PostgreSQL `array_to_tsvector(tx.array(tokens, "TEXT"))`.
 */
export function pgTokensOf(strippedBody: string): string[] {
  if (strippedBody.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of strippedBody.matchAll(WORD_RE)) {
    const tok = cutUtf8(m[0], PG_LEXEME_MAX_BYTES);
    if (tok.length > 0 && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

/**
 * CL4: formats 1..8 accent-stripped words as a raw PostgreSQL `tsquery` literal (`'w1' & 'w2':*`),
 * escaping `\` and `'` and appending `:*` only to the last token of length >= 3 code points.
 */
export function pgTsQueryOf(words: readonly string[]): string {
  return words
    .map((word, index) => {
      const bounded = cutUtf8(word, PG_LEXEME_MAX_BYTES);
      const escaped = bounded.replaceAll("\\", "\\\\").replaceAll("'", "''");
      const suffix = index === words.length - 1 && [...bounded].length >= 3 ? ":*" : "";
      return `'${escaped}'${suffix}`;
    })
    .join(" & ");
}

/** Code-point UTF-16 start offsets of `text`, plus `text.length` as the final sentinel. */
function cpOffsetsOf(text: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < text.length; ) {
    offsets.push(i);
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
  }
  offsets.push(text.length);
  return offsets;
}

/** Converts a UTF-16 offset to its code-point index via binary search on `offsets`. */
function cpIndexAt(offsets: readonly number[], utf16: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid]! < utf16) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Character at code-point index `cp` in `text`. */
function cpChar(text: string, offsets: readonly number[], cp: number): string {
  return text.slice(offsets[cp]!, offsets[cp + 1]!);
}

/** Cuts `clean` from code-point 0 to at most `maxCodePoints` code points at a word boundary, with `…` counted. */
function cutLeading(clean: string, offsets: readonly number[], maxCodePoints = PASSAGE_LIMIT): string {
  const total = offsets.length - 1;
  if (total <= maxCodePoints) return clean;
  let end = maxCodePoints - 1; // reserve 1 code point for trailing `…`
  // Back off from any trailing combining mark so we never split a base from its marks.
  while (end > 0 && IS_MARK.test(cpChar(clean, offsets, end))) end--;
  // Prefer snapping backward to a word boundary (non-word character) if one lies in the second half.
  let snapped = end;
  while (snapped > 0 && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped)) && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped - 1))) {
    snapped--;
  }
  if (snapped > 0 && snapped >= Math.floor(maxCodePoints / 3)) end = snapped;
  while (end > 0 && clean[offsets[end - 1]!] === " ") end--;
  if (end === 0) {
    end = maxCodePoints - 1;
    while (end > 1 && IS_MARK.test(cpChar(clean, offsets, end))) end--;
  }
  return `${clean.slice(0, offsets[end]!)}…`;
}

/** Matches a normalized token against query word `k` (uses `formPlan` slot when supplied, else exact / last-word prefix). */
function wordMatchesQuery(
  word: string,
  qWords: readonly string[],
  k: number,
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): boolean {
  if (formSlots) {
    const slot = formSlots[k]!;
    if (slot.formsSet !== null) return slot.formsSet.has(word) || (slot.isPrefix && word.startsWith(slot.exact));
    return slot.isPrefix ? word.startsWith(slot.exact) : word === slot.exact;
  }
  const target = qWords[k]!;
  return k === qWords.length - 1 && lastIsPrefix ? word.startsWith(target) : word === target;
}

/** Returns the starting index of the first consecutive phrase match of `qWords` in `words`, or `-1`. */
function findPhraseStart(
  words: readonly string[],
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): number {
  const qLen = qWords.length;
  if (qLen === 0 || words.length < qLen) return -1;
  const last = words.length - qLen;
  for (let i = 0; i <= last; i++) {
    let ok = true;
    for (let k = 0; k < qLen; k++) {
      if (!wordMatchesQuery(words[i + k]!, qWords, k, lastIsPrefix, formSlots)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/** Finds whether `words` contains every query word (order-independent), plus the shortest window. */
function findAllWordsSpan(
  words: readonly string[],
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): { firstStart: number; firstEnd: number; bestStart: number; bestEnd: number; bestLen: number } | null {
  const qLen = qWords.length;
  if (qLen === 0 || words.length === 0) return null;
  const lastSeen = new Array<number>(qLen).fill(-1);
  let seenCount = 0;
  let firstStart = -1;
  let firstEnd = -1;
  let bestStart = -1;
  let bestEnd = -1;
  let bestLen = Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    let updated = false;
    for (let k = 0; k < qLen; k++) {
      if (wordMatchesQuery(w, qWords, k, lastIsPrefix, formSlots)) {
        if (lastSeen[k] === -1) seenCount++;
        lastSeen[k] = i;
        updated = true;
      }
    }
    if (updated && seenCount === qLen) {
      let lo = i;
      for (let k = 0; k < qLen; k++) {
        if (lastSeen[k]! < lo) lo = lastSeen[k]!;
      }
      if (firstStart === -1) {
        firstStart = lo;
        firstEnd = i;
      }
      const winLen = i - lo + 1;
      if (winLen < bestLen) {
        bestLen = winLen;
        bestStart = lo;
        bestEnd = i;
      }
    }
  }
  return firstStart === -1 ? null : { firstStart, firstEnd, bestStart, bestEnd, bestLen };
}

/**
 * SR16, SR17: fast caller-safe local scorer returning the 5-band tier (plus stale band 5),
 * distinct query words matched in the atom's own `name`, and doc-local length-normalised term
 * frequency (`TF_K1 = 1.2`, `TF_B = 0.75`, `TF_AVG_WORDS = 500`, zero cross-atom counts).
 */
export function scoreTextMatch(
  doc: JsonObject,
  name: string,
  paths: readonly SearchPath[],
  qWords: readonly string[],
  isMarkdown: boolean,
  formPlan?: EnglishFormPlan | null,
  rawQWords?: readonly string[],
): TextMatchScore {
  if (qWords.length === 0) return { band: 4, nameHits: 0, tfScore: 0 };
  const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
  const checkRaw = rawQWords !== undefined && rawQWords.length > qWords.length && rawQWords.length <= 16;
  const rawLastIsPrefix = checkRaw ? [...rawQWords[rawQWords.length - 1]!].length >= 3 : false;
  const formSlots = formPlan?.slots ?? null;

  // Deduplicate query words from the end so the last word's prefix/form slot wins if repeated.
  const seenWords = new Set<string>();
  const uniqueSlots: number[] = [];
  for (let k = qWords.length - 1; k >= 0; k--) {
    const w = qWords[k]!;
    if (seenWords.has(w)) continue;
    seenWords.add(w);
    uniqueSlots.push(k);
  }

  let nameHits = 0;
  if (name.length > 0) {
    const nameWords = IS_ASCII.test(name) ? (name.toLowerCase().match(ASCII_WORD_RE) ?? []) : wordsOf(strip(name));
    if (nameWords.length > 0) {
      for (const k of uniqueSlots) {
        if (nameWords.some(nw => wordMatchesQuery(nw, qWords, k, lastIsPrefix, formSlots))) {
          nameHits++;
        }
      }
    }
  }

  const { raw, mdSlice, mdTruncated } = extractTextWithMarkdown(doc, paths, isMarkdown);
  if (raw.length === 0) return { band: 5, nameHits, tfScore: 0 };

  let headingBand: 0 | 1 | null = null;
  if (isMarkdown && mdSlice.length > 0) {
    const headings = parseMarkdownHeadings(mdSlice, { truncated: mdTruncated });
    let anyAllInHeading = false;
    for (const h of headings) {
      const hWords = IS_ASCII.test(h.text) ? (h.text.toLowerCase().match(ASCII_WORD_RE) ?? []) : wordsOf(strip(h.text));
      if (findPhraseStart(hWords, qWords, lastIsPrefix, formSlots) !== -1) {
        headingBand = 0;
        break;
      }
      if (checkRaw && findPhraseStart(hWords, rawQWords, rawLastIsPrefix, null) !== -1) {
        headingBand = 0;
        break;
      }
      if (!anyAllInHeading && qWords.length >= 2 && findAllWordsSpan(hWords, qWords, lastIsPrefix, formSlots) !== null) {
        anyAllInHeading = true;
      }
    }
    if (headingBand === null && anyAllInHeading) headingBand = 1;
  }

  const bodyWords = IS_ASCII.test(raw) ? (raw.toLowerCase().match(ASCII_WORD_RE) ?? []) : wordsOf(strip(raw));
  let band: TextBand;
  if (headingBand !== null) {
    band = headingBand;
  } else if (findPhraseStart(bodyWords, qWords, lastIsPrefix, formSlots) !== -1) {
    band = 2;
  } else if (checkRaw && findPhraseStart(bodyWords, rawQWords, rawLastIsPrefix, null) !== -1) {
    band = 2;
  } else {
    const span = findAllWordsSpan(bodyWords, qWords, lastIsPrefix, formSlots);
    band = span === null ? 5 : span.bestLen <= PROXIMITY_WINDOW_WORDS ? 3 : 4;
  }

  let tfScore = 0;
  if (bodyWords.length > 0) {
    const counts = new Float64Array(uniqueSlots.length);
    for (let i = 0; i < bodyWords.length; i++) {
      const w = bodyWords[i]!;
      for (let s = 0; s < uniqueSlots.length; s++) {
        if (wordMatchesQuery(w, qWords, uniqueSlots[s]!, lastIsPrefix, formSlots)) {
          counts[s]! += 1;
        }
      }
    }
    const denomBase = TF_K1 * (1 - TF_B + TF_B * (bodyWords.length / TF_AVG_WORDS));
    const numMult = TF_K1 + 1;
    for (let s = 0; s < uniqueSlots.length; s++) {
      const tf = counts[s]!;
      if (tf > 0) tfScore += (tf * numMult) / (tf + denomBase);
    }
  }

  return { band, nameHits, tfScore };
}

/**
 * SR6, SR16, SR17: scores one visible atom for the zero-hit partial fallback, unioning distinct
 * matched query words across the atom's own `name` (unless `in === "text"`) and body text (unless
 * `in === "names"`). Uses `formPlan` slots when supplied (`in !== "names"`) and keeps `SR7`'s
 * last-word prefix semantics for words of 3+ code points.
 */
export function scorePartialMatch(
  doc: JsonObject | null,
  name: string,
  paths: readonly SearchPath[],
  qWords: readonly string[],
  isMarkdown: boolean,
  options: { includeName: boolean; includeText: boolean; formPlan?: EnglishFormPlan | null },
): PartialMatchScore {
  if (qWords.length === 0) {
    return { band: 5, nameHits: 0, tfScore: 0, matchedWords: 0, bodyMatchedWords: 0, nameMatchedWords: 0, isForm: false };
  }
  const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
  const formSlots = options.includeText ? (options.formPlan?.slots ?? null) : null;

  // Deduplicate query words from the end so the last word's prefix/form slot wins if repeated.
  const seenWords = new Set<string>();
  const uniqueSlots: number[] = [];
  for (let k = qWords.length - 1; k >= 0; k--) {
    const w = qWords[k]!;
    if (seenWords.has(w)) continue;
    seenWords.add(w);
    uniqueSlots.push(k);
  }
  uniqueSlots.reverse();

  const nameMatched = new Uint8Array(uniqueSlots.length);
  const bodyMatched = new Uint8Array(uniqueSlots.length);
  const bodyExactMatched = new Uint8Array(uniqueSlots.length);
  let nameMatchedWords = 0;
  let bodyMatchedWords = 0;

  if (options.includeName && name.length > 0) {
    const nameWords = nameWordsOf(name);
    for (let s = 0; s < uniqueSlots.length; s++) {
      const k = uniqueSlots[s]!;
      // Exact query words (with SR7 last-word prefix) for name matching.
      if (nameWords.some(nw => wordMatchesQuery(nw, qWords, k, lastIsPrefix, null))) {
        nameMatched[s] = 1;
        nameMatchedWords++;
      }
    }
  }

  let band: TextBand = 5;
  let tfScore = 0;
  let usedFormOnly = false;

  if (options.includeText && doc !== null) {
    const { raw, mdSlice, mdTruncated } = extractTextWithMarkdown(doc, paths, isMarkdown);
    if (raw.length > 0) {
      const bodyWords = IS_ASCII.test(raw) ? (raw.toLowerCase().match(ASCII_WORD_RE) ?? []) : wordsOf(strip(raw));
      if (bodyWords.length > 0) {
        const counts = new Float64Array(uniqueSlots.length);
        for (let i = 0; i < bodyWords.length; i++) {
          const w = bodyWords[i]!;
          for (let s = 0; s < uniqueSlots.length; s++) {
            const k = uniqueSlots[s]!;
            if (wordMatchesQuery(w, qWords, k, lastIsPrefix, formSlots)) {
              counts[s]! += 1;
              if (bodyMatched[s] === 0) {
                bodyMatched[s] = 1;
                bodyMatchedWords++;
              }
              if (bodyExactMatched[s] === 0 && wordMatchesQuery(w, qWords, k, lastIsPrefix, null)) {
                bodyExactMatched[s] = 1;
              }
            }
          }
        }
        const denomBase = TF_K1 * (1 - TF_B + TF_B * (bodyWords.length / TF_AVG_WORDS));
        const numMult = TF_K1 + 1;
        for (let s = 0; s < uniqueSlots.length; s++) {
          const tf = counts[s]!;
          if (tf > 0) {
            tfScore += (tf * numMult) / (tf + denomBase);
            if (bodyExactMatched[s] === 0) usedFormOnly = true;
          }
        }

        if (bodyMatchedWords > 0) {
          const matchedIndices: number[] = [];
          for (let s = 0; s < uniqueSlots.length; s++) {
            if (bodyMatched[s] === 1) matchedIndices.push(uniqueSlots[s]!);
          }
          let headingBand: 0 | 1 | null = null;
          if (isMarkdown && mdSlice.length > 0) {
            const headings = parseMarkdownHeadings(mdSlice, { truncated: mdTruncated });
            let anyAllInHeading = false;
            for (const h of headings) {
              const hWords = IS_ASCII.test(h.text) ? (h.text.toLowerCase().match(ASCII_WORD_RE) ?? []) : wordsOf(strip(h.text));
              if (matchedIndices.length >= 2 && findPhraseIndices(hWords, matchedIndices, qWords, lastIsPrefix, formSlots) !== -1) {
                headingBand = 0;
                break;
              }
              if (matchedIndices.length === 1 && findFirstMatchingIndex(hWords, matchedIndices, qWords, lastIsPrefix, formSlots) !== -1) {
                headingBand = 0;
                break;
              }
              if (!anyAllInHeading && matchedIndices.length >= 2 && findAllIndicesSpan(hWords, matchedIndices, qWords, lastIsPrefix, formSlots) !== null) {
                anyAllInHeading = true;
              }
            }
            if (headingBand === null && anyAllInHeading) headingBand = 1;
          }
          if (headingBand !== null) {
            band = headingBand;
          } else if (
            matchedIndices.length >= 2
              ? findPhraseIndices(bodyWords, matchedIndices, qWords, lastIsPrefix, formSlots) !== -1
              : findFirstMatchingIndex(bodyWords, matchedIndices, qWords, lastIsPrefix, formSlots) !== -1
          ) {
            band = 2;
          } else {
            const span = findAllIndicesSpan(bodyWords, matchedIndices, qWords, lastIsPrefix, formSlots);
            band = span === null ? 5 : span.bestLen <= PROXIMITY_WINDOW_WORDS ? 3 : 4;
          }
        }
      }
    }
  }

  let matchedWords = 0;
  for (let s = 0; s < uniqueSlots.length; s++) {
    if (nameMatched[s] === 1 || bodyMatched[s] === 1) matchedWords++;
  }

  return {
    band,
    nameHits: nameMatchedWords,
    tfScore,
    matchedWords,
    bodyMatchedWords,
    nameMatchedWords,
    isForm: usedFormOnly,
  };
}

/** SR6, SR7: splits a stripped atom name at `WORD_BREAKS` to match `name_key` tokenization exactly. */
function nameWordsOf(name: string): string[] {
  return nameWordSpans(strip(name)).map(s => s.word);
}

/** SR6: number of set bits in an 8-bit query-word match mask (`SEARCH_WORDS_MAX = 8`). */
export function popcount8(mask: number): number {
  let m = mask & 0xff;
  let c = 0;
  while (m !== 0) {
    m &= m - 1;
    c++;
  }
  return c;
}

export interface PartialNameMatcher {
  readonly uniqueSlots: readonly number[];
  readonly uniqueWords: readonly string[];
  readonly nameMaskOf: (name: string) => number;
}

/**
 * SR6, SR7: compiles a single-pass name-word matcher for up to 8 deduplicated query words
 * (deduplicated from the end so the last word's prefix rule wins). ASCII names are scanned
 * directly without regex or array allocations; non-ASCII names use `nameWordSpans(strip(name))`.
 */
export function compilePartialNameMatcher(qWords: readonly string[]): PartialNameMatcher {
  const lastIsPrefix = qWords.length > 0 && [...qWords[qWords.length - 1]!].length >= 3;
  const seen = new Set<string>();
  const uniqueSlots: number[] = [];
  for (let k = qWords.length - 1; k >= 0; k--) {
    const w = qWords[k]!;
    if (seen.has(w)) continue;
    seen.add(w);
    uniqueSlots.push(k);
  }
  uniqueSlots.reverse();

  const uniqueWords = uniqueSlots.map(k => qWords[k]!);
  const exactMaskByWord = new Map<string, number>();
  let prefixWord: string | null = null;
  let prefixBit = 0;
  let allMask = 0;
  for (let s = 0; s < uniqueSlots.length; s++) {
    const k = uniqueSlots[s]!;
    const w = qWords[k]!;
    const bit = 1 << s;
    allMask |= bit;
    if (k === qWords.length - 1 && lastIsPrefix) {
      prefixWord = w;
      prefixBit = bit;
    } else {
      exactMaskByWord.set(w, (exactMaskByWord.get(w) ?? 0) | bit);
    }
  }

  const nameMaskOf = (name: string): number => {
    const len = name.length;
    if (len === 0 || allMask === 0) return 0;
    let isAscii = true;
    for (let i = 0; i < len; i++) {
      if (name.charCodeAt(i) > 0x7f) {
        isAscii = false;
        break;
      }
    }
    let mask = 0;
    if (!isAscii) {
      for (const span of nameWordSpans(strip(name))) {
        const hit = exactMaskByWord.get(span.word);
        if (hit !== undefined) mask |= hit;
        if (prefixWord !== null && (mask & prefixBit) === 0 && span.word.startsWith(prefixWord)) {
          mask |= prefixBit;
        }
        if (mask === allMask) break;
      }
      return mask;
    }
    let start = -1;
    let hasUpper = false;
    for (let i = 0; i <= len; i++) {
      const c = i < len ? name.charCodeAt(i) : 32;
      if (c === 32 || c === 46 || c === 95 || c === 45) {
        if (start !== -1) {
          const raw = name.slice(start, i);
          const word = hasUpper ? raw.toLowerCase() : raw;
          const hit = exactMaskByWord.get(word);
          if (hit !== undefined) mask |= hit;
          if (prefixWord !== null && (mask & prefixBit) === 0 && word.startsWith(prefixWord)) {
            mask |= prefixBit;
          }
          if (mask === allMask) return mask;
          start = -1;
          hasUpper = false;
        }
      } else {
        if (start === -1) start = i;
        if (c >= 65 && c <= 90) hasUpper = true;
      }
    }
    return mask;
  };

  return { uniqueSlots, uniqueWords, nameMaskOf };
}

/** SR6, SR7: maps every matched query word against `nameWordSpans` of `name` to merged UTF-16 ranges. */
export function matchPartialNameIn(name: string, qWords: readonly string[]): MatchRange[] {
  if (name.length === 0 || qWords.length === 0) return [];
  const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
  const seen = new Set<string>();
  const uniqueSlots: number[] = [];
  for (let k = qWords.length - 1; k >= 0; k--) {
    const w = qWords[k]!;
    if (seen.has(w)) continue;
    seen.add(w);
    uniqueSlots.push(k);
  }
  const mapped = mapText(name, true);
  const ranges: MatchRange[] = [];
  for (const span of nameWordSpans(mapped.text)) {
    let bestLen = 0;
    for (const k of uniqueSlots) {
      const target = qWords[k]!;
      const isPrefix = k === qWords.length - 1 && lastIsPrefix;
      if (isPrefix && span.word.startsWith(target)) {
        if (target.length > bestLen) bestLen = target.length;
      } else if (!isPrefix && span.word === target) {
        if (span.word.length > bestLen) bestLen = span.word.length;
      }
    }
    if (bestLen > 0) {
      const r = mapRange(mapped, span.start, span.start + bestLen);
      if (r !== null) ranges.push(r);
    }
  }
  return mergeRanges(ranges);
}

/**
 * SR16, SR17: fast caller-safe local 5-band scorer (zero `mapText` allocations):
 * - `0`: all query words as a consecutive phrase in one Markdown heading
 * - `1`: all query words in one Markdown heading
 * - `2`: all query words as a consecutive phrase in text
 * - `3`: all query words within a `PROXIMITY_WINDOW_WORDS` (10) word window
 * - `4`: all query words somewhere in text
 * - `5`: stale/unswept (missing at least one query word in today's text)
 */
export function scoreTextDoc(
  doc: JsonObject,
  paths: readonly SearchPath[],
  qWords: readonly string[],
  isMarkdown: boolean,
  formPlan?: EnglishFormPlan | null,
  rawQWords?: readonly string[],
): TextBand {
  return scoreTextMatch(doc, "", paths, qWords, isMarkdown, formPlan, rawQWords).band;
}

/**
 * SR8, SR16: builds a monotonically advancing `raw -> clean` offset mapper for
 * `raw.replace(/[\r\n\t]+/g, " ")` so mapping all Markdown headings in `buildPassage`
 * runs in a single O(N) linear pass (never rescanning from offset 0 per heading).
 */
function makeRawToCleanMapper(raw: string): (rawOffset: number) => number {
  let rawCursor = 0;
  let cleanCursor = 0;
  const limitAll = raw.length;
  return (rawOffset: number): number => {
    const limit = Math.min(rawOffset, limitAll);
    while (rawCursor < limit) {
      const code = raw.charCodeAt(rawCursor);
      if (code === 13 || code === 10 || code === 9) {
        while (rawCursor < limitAll) {
          const c = raw.charCodeAt(rawCursor);
          if (c !== 13 && c !== 10 && c !== 9) break;
          rawCursor++;
        }
        cleanCursor += 1;
      } else {
        cleanCursor += 1;
        rawCursor += 1;
      }
    }
    return cleanCursor;
  };
}

/**
 * SR8, SR16: tokenizes already-collapsed single-line text (fast ASCII path when pure ASCII;
 * full `mapText` Unicode folding otherwise) into word strings and UTF-16 spans.
 */
interface CleanToken {
  word: string;
  uStart: number;
  uEnd: number;
}

function tokenizeClean(clean: string): { tokens: CleanToken[]; words: string[] } {
  const tokens: CleanToken[] = [];
  const words: string[] = [];
  if (IS_ASCII.test(clean)) {
    const lower = clean.toLowerCase();
    for (const m of lower.matchAll(ASCII_WORD_RE)) {
      tokens.push({ word: m[0], uStart: m.index!, uEnd: m.index! + m[0].length });
      words.push(m[0]);
    }
  } else {
    const mapped = mapText(clean, true);
    for (const m of mapped.text.matchAll(WORD_RE)) {
      const fStart = m.index!;
      const fEnd = fStart + m[0].length;
      const range = mapRange(mapped, fStart, fEnd);
      if (range !== null) {
        tokens.push({ word: m[0], uStart: range[0], uEnd: range[1] });
        words.push(m[0]);
      }
    }
  }
  return { tokens, words };
}

/**
 * SR6, SR8, SR16, SR17: computes merged UTF-16 `[start, end)` matched ranges directly inside `text`
 * (using `formSlots` whole-word sets when present, else prefix matching only for the original last
 * query word when >= 3 code points).
 */
function matchRangesIn(
  text: string,
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): MatchRange[] {
  if (text.length === 0 || qWords.length === 0) return [];
  const pMapped = mapText(text, true);
  const ranges: MatchRange[] = [];
  for (const m of pMapped.text.matchAll(WORD_RE)) {
    const word = m[0];
    const fStart = m.index!;
    let bestLen = 0;
    for (let k = 0; k < qWords.length; k++) {
      if (formSlots) {
        const slot = formSlots[k]!;
        if (slot.formsSet !== null) {
          if (slot.formsSet.has(word)) {
            if (word.length > bestLen) bestLen = word.length;
          } else if (slot.isPrefix && word.startsWith(slot.exact) && slot.exact.length > bestLen) {
            bestLen = slot.exact.length;
          }
          continue;
        }
        if (slot.isPrefix && word.startsWith(slot.exact)) {
          if (slot.exact.length > bestLen) bestLen = slot.exact.length;
        } else if (!slot.isPrefix && word === slot.exact) {
          if (word.length > bestLen) bestLen = word.length;
        }
        continue;
      }
      const target = qWords[k]!;
      const isPrefix = k === qWords.length - 1 && lastIsPrefix;
      if (isPrefix && word.startsWith(target)) {
        if (target.length > bestLen) bestLen = target.length;
      } else if (!isPrefix && word === target) {
        if (word.length > bestLen) bestLen = word.length;
      }
    }
    if (bestLen > 0) {
      const range = mapRange(pMapped, fStart, fStart + bestLen);
      if (range !== null) ranges.push(range);
    }
  }
  return mergeRanges(ranges);
}

/** Finds a consecutive phrase match for `targetIndices` in `words`, preserving original `lastIsPrefix`. */
function findPhraseIndices(
  words: readonly string[],
  targetIndices: readonly number[],
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): number {
  const tLen = targetIndices.length;
  if (tLen === 0 || words.length < tLen) return -1;
  const last = words.length - tLen;
  for (let i = 0; i <= last; i++) {
    let ok = true;
    for (let k = 0; k < tLen; k++) {
      if (!wordMatchesQuery(words[i + k]!, qWords, targetIndices[k]!, lastIsPrefix, formSlots)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/** Finds the first and shortest window covering every query index in `targetIndices` (preserving `lastIsPrefix`). */
function findAllIndicesSpan(
  words: readonly string[],
  targetIndices: readonly number[],
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): { firstStart: number; firstEnd: number; bestStart: number; bestEnd: number; bestLen: number } | null {
  const tLen = targetIndices.length;
  if (tLen === 0 || words.length === 0) return null;
  const lastSeen = new Array<number>(tLen).fill(-1);
  let seenCount = 0;
  let firstStart = -1;
  let firstEnd = -1;
  let bestStart = -1;
  let bestEnd = -1;
  let bestLen = Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    let updated = false;
    for (let k = 0; k < tLen; k++) {
      if (wordMatchesQuery(w, qWords, targetIndices[k]!, lastIsPrefix, formSlots)) {
        if (lastSeen[k] === -1) seenCount++;
        lastSeen[k] = i;
        updated = true;
      }
    }
    if (updated && seenCount === tLen) {
      let lo = i;
      for (let k = 0; k < tLen; k++) {
        if (lastSeen[k]! < lo) lo = lastSeen[k]!;
      }
      if (firstStart === -1) {
        firstStart = lo;
        firstEnd = i;
      }
      const winLen = i - lo + 1;
      if (winLen < bestLen) {
        bestLen = winLen;
        bestStart = lo;
        bestEnd = i;
      }
    }
  }
  return firstStart === -1 ? null : { firstStart, firstEnd, bestStart, bestEnd, bestLen };
}

/** Finds the first token index matching any query index in `targetIndices`. */
function findFirstMatchingIndex(
  words: readonly string[],
  targetIndices: readonly number[],
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): number {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    for (let k = 0; k < targetIndices.length; k++) {
      if (wordMatchesQuery(w, qWords, targetIndices[k]!, lastIsPrefix, formSlots)) return i;
    }
  }
  return -1;
}

/**
 * SR8, SR16: frames `clean` around code-point span `[tStartCp, tEndCp]` within `maxCodePoints`
 * (`…` counted), snapping cleanly at word boundaries and never splitting combining marks.
 */
function frameWindow(
  clean: string,
  offsets: readonly number[],
  tStartCp: number,
  tEndCp: number,
  maxCodePoints: number,
): string {
  const total = offsets.length - 1;
  if (total <= maxCodePoints) return clean;
  const span = tEndCp - tStartCp;

  let startCp: number;
  if (tStartCp <= 40 && tEndCp <= maxCodePoints - 1) {
    startCp = 0;
  } else if (span <= maxCodePoints - 2) {
    const lead = Math.min(35, Math.floor((maxCodePoints - 2 - span) / 2));
    startCp = Math.max(0, tStartCp - lead);
  } else {
    startCp = Math.max(0, tStartCp - 20);
  }

  if (startCp > 0) {
    let s = startCp;
    if (IS_WORD_CHAR.test(cpChar(clean, offsets, s)) && IS_WORD_CHAR.test(cpChar(clean, offsets, s - 1))) {
      while (s < tStartCp && IS_WORD_CHAR.test(cpChar(clean, offsets, s))) s++;
    }
    while (s < tStartCp && clean[offsets[s]!] === " ") s++;
    while (s < tStartCp && IS_MARK.test(cpChar(clean, offsets, s))) s++;
    startCp = s;
  }

  const prefixEllipsis = startCp > 0;
  const roomAfterPrefix = maxCodePoints - (prefixEllipsis ? 1 : 0);
  let endCp: number;
  let suffixEllipsis: boolean;
  if (total - startCp <= roomAfterPrefix) {
    endCp = total;
    suffixEllipsis = false;
  } else {
    suffixEllipsis = true;
    endCp = startCp + roomAfterPrefix - 1;
    while (endCp > startCp && IS_MARK.test(cpChar(clean, offsets, endCp))) endCp--;
    const keepPast = Math.min(endCp, Math.max(tStartCp + 1, Math.min(tEndCp, endCp)));
    let snapped = endCp;
    while (
      snapped > startCp &&
      IS_WORD_CHAR.test(cpChar(clean, offsets, snapped)) &&
      IS_WORD_CHAR.test(cpChar(clean, offsets, snapped - 1))
    ) {
      snapped--;
    }
    if (snapped > startCp && snapped >= Math.min(keepPast, startCp + Math.floor(roomAfterPrefix / 2))) {
      endCp = snapped;
    }
    while (endCp > startCp && clean[offsets[endCp - 1]!] === " ") endCp--;
    if (endCp <= startCp) {
      endCp = startCp + roomAfterPrefix - 1;
      while (endCp > startCp + 1 && IS_MARK.test(cpChar(clean, offsets, endCp))) endCp--;
    }
  }

  return `${prefixEllipsis ? "…" : ""}${clean.slice(offsets[startCp]!, offsets[endCp]!)}${suffixEllipsis ? "…" : ""}`;
}

/**
 * SR8, SR16: caps a Markdown heading to `HEADING_LIMIT` code points (framing around late matched
 * words with `…` when it exceeds `HEADING_LIMIT`) and computes `heading_matched` UTF-16 ranges.
 */
function frameHeading(
  rawHeadingText: string,
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): { heading: string; heading_matched: MatchRange[] } {
  const clean = rawHeadingText.replace(/[\r\n\t]+/g, " ").trim();
  const offsets = cpOffsetsOf(clean);
  const total = offsets.length - 1;
  let heading: string;
  if (total <= HEADING_LIMIT) {
    heading = clean;
  } else {
    const { tokens: hTokens, words: hWords } = tokenizeClean(clean);
    const allIndices = qWords.map((_, k) => k);
    let hStart = -1;
    let hEnd = -1;
    const phrase = findPhraseIndices(hWords, allIndices, qWords, lastIsPrefix, formSlots);
    if (phrase !== -1) {
      hStart = phrase;
      hEnd = phrase + allIndices.length - 1;
    } else {
      const allSpan = findAllIndicesSpan(hWords, allIndices, qWords, lastIsPrefix, formSlots);
      if (allSpan !== null) {
        hStart = allSpan.bestStart;
        hEnd = allSpan.bestEnd;
      } else {
        const first = findFirstMatchingIndex(hWords, allIndices, qWords, lastIsPrefix, formSlots);
        if (first !== -1) {
          hStart = first;
          hEnd = first;
        }
      }
    }
    if (hStart !== -1 && hEnd !== -1) {
      const tStartCp = cpIndexAt(offsets, hTokens[hStart]!.uStart);
      const tEndCp = cpIndexAt(offsets, hTokens[hEnd]!.uEnd);
      heading =
        tEndCp > HEADING_LIMIT - 1
          ? frameWindow(clean, offsets, tStartCp, tEndCp, HEADING_LIMIT)
          : cutLeading(clean, offsets, HEADING_LIMIT);
    } else {
      heading = cutLeading(clean, offsets, HEADING_LIMIT);
    }
  }
  return { heading, heading_matched: matchRangesIn(heading, qWords, lastIsPrefix, formSlots) };
}

/** Returns original query indices NOT matched by `headingText` (preserving exact `lastIsPrefix`). */
function unmatchedQueryIndices(
  headingText: string,
  qWords: readonly string[],
  lastIsPrefix: boolean,
  formSlots?: readonly EnglishFormSlot[] | null,
): number[] {
  const hWords = IS_ASCII.test(headingText)
    ? (headingText.toLowerCase().match(ASCII_WORD_RE) ?? [])
    : wordsOf(strip(headingText));
  const rest: number[] = [];
  for (let k = 0; k < qWords.length; k++) {
    let found = false;
    for (let i = 0; i < hWords.length; i++) {
      if (wordMatchesQuery(hWords[i]!, qWords, k, lastIsPrefix, formSlots)) {
        found = true;
        break;
      }
    }
    if (!found) rest.push(k);
  }
  return rest;
}

/**
 * SR8, SR16, SR17: builds a passage of at most 160 code points (`…` counted) from `doc`'s SR4 text
 * around the winning section or span (`SR16`), cut at words, with UTF-16 `matched` ranges in
 * the returned passage and optional `heading` + `heading_matched` (Markdown only, `heading`
 * capped at 160 code points, framed around late matches). Tries exact query words first; when
 * `options.formPlan` is supplied and today's text does not hold every exact word, retries with
 * English word forms (`SR17`) so `matched` and `heading_matched` highlight the real written words.
 */
export function buildPassage(
  doc: JsonObject,
  paths: readonly SearchPath[],
  qWords: readonly string[],
  options?: { isMarkdown?: boolean; formPlan?: EnglishFormPlan | null; partial?: boolean },
): { passage: string; matched: MatchRange[]; heading?: string; heading_matched?: MatchRange[] } {
  const isMarkdown = options?.isMarkdown === true;
  const extracted = extractTextWithMarkdown(doc, paths, isMarkdown);
  if (options?.partial === true && qWords.length > 0) {
    const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
    const baseSlots = options?.formPlan?.slots ?? null;
    const bodyWords = IS_ASCII.test(extracted.raw)
      ? (extracted.raw.toLowerCase().match(ASCII_WORD_RE) ?? [])
      : wordsOf(strip(extracted.raw));
    const subWords: string[] = [];
    const subSlots: EnglishFormSlot[] = [];
    const seen = new Set<string>();
    for (let k = qWords.length - 1; k >= 0; k--) {
      const w = qWords[k]!;
      if (seen.has(w)) continue;
      seen.add(w);
      if (bodyWords.some(bw => wordMatchesQuery(bw, qWords, k, lastIsPrefix, baseSlots))) {
        subWords.unshift(w);
        const origSlot = baseSlots?.[k];
        subSlots.unshift(
          origSlot ?? {
            exact: w,
            stem: null,
            isPrefix: k === qWords.length - 1 && lastIsPrefix,
            forms: [w],
            formsSet: null,
          },
        );
      }
    }
    if (subWords.length > 0) {
      return buildPassageFrom(extracted, subWords, isMarkdown, subSlots).result;
    }
    const clean = extracted.raw.replace(/[\r\n\t]+/g, " ");
    return { passage: cutLeading(clean, cpOffsetsOf(clean)), matched: [] };
  }
  const exact = buildPassageFrom(extracted, qWords, isMarkdown, null);
  if (exact.matchedAll || !options?.formPlan) return exact.result;
  return buildPassageFrom(extracted, qWords, isMarkdown, options.formPlan.slots).result;
}

function buildPassageFrom(
  extracted: ReturnType<typeof extractTextWithMarkdown>,
  qWords: readonly string[],
  isMarkdown: boolean,
  formSlots: readonly EnglishFormSlot[] | null,
): { matchedAll: boolean; result: { passage: string; matched: MatchRange[]; heading?: string; heading_matched?: MatchRange[] } } {
  const { raw, mdSlice, mdStart, mdEnd, mdTruncated } = extracted;
  // Collapse line breaks and tabs to single spaces so passages read cleanly without double spaces or MK13 newline glyphs.
  const clean = raw.replace(/[\r\n\t]+/g, " ");
  const offsets = cpOffsetsOf(clean);
  if (clean.length === 0 || qWords.length === 0) {
    return { matchedAll: true, result: { passage: cutLeading(clean, offsets), matched: [] } };
  }

  const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
  const allIndices = qWords.map((_, k) => k);
  const mdHeadings = isMarkdown && mdSlice.length > 0 ? parseMarkdownHeadings(mdSlice, { truncated: mdTruncated }) : [];

  // 1. Check Markdown headings first (bands 0 and 1): all query words in one heading.
  if (mdHeadings.length > 0) {
    let anchorHeading: MarkdownHeading | null = null;
    let bestAllHeading: MarkdownHeading | null = null;
    for (const h of mdHeadings) {
      const hWords = IS_ASCII.test(h.text)
        ? (h.text.toLowerCase().match(ASCII_WORD_RE) ?? [])
        : wordsOf(strip(h.text));
      if (findPhraseStart(hWords, qWords, lastIsPrefix, formSlots) !== -1) {
        anchorHeading = h;
        break;
      }
      if (bestAllHeading === null && qWords.length >= 2 && findAllWordsSpan(hWords, qWords, lastIsPrefix, formSlots) !== null) {
        bestAllHeading = h;
      }
    }
    if (anchorHeading === null) anchorHeading = bestAllHeading;
    if (anchorHeading !== null) {
      const { heading, heading_matched } = frameHeading(anchorHeading.text, qWords, lastIsPrefix, formSlots);
      const bodyClean = mdSlice.slice(anchorHeading.lineEnd, anchorHeading.sectionEnd).replace(/[\r\n\t]+/g, " ").trim();
      if (bodyClean.length === 0) {
        return { matchedAll: true, result: { passage: "", matched: [], heading, heading_matched } };
      }
      const passage = cutLeading(bodyClean, cpOffsetsOf(bodyClean), PASSAGE_LIMIT);
      return {
        matchedAll: true,
        result: {
          passage,
          matched: matchRangesIn(passage, qWords, lastIsPrefix, formSlots),
          heading,
          heading_matched,
        },
      };
    }
  }

  // 2. Otherwise select winning span in `clean` (bands 2, 3, 4).
  const { tokens, words } = tokenizeClean(clean);
  let winStart = -1;
  let winEnd = -1;
  const phraseIdx = findPhraseStart(words, qWords, lastIsPrefix, formSlots);
  if (phraseIdx !== -1) {
    winStart = phraseIdx;
    winEnd = phraseIdx + qWords.length - 1;
  } else {
    const span = findAllWordsSpan(words, qWords, lastIsPrefix, formSlots);
    if (span === null) {
      // Stale atom (SR8): today's text no longer holds every word of q.
      return { matchedAll: false, result: { passage: cutLeading(clean, offsets), matched: [] } };
    }
    if (span.bestLen <= PROXIMITY_WINDOW_WORDS) {
      winStart = span.bestStart;
      winEnd = span.bestEnd;
    } else {
      winStart = span.firstStart;
      winEnd = span.firstEnd;
    }
  }

  // Check whether winning span lies inside a Markdown heading section (single linear pass).
  let enclosing: MarkdownHeading | null = null;
  if (mdHeadings.length > 0 && winStart !== -1) {
    const toClean = makeRawToCleanMapper(raw);
    const mdCleanStart = toClean(mdStart);
    const tokCleanStart = tokens[winStart]!.uStart;
    if (tokCleanStart >= mdCleanStart) {
      for (const h of mdHeadings) {
        const hCleanStart = toClean(mdStart + h.lineStart);
        if (hCleanStart <= tokCleanStart) {
          enclosing = h;
        } else {
          break;
        }
      }
      const mdCleanEnd = toClean(mdEnd);
      if (tokCleanStart >= mdCleanEnd) enclosing = null;
    }
  }

  if (enclosing !== null) {
    const { heading, heading_matched } = frameHeading(enclosing.text, qWords, lastIsPrefix, formSlots);
    const bodyClean = mdSlice.slice(enclosing.lineEnd, enclosing.sectionEnd).replace(/[\r\n\t]+/g, " ").trim();
    if (bodyClean.length === 0) {
      return { matchedAll: true, result: { passage: "", matched: [], heading, heading_matched } };
    }
    const bodyOffsets = cpOffsetsOf(bodyClean);
    let passage: string;
    if (bodyOffsets.length - 1 <= PASSAGE_LIMIT) {
      passage = bodyClean;
    } else {
      const { tokens: bTokens, words: bWords } = tokenizeClean(bodyClean);
      let bStart = -1;
      let bEnd = -1;
      const bodyPhrase = findPhraseIndices(bWords, allIndices, qWords, lastIsPrefix, formSlots);
      if (bodyPhrase !== -1) {
        bStart = bodyPhrase;
        bEnd = bodyPhrase + allIndices.length - 1;
      } else {
        const bodyAll = findAllIndicesSpan(bWords, allIndices, qWords, lastIsPrefix, formSlots);
        if (bodyAll !== null) {
          if (bodyAll.bestLen <= PROXIMITY_WINDOW_WORDS) {
            bStart = bodyAll.bestStart;
            bEnd = bodyAll.bestEnd;
          } else {
            bStart = bodyAll.firstStart;
            bEnd = bodyAll.firstEnd;
          }
        } else {
          const restIndices = unmatchedQueryIndices(enclosing.text, qWords, lastIsPrefix, formSlots);
          const pickFrom = restIndices.length > 0 ? restIndices : allIndices;
          const restPhrase = findPhraseIndices(bWords, pickFrom, qWords, lastIsPrefix, formSlots);
          if (restPhrase !== -1) {
            bStart = restPhrase;
            bEnd = restPhrase + pickFrom.length - 1;
          } else {
            const restAll = findAllIndicesSpan(bWords, pickFrom, qWords, lastIsPrefix, formSlots);
            if (restAll !== null) {
              if (restAll.bestLen <= PROXIMITY_WINDOW_WORDS) {
                bStart = restAll.bestStart;
                bEnd = restAll.bestEnd;
              } else {
                bStart = restAll.firstStart;
                bEnd = restAll.firstEnd;
              }
            } else {
              const firstRest = findFirstMatchingIndex(bWords, pickFrom, qWords, lastIsPrefix, formSlots);
              if (firstRest !== -1) {
                bStart = firstRest;
                bEnd = firstRest;
              } else {
                const firstAny = findFirstMatchingIndex(bWords, allIndices, qWords, lastIsPrefix, formSlots);
                if (firstAny !== -1) {
                  bStart = firstAny;
                  bEnd = firstAny;
                }
              }
            }
          }
        }
      }
      if (bStart !== -1 && bEnd !== -1) {
        passage = frameWindow(
          bodyClean,
          bodyOffsets,
          cpIndexAt(bodyOffsets, bTokens[bStart]!.uStart),
          cpIndexAt(bodyOffsets, bTokens[bEnd]!.uEnd),
          PASSAGE_LIMIT,
        );
      } else {
        passage = cutLeading(bodyClean, bodyOffsets, PASSAGE_LIMIT);
      }
    }
    return {
      matchedAll: true,
      result: {
        passage,
        matched: matchRangesIn(passage, qWords, lastIsPrefix, formSlots),
        heading,
        heading_matched,
      },
    };
  }

  const passage = frameWindow(
    clean,
    offsets,
    cpIndexAt(offsets, tokens[winStart]!.uStart),
    cpIndexAt(offsets, tokens[winEnd]!.uEnd),
    PASSAGE_LIMIT,
  );
  return { matchedAll: true, result: { passage, matched: matchRangesIn(passage, qWords, lastIsPrefix, formSlots) } };
}

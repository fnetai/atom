// SR4, SR5, SR7, SR8: reading a type's searchable paths, extracting an atom's bounded UTF-8 text,
// fingerprinting a type's effective search paths for sweeps, and cutting a bounded passage with
// UTF-16 match ranges.

import type { Json, JsonObject, MatchRange } from "../../contract/model";
import { mapRange, mapText, mergeRanges } from "./fold";

/** SR4: maximum bytes of UTF-8 indexed as an atom's text. */
export const TEXT_LIMIT = 64 * 1024;

/** SR8: maximum code points in a returned passage, including any `…`. */
export const PASSAGE_LIMIT = 160;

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
const IS_WORD_CHAR = /[\p{L}\p{N}\p{Co}\p{M}]/u;
const IS_MARK = /\p{General_Category=M}/u;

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
  if (paths.length === 0) return "";
  const blocks: string[] = [];
  for (const path of paths) {
    const value = fieldAt(doc, path.parts);
    if (value === undefined) continue;
    if (path.kind === "string") {
      if (typeof value === "string" && value.length > 0) blocks.push(value);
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
  if (blocks.length === 0) return "";
  return cutUtf8(blocks.join("\n\n"), TEXT_LIMIT);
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

/** Cuts `clean` from code-point 0 to at most `PASSAGE_LIMIT` code points at a word boundary, with `…` counted. */
function cutLeading(clean: string, offsets: readonly number[]): string {
  const total = offsets.length - 1;
  if (total <= PASSAGE_LIMIT) return clean;
  let end = PASSAGE_LIMIT - 1; // reserve 1 code point for trailing `…`
  // Back off from any trailing combining mark so we never split a base from its marks.
  while (end > 0 && IS_MARK.test(cpChar(clean, offsets, end))) end--;
  // Prefer snapping backward to a word boundary (non-word character) if one lies in the second half.
  let snapped = end;
  while (snapped > 0 && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped)) && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped - 1))) {
    snapped--;
  }
  if (snapped > 0 && snapped >= Math.floor(PASSAGE_LIMIT / 3)) end = snapped;
  while (end > 0 && clean[offsets[end - 1]!] === " ") end--;
  if (end === 0) {
    end = PASSAGE_LIMIT - 1;
    while (end > 1 && IS_MARK.test(cpChar(clean, offsets, end))) end--;
  }
  return `${clean.slice(0, offsets[end]!)}…`;
}

/**
 * SR8: builds a passage of at most 160 code points (`…` counted) from `doc`'s SR4 text around
 * the first place holding every word of `qWords`, cut at words, with UTF-16 `matched` ranges in
 * the returned passage. When today's text no longer holds every word (stale, unswept atom),
 * returns its first 160 code points with `matched: []`.
 */
export function buildPassage(doc: JsonObject, paths: readonly SearchPath[], qWords: readonly string[]): { passage: string; matched: MatchRange[] } {
  const raw = extractText(doc, paths);
  // Collapse line breaks and tabs to single spaces so passages read cleanly without double spaces or MK13 newline glyphs.
  const clean = raw.replace(/[\r\n\t]+/g, " ");
  const offsets = cpOffsetsOf(clean);
  if (clean.length === 0 || qWords.length === 0) {
    return { passage: cutLeading(clean, offsets), matched: [] };
  }

  const lastIsPrefix = [...qWords[qWords.length - 1]!].length >= 3;
  const termMatches = (word: string, k: number): boolean => {
    const target = qWords[k]!;
    return k === qWords.length - 1 && lastIsPrefix ? word.startsWith(target) : word === target;
  };

  const mapped = mapText(clean, true);
  interface Tok {
    word: string;
    uStart: number;
    uEnd: number;
  }
  const tokens: Tok[] = [];
  for (const m of mapped.text.matchAll(WORD_RE)) {
    const fStart = m.index!;
    const fEnd = fStart + m[0].length;
    const range = mapRange(mapped, fStart, fEnd);
    if (range !== null) tokens.push({ word: m[0], uStart: range[0], uEnd: range[1] });
  }

  // Find the first place in the text where every query word has appeared.
  const lastSeen = new Array<number>(qWords.length).fill(-1);
  let seenCount = 0;
  let winStart = -1;
  let winEnd = -1;
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]!.word;
    for (let k = 0; k < qWords.length; k++) {
      if (termMatches(word, k)) {
        if (lastSeen[k] === -1) seenCount++;
        lastSeen[k] = i;
      }
    }
    if (seenCount === qWords.length) {
      winStart = Math.min(...lastSeen);
      winEnd = Math.max(...lastSeen);
      break;
    }
  }

  // Stale atom (SR8): today's text no longer holds every word of q.
  if (winStart === -1) {
    return { passage: cutLeading(clean, offsets), matched: [] };
  }

  const total = offsets.length - 1;
  let passage: string;
  if (total <= PASSAGE_LIMIT) {
    passage = clean;
  } else {
    const tStartCp = cpIndexAt(offsets, tokens[winStart]!.uStart);
    const tEndCp = cpIndexAt(offsets, tokens[winEnd]!.uEnd);
    const span = tEndCp - tStartCp;

    // Choose start code point with ~35 code points of leading context (or 0 if near the beginning).
    let startCp: number;
    if (tStartCp <= 40 && tEndCp <= PASSAGE_LIMIT - 1) {
      startCp = 0;
    } else if (span <= PASSAGE_LIMIT - 2) {
      const lead = Math.min(35, Math.floor((PASSAGE_LIMIT - 2 - span) / 2));
      startCp = Math.max(0, tStartCp - lead);
    } else {
      startCp = Math.max(0, tStartCp - 20);
    }

    if (startCp > 0) {
      // Snap forward past a partial word without crossing tStartCp.
      let s = startCp;
      if (IS_WORD_CHAR.test(cpChar(clean, offsets, s)) && IS_WORD_CHAR.test(cpChar(clean, offsets, s - 1))) {
        while (s < tStartCp && IS_WORD_CHAR.test(cpChar(clean, offsets, s))) s++;
      }
      while (s < tStartCp && clean[offsets[s]!] === " ") s++;
      // Never start on a combining mark.
      while (s < tStartCp && IS_MARK.test(cpChar(clean, offsets, s))) s++;
      startCp = s;
    }

    const prefixEllipsis = startCp > 0;
    const roomAfterPrefix = PASSAGE_LIMIT - (prefixEllipsis ? 1 : 0);
    let endCp: number;
    let suffixEllipsis: boolean;
    if (total - startCp <= roomAfterPrefix) {
      endCp = total;
      suffixEllipsis = false;
    } else {
      suffixEllipsis = true;
      endCp = startCp + roomAfterPrefix - 1;
      while (endCp > startCp && IS_MARK.test(cpChar(clean, offsets, endCp))) endCp--;
      // Snap backward to a word boundary while keeping at least the start of the matched token.
      const keepPast = Math.min(endCp, Math.max(tStartCp + 1, Math.min(tEndCp, endCp)));
      let snapped = endCp;
      while (snapped > startCp && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped)) && IS_WORD_CHAR.test(cpChar(clean, offsets, snapped - 1))) {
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

    passage = `${prefixEllipsis ? "…" : ""}${clean.slice(offsets[startCp]!, offsets[endCp]!)}${suffixEllipsis ? "…" : ""}`;
  }

  // Compute UTF-16 `matched` ranges directly within `passage` (SR6, SR8).
  const pMapped = mapText(passage, true);
  const ranges: MatchRange[] = [];
  for (const m of pMapped.text.matchAll(WORD_RE)) {
    const word = m[0];
    const fStart = m.index!;
    let bestLen = 0;
    for (let k = 0; k < qWords.length; k++) {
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

  return { passage, matched: mergeRanges(ranges) };
}

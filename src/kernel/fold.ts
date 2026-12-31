// SC9, SR1, SR2, SR6, SR7: folding of names and text, optional accent stripping for Latin, Greek
// and Cyrillic, UTF-16 source offset mapping for match ranges, deletion keys for 1-edit typo
// tolerance, and word splitting matching SQLite FTS5's `unicode61 categories 'L* N* Co M*'`.
//
// A text is first put in Unicode's composed form (NFC), so that a letter written in two ways is
// one; then each character is folded to one character, as SQLite's full-text index folds it
// (Unicode's simple case folding, as that index knows it), and Turkish's I, ı, İ and i are one
// letter, i, as a person who types either expects. `toLowerCase` of one character folds as SQLite
// does for all but the characters whose table now lives in `src/shared/fold.ts` (packed by hand as
// `SAME` and `MAP`). `bun src/kernel/fold-classes.ts` still prints the unpacked pairs from SQLite
// itself, and `fold.test.ts` holds this folding to SQLite's over the Basic Multilingual Plane. A
// change of this folding or of SR1's accent stripping changes `FOLDING` and rebuilds the name index
// and word table anew (SC12, SR10).

import { release } from "node:os";
import type { MatchRange } from "../../contract/model";
import { fold, foldChar, limitCombiningMarks, MAX_COMBINING_MARKS, strip, stripFolded } from "../shared/fold";
import { sortKey } from "../shared/sort-key";

export { fold, foldChar, limitCombiningMarks, MAX_COMBINING_MARKS, strip, stripFolded };

/** SR1: scripts whose accents (combining Mn marks) are stripped when accents are not typed (used by `mapText`). */
const STRIP_SCRIPT = /\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic}/u;
const IS_LETTER = /\p{General_Category=L}/u;
const IS_MN = /\p{General_Category=Mn}/u;
const ALL_MN = /\p{General_Category=Mn}/gu;
const IS_MARK = /\p{General_Category=M}/u;

/** SC9, SR2: characters that separate words in an atom's name. */
export const WORD_BREAKS = new Set([" ", ".", "_", "-"]);

const SEP_RUN = /[ ._-]+/g;
const SEP_TRIPLE = /[ ._-]{3,}/;

/** SC9, SR1: true when `s` is non-empty and consists solely of name word separators (` `, `.`, `_`, `-`). */
export function isSeparatorOnly(s: string): boolean {
  if (s.length === 0) return false;
  for (const ch of s) {
    if (!WORD_BREAKS.has(ch)) return false;
  }
  return true;
}

/** SC9, SR1: collapses runs of ` `, `.`, `_`, `-` into a single space while preserving a leading/trailing separator. */
export function normalizeNameSep(s: string): string {
  return s.replace(SEP_RUN, " ");
}

/**
 * SC9, SR1: string indexed into `name_text` (SQLite FTS5 trigram / PG `trgm`). Keeps the raw
 * key after `\u001f` only when it contains a 3+ separator run so separator-only `holds` queries
 * (such as `"---"` or `"..."`) stay exact without bloating normal names.
 */
export function nameIndexText(key: string): string {
  const norm = normalizeNameSep(key);
  return SEP_TRIPLE.test(key) ? `${norm}\u001f${key}` : norm;
}

/**
 * SR1, SR6: builds a folded or accent-stripped view of a name with runs of word separators (` `, `.`, `_`, `-`)
 * collapsed to a single space whose UTF-16 span covers the whole separator run in `src`.
 */
export function mapName(src: string, stripped: boolean): MappedText {
  const mapped = mapText(src, stripped);
  let out = "";
  const starts: number[] = [];
  const ends: number[] = [];
  const srcText = mapped.text;
  let i = 0;
  while (i < srcText.length) {
    const cp = srcText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = String.fromCodePoint(cp);
    if (WORD_BREAKS.has(ch)) {
      const runStart = mapped.starts[i]!;
      let runEnd = mapped.ends[i + step - 1]!;
      let j = i + step;
      while (j < srcText.length) {
        const ncp = srcText.codePointAt(j)!;
        const nstep = ncp > 0xffff ? 2 : 1;
        if (!WORD_BREAKS.has(String.fromCodePoint(ncp))) break;
        runEnd = mapped.ends[j + nstep - 1]!;
        j += nstep;
      }
      out += " ";
      starts.push(runStart);
      ends.push(runEnd);
      i = j;
    } else {
      out += srcText.slice(i, i + step);
      for (let k = i; k < i + step; k++) {
        starts.push(mapped.starts[k]!);
        ends.push(mapped.ends[k]!);
      }
      i += step;
    }
  }
  return { text: out, starts, ends };
}

/** SR7: word matcher aligned with SQLite FTS5 `unicode61 categories 'L* N* Co M*'`. */
const TEXT_WORD = /[\p{L}\p{N}\p{Co}\p{M}]+/gu;

/** SR2: bounds of name words indexed in deletion keys, and of near-tier queries. */
export const NEAR_WORD_MIN = 3;
export const NEAR_WORD_MAX = 25;
export const NEAR_QUERY_MIN = 4;
export const NEAR_QUERY_MAX = 24;

/**
 * SC10, UX9 (#261): built-in atom types whose `doc.name` is an internal ID (atom, user, group, or
 * permission ID). Excluded from search matches so an administrator never sees raw IDs in search
 * results while atoms below `atom.user.directory` remain searchable.
 */
export const ID_NAMED_TYPES: ReadonlySet<string> = new Set([
  "atom.rbac",
  "atom.rbac.user",
  "atom.rbac.group",
  "atom.role.permission",
  "atom.group.member",
  "atom.user.directory",
]);

/** SR1: whether the whole query holds an accented letter (one that accent stripping would change). */
export function hasAccents(text: string): boolean {
  const folded = fold(text);
  return stripFolded(folded) !== folded;
}

/**
 * SR6: a folded (or accent-stripped) text paired with UTF-16 `[starts[i], ends[i])` source spans
 * for every UTF-16 code unit `i` in `text`. Grouping each base character with its trailing
 * combining marks (`\p{M}`) guarantees every mapped range covers whole code points and the
 * combining marks after them.
 */
export interface MappedText {
  text: string;
  starts: number[];
  ends: number[];
}

function isHangulV(cp: number): boolean {
  return cp >= 0x1161 && cp <= 0x1175;
}
function isHangulT(cp: number): boolean {
  return cp >= 0x11a8 && cp <= 0x11c2;
}
function isHangulL(cp: number): boolean {
  return cp >= 0x1100 && cp <= 0x1112;
}
function isHangulLV(cp: number): boolean {
  return cp >= 0xac00 && cp <= 0xd7a3 && (cp - 0xac00) % 28 === 0;
}

/**
 * SR6: builds a folded or accent-stripped view of `src` while recording, for every UTF-16 index
 * in the resulting string, the UTF-16 `[start, end)` span in `src` of the cluster it came from.
 */
export function mapText(src: string, stripped: boolean): MappedText {
  let out = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let prevAfter: boolean = false;

  for (let i = 0; i < src.length; ) {
    const start = i;
    const cp = src.codePointAt(i)!;
    const firstLen = cp > 0xffff ? 2 : 1;
    i += firstLen;

    // Keep Hangul Jamo L + V (+ T) and precomposed LV + T together so NFC composition stays within one cluster.
    if (isHangulL(cp) && i < src.length && isHangulV(src.codePointAt(i)!)) {
      i += 1;
      if (i < src.length && isHangulT(src.codePointAt(i)!)) i += 1;
    } else if (isHangulLV(cp) && i < src.length && isHangulT(src.codePointAt(i)!)) {
      i += 1;
    }

    // Absorb all following combining marks (`\p{M}`) so ranges cover base + trailing marks.
    while (i < src.length) {
      const nextCu = src.charCodeAt(i);
      if (nextCu < 0x0300) break;
      const nextCp = src.codePointAt(i)!;
      const nextStep = nextCp > 0xffff ? 2 : 1;
      if (!IS_MARK.test(src.slice(i, i + nextStep))) break;
      i += nextStep;
    }

    const raw = src.slice(start, i);
    const folded = fold(raw);
    let piece: string;
    if (stripped) {
      let strippedPiece = "";
      let after: boolean = prevAfter;
      for (const ch of folded) {
        if (STRIP_SCRIPT.test(ch)) {
          strippedPiece += ch.normalize("NFD").replace(ALL_MN, "");
          if (!IS_MN.test(ch)) after = IS_LETTER.test(ch);
        } else if (after && IS_MN.test(ch)) {
          // Dropped combining mark after a Latin/Greek/Cyrillic letter.
        } else {
          strippedPiece += ch;
          after = false;
        }
      }
      prevAfter = after;
      piece = limitCombiningMarks(strippedPiece).normalize("NFC");
    } else {
      piece = folded;
    }

    if (piece.length > 0) {
      out += piece;
      for (let k = 0; k < piece.length; k++) {
        starts.push(start);
        ends.push(i);
      }
    }
  }

  return { text: out, starts, ends };
}

/** Maps a UTF-16 range `[fStart, fEnd)` in `mapped.text` back to `[start, end)` in the source string. */
export function mapRange(mapped: MappedText, fStart: number, fEnd: number): MatchRange | null {
  if (fStart < 0 || fEnd <= fStart || fEnd > mapped.starts.length) return null;
  return [mapped.starts[fStart]!, mapped.ends[fEnd - 1]!];
}

/** Sorts and merges overlapping `[start, end)` ranges. */
export function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  if (ranges.length <= 1) return ranges.map(([s, e]) => [s, e]);
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: MatchRange[] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/** SR7: splits an already accent-stripped string into words matching `unicode61 categories 'L* N* Co M*'`. */
export function wordsOf(strippedText: string): string[] {
  const words: string[] = [];
  for (const match of strippedText.matchAll(TEXT_WORD)) words.push(match[0]);
  return words;
}

/** SR2: words of a name (split at SC9's word breaks) with their UTF-16 spans in `strippedName`. */
export function nameWordSpans(strippedName: string): { word: string; chars: string[]; start: number; end: number }[] {
  const out: { word: string; chars: string[]; start: number; end: number }[] = [];
  let start = -1;
  let chars: string[] = [];
  for (let i = 0; i < strippedName.length; ) {
    const cp = strippedName.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const step = cp > 0xffff ? 2 : 1;
    if (WORD_BREAKS.has(ch)) {
      if (start !== -1) {
        out.push({ word: strippedName.slice(start, i), chars, start, end: i });
        start = -1;
        chars = [];
      }
    } else {
      if (start === -1) start = i;
      chars.push(ch);
    }
    i += step;
  }
  if (start !== -1) out.push({ word: strippedName.slice(start), chars, start, end: strippedName.length });
  return out;
}

/** SR2: the word itself and every single-character deletion of it, deduplicated. */
export function delKeysOfWord(word: string): string[] {
  const chars = [...word];
  const keys = new Set<string>([word]);
  for (let i = 0; i < chars.length; i++) {
    keys.add(chars.slice(0, i).join("") + chars.slice(i + 1).join(""));
  }
  return [...keys];
}

/** SR2: all deletion keys for an atom's name (words of 3 to 25 characters, accents stripped). */
export function delKeysOfName(name: string): string[] {
  const keys = new Set<string>();
  for (const { word, chars } of nameWordSpans(strip(name))) {
    if (chars.length < NEAR_WORD_MIN || chars.length > NEAR_WORD_MAX) continue;
    keys.add(word);
    for (let i = 0; i < chars.length; i++) {
      keys.add(chars.slice(0, i).join("") + chars.slice(i + 1).join(""));
    }
  }
  return [...keys];
}

/**
 * SR2: exact Damerau-Levenshtein distance === 1 on code-point arrays (one insertion, deletion,
 * substitution, or swap of two adjacent characters). Returns false for distance 0 or >= 2.
 */
export function isOneEdit(a: readonly string[], b: readonly string[]): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let i = 0;
    while (i < la && a[i] === b[i]) i++;
    if (i === la) return false;
    let j = i + 1;
    while (j < la && a[j] === b[j]) j++;
    if (j === la) return true;
    if (i + 1 < la && a[i] === b[i + 1] && a[i + 1] === b[i]) {
      let k = i + 2;
      while (k < la && a[k] === b[k]) k++;
      return k === la;
    }
    return false;
  }
  const [short, long] = la < lb ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  while (i < short.length && short[i] === long[i + 1]) i++;
  return i === short.length;
}

const OVER_LIMIT_SAMPLE = "\u0301".repeat(64);

/**
 * SC12, SR10: a fingerprint of SC9's folding (including its 30-mark combining-mark cap) and
 * SR1's accent stripping over the Basic Multilingual Plane. The store keeps the one its keys were
 * made with: an Atom whose folding or accent stripping is another builds the name index and word
 * table anew, so that a key is always found again from the name or text it was made of.
 */
export const FOLDING: string = (() => {
  let all = "f1a-sep-v1\0";
  for (let cp = 0x20; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const f = foldChar(c);
    all += f + stripFolded(f) + stripFolded(f + "\u0301") + c.normalize("NFD").normalize("NFC");
  }
  all += "\0" + fold("a" + OVER_LIMIT_SAMPLE) + "\0" + strip("\u05e9" + OVER_LIMIT_SAMPLE) + "\0" + fold("a" + "\u0344".repeat(20));
  return new Bun.CryptoHasher("sha256").update(all).digest("hex").slice(0, 16);
})();

/**
 * ST19, H14 (#309): a fingerprint of `sortKey` derived from `FOLDING` (covering NFC, folding, and
 * accent stripping over the Basic Multilingual Plane without re-walking it), a short rule version,
 * the runtime Unicode/ICU versions (plus macOS `os.release()`, since Bun uses system ICU on darwin),
 * and digit/astral samples. The store keeps it under `store['sorting']`: an Atom whose `SORTING`
 * differs rebuilds every `atom.sort_key` in batches inside one transaction before answering anything.
 */
const SORTING_VERSION = "v1";

/** Inputs hashed into `SORTING`; exposed so tests can verify every input affects the fingerprint. */
export interface SortingInputs {
  version?: string;
  folding?: string;
  unicode?: string;
  icu?: string;
  darwinRelease?: string;
}

/** Computes the ST19/H14 sort-key fingerprint for the given runtime/rule inputs. */
export function computeSorting(inputs: SortingInputs = {}): string {
  const version = inputs.version ?? SORTING_VERSION;
  const folding = inputs.folding ?? FOLDING;
  const unicode = inputs.unicode ?? (process.versions.unicode ?? "");
  const icu = inputs.icu ?? (process.versions.icu ?? "");
  const darwinRelease = inputs.darwinRelease ?? (process.platform === "darwin" ? release() : undefined);
  const h = new Bun.CryptoHasher("sha256");
  h.update(version + "\0" + folding + "\0");
  h.update(unicode + "\0" + icu + "\0");
  if (darwinRelease !== undefined) h.update(darwinRelease + "\0");
  for (const sample of ["0", "00", "2", "02", "10", "a2", "a10", "9".repeat(200), "٢", "２", "\uffff", "\u{10000}"]) {
    h.update(sortKey(sample) + "\0");
  }
  return h.digest("hex").slice(0, 16);
}

export const SORTING: string = computeSorting();

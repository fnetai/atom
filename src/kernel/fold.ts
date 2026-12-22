// SC9, SR1, SR2, SR6, SR7: folding of names and text, optional accent stripping for Latin, Greek
// and Cyrillic, UTF-16 source offset mapping for match ranges, deletion keys for 1-edit typo
// tolerance, and word splitting matching SQLite FTS5's `unicode61 categories 'L* N* Co M*'`.
//
// A text is first put in Unicode's composed form (NFC), so that a letter written in two ways is
// one; then each character is folded to one character, as SQLite's full-text index folds it
// (Unicode's simple case folding, as that index knows it), and Turkish's I, ı, İ and i are one
// letter, i, as a person who types either expects. `toLowerCase` of one character folds as SQLite
// does for all but the characters of UNLIKE, which `bun src/kernel/fold-classes.ts` writes from
// SQLite itself, and `fold.test.ts` holds this folding to SQLite's over the Basic Multilingual
// Plane. A change of this folding or of SR1's accent stripping changes `FOLDING` and rebuilds the
// name index and word table anew (SC12, SR10).

import type { MatchRange } from "../../contract/model";

/** Where the folding is not `toLowerCase` of the character: its code point, and the one it folds to. */
const UNLIKE: [number, number][] = [[0xb5,0x3bc],[0x17f,0x73],[0x345,0x3b9],[0x37f,0x37f],[0x3c2,0x3c3],[0x3d0,0x3b2],[0x3d1,0x3b8],[0x3d5,0x3c6],[0x3d6,0x3c0],[0x3f0,0x3ba],[0x3f1,0x3c1],[0x3f5,0x3b5],[0x528,0x528],[0x52a,0x52a],[0x52c,0x52c],[0x52e,0x52e],[0x13a0,0x13a0],[0x13a1,0x13a1],[0x13a2,0x13a2],[0x13a3,0x13a3],[0x13a4,0x13a4],[0x13a5,0x13a5],[0x13a6,0x13a6],[0x13a7,0x13a7],[0x13a8,0x13a8],[0x13a9,0x13a9],[0x13aa,0x13aa],[0x13ab,0x13ab],[0x13ac,0x13ac],[0x13ad,0x13ad],[0x13ae,0x13ae],[0x13af,0x13af],[0x13b0,0x13b0],[0x13b1,0x13b1],[0x13b2,0x13b2],[0x13b3,0x13b3],[0x13b4,0x13b4],[0x13b5,0x13b5],[0x13b6,0x13b6],[0x13b7,0x13b7],[0x13b8,0x13b8],[0x13b9,0x13b9],[0x13ba,0x13ba],[0x13bb,0x13bb],[0x13bc,0x13bc],[0x13bd,0x13bd],[0x13be,0x13be],[0x13bf,0x13bf],[0x13c0,0x13c0],[0x13c1,0x13c1],[0x13c2,0x13c2],[0x13c3,0x13c3],[0x13c4,0x13c4],[0x13c5,0x13c5],[0x13c6,0x13c6],[0x13c7,0x13c7],[0x13c8,0x13c8],[0x13c9,0x13c9],[0x13ca,0x13ca],[0x13cb,0x13cb],[0x13cc,0x13cc],[0x13cd,0x13cd],[0x13ce,0x13ce],[0x13cf,0x13cf],[0x13d0,0x13d0],[0x13d1,0x13d1],[0x13d2,0x13d2],[0x13d3,0x13d3],[0x13d4,0x13d4],[0x13d5,0x13d5],[0x13d6,0x13d6],[0x13d7,0x13d7],[0x13d8,0x13d8],[0x13d9,0x13d9],[0x13da,0x13da],[0x13db,0x13db],[0x13dc,0x13dc],[0x13dd,0x13dd],[0x13de,0x13de],[0x13df,0x13df],[0x13e0,0x13e0],[0x13e1,0x13e1],[0x13e2,0x13e2],[0x13e3,0x13e3],[0x13e4,0x13e4],[0x13e5,0x13e5],[0x13e6,0x13e6],[0x13e7,0x13e7],[0x13e8,0x13e8],[0x13e9,0x13e9],[0x13ea,0x13ea],[0x13eb,0x13eb],[0x13ec,0x13ec],[0x13ed,0x13ed],[0x13ee,0x13ee],[0x13ef,0x13ef],[0x13f0,0x13f0],[0x13f1,0x13f1],[0x13f2,0x13f2],[0x13f3,0x13f3],[0x13f4,0x13f4],[0x13f5,0x13f5],[0x1c89,0x1c89],[0x1c90,0x1c90],[0x1c91,0x1c91],[0x1c92,0x1c92],[0x1c93,0x1c93],[0x1c94,0x1c94],[0x1c95,0x1c95],[0x1c96,0x1c96],[0x1c97,0x1c97],[0x1c98,0x1c98],[0x1c99,0x1c99],[0x1c9a,0x1c9a],[0x1c9b,0x1c9b],[0x1c9c,0x1c9c],[0x1c9d,0x1c9d],[0x1c9e,0x1c9e],[0x1c9f,0x1c9f],[0x1ca0,0x1ca0],[0x1ca1,0x1ca1],[0x1ca2,0x1ca2],[0x1ca3,0x1ca3],[0x1ca4,0x1ca4],[0x1ca5,0x1ca5],[0x1ca6,0x1ca6],[0x1ca7,0x1ca7],[0x1ca8,0x1ca8],[0x1ca9,0x1ca9],[0x1caa,0x1caa],[0x1cab,0x1cab],[0x1cac,0x1cac],[0x1cad,0x1cad],[0x1cae,0x1cae],[0x1caf,0x1caf],[0x1cb0,0x1cb0],[0x1cb1,0x1cb1],[0x1cb2,0x1cb2],[0x1cb3,0x1cb3],[0x1cb4,0x1cb4],[0x1cb5,0x1cb5],[0x1cb6,0x1cb6],[0x1cb7,0x1cb7],[0x1cb8,0x1cb8],[0x1cb9,0x1cb9],[0x1cba,0x1cba],[0x1cbd,0x1cbd],[0x1cbe,0x1cbe],[0x1cbf,0x1cbf],[0x1e9b,0x1e61],[0x1fbe,0x3b9],[0x2c2f,0x2c2f],[0xa698,0xa698],[0xa69a,0xa69a],[0xa796,0xa796],[0xa798,0xa798],[0xa79a,0xa79a],[0xa79c,0xa79c],[0xa79e,0xa79e],[0xa7ab,0xa7ab],[0xa7ac,0xa7ac],[0xa7ad,0xa7ad],[0xa7ae,0xa7ae],[0xa7b0,0xa7b0],[0xa7b1,0xa7b1],[0xa7b2,0xa7b2],[0xa7b3,0xa7b3],[0xa7b4,0xa7b4],[0xa7b6,0xa7b6],[0xa7b8,0xa7b8],[0xa7ba,0xa7ba],[0xa7bc,0xa7bc],[0xa7be,0xa7be],[0xa7c0,0xa7c0],[0xa7c2,0xa7c2],[0xa7c4,0xa7c4],[0xa7c5,0xa7c5],[0xa7c6,0xa7c6],[0xa7c7,0xa7c7],[0xa7c9,0xa7c9],[0xa7cb,0xa7cb],[0xa7cc,0xa7cc],[0xa7ce,0xa7ce],[0xa7d0,0xa7d0],[0xa7d2,0xa7d2],[0xa7d4,0xa7d4],[0xa7d6,0xa7d6],[0xa7d8,0xa7d8],[0xa7da,0xa7da],[0xa7dc,0xa7dc],[0xa7dd,0xa7dd],[0xa7e2,0xa7e2],[0xa7f5,0xa7f5],[0xab6c,0xab6c],[0xab6d,0xab6d],[0xfffe,0xfffd],[0xffff,0xfffd]];

/** Turkish: the dotless ı and the dotted İ are i, as I is. */
const TURKISH: [number, number][] = [
  [0x131, 0x69],
  [0x130, 0x69],
];

const TABLE = new Map<number, string>([...UNLIKE, ...TURKISH].map(([from, to]) => [from, String.fromCodePoint(to)]));

/** SR1: scripts whose accents (combining Mn marks) are stripped when accents are not typed. */
const STRIP_SCRIPT = /\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic}/u;
const IS_LETTER = /\p{General_Category=L}/u;
const IS_MN = /\p{General_Category=Mn}/u;
const ALL_MN = /\p{General_Category=Mn}/gu;
const IS_MARK = /\p{General_Category=M}/u;

/** SC9, SR2: characters that separate words in an atom's name. */
export const WORD_BREAKS = new Set([" ", ".", "_", "-"]);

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

/** One character folded: what the table says, else its lowercase where that is one character, else itself. */
export function foldChar(c: string): string {
  const kept = TABLE.get(c.codePointAt(0)!);
  if (kept !== undefined) return kept;
  const l = c.toLowerCase();
  return l.length === c.length ? l : c;
}

/** A text folded: composed (NFC), then character by character. */
export function fold(text: string): string {
  let out = "";
  for (const c of text.normalize("NFC")) out += foldChar(c);
  return out;
}

/**
 * SR1: removes accents from an already SC9-folded text. Only characters of Unicode scripts
 * Latin, Greek or Cyrillic are decomposed (NFD) with their `Mn` combining marks removed, plus any
 * `Mn` combining mark immediately following such a letter, then recomposed (NFC). Characters of
 * other scripts (Thai, Hebrew, Devanagari, etc.) and letters without a combining-mark
 * decomposition (`ß`, `æ`, `ø`) stay unchanged.
 */
export function stripFolded(folded: string): string {
  let out = "";
  let after = false;
  for (const ch of folded) {
    if (STRIP_SCRIPT.test(ch)) {
      out += ch.normalize("NFD").replace(ALL_MN, "");
      if (!IS_MN.test(ch)) after = IS_LETTER.test(ch);
    } else if (after && IS_MN.test(ch)) {
      // Combining mark following a Latin/Greek/Cyrillic letter: stripped too.
    } else {
      out += ch;
      after = false;
    }
  }
  return out.normalize("NFC");
}

/** SR1: SC9 folding followed by Latin/Greek/Cyrillic accent stripping. */
export function strip(text: string): string {
  return stripFolded(fold(text));
}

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
      const nextCp = src.codePointAt(i)!;
      const nextCh = String.fromCodePoint(nextCp);
      if (!IS_MARK.test(nextCh)) break;
      i += nextCp > 0xffff ? 2 : 1;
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
      piece = strippedPiece.normalize("NFC");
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

/**
 * SC12, SR10: a fingerprint of SC9's folding and SR1's accent stripping over the Basic
 * Multilingual Plane. The store keeps the one its keys were made with: an Atom whose folding or
 * accent stripping is another builds the name index and word table anew, so that a key is always
 * found again from the name or text it was made of.
 */
export const FOLDING: string = (() => {
  let all = "";
  for (let cp = 0x20; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const f = foldChar(c);
    all += f + stripFolded(f) + stripFolded(f + "\u0301") + c.normalize("NFD").normalize("NFC");
  }
  return new Bun.CryptoHasher("sha256").update(all).digest("hex").slice(0, 16);
})();

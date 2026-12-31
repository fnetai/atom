// SC9, SR1: browser-safe compact folding and accent stripping shared by kernel, server, and shell.
//
// `SAME` packs the 182 identity entries of SQLite FTS5 trigram's `UNLIKE` table into 40
// `[start, count]` runs; `MAP` holds the 15 remapped `UNLIKE` entries plus Turkish `ı` and `İ`
// mapping to `i` (0x69). A change of this folding or of SR1's accent stripping changes `FOLDING`
// and `SORTING` in `src/kernel/fold.ts`.

const SAME: readonly (readonly [number, number])[] = [
  [895, 1], [1320, 1], [1322, 1], [1324, 1], [1326, 1], [5024, 86], [7305, 1], [7312, 43],
  [7357, 3], [11311, 1], [42648, 1], [42650, 1], [42902, 1], [42904, 1], [42906, 1], [42908, 1],
  [42910, 1], [42923, 4], [42928, 5], [42934, 1], [42936, 1], [42938, 1], [42940, 1], [42942, 1],
  [42944, 1], [42946, 1], [42948, 4], [42953, 1], [42955, 2], [42958, 1], [42960, 1], [42962, 1],
  [42964, 1], [42966, 1], [42968, 1], [42970, 1], [42972, 2], [42978, 1], [42997, 1], [43884, 2],
];

const MAP: readonly (readonly [number, number])[] = [
  [181, 956], [383, 115], [837, 953], [962, 963], [976, 946], [977, 952], [981, 966], [982, 960],
  [1008, 954], [1009, 961], [1013, 949], [7835, 7777], [8126, 953], [65534, 65533], [65535, 65533],
  // Turkish: dotless ı and dotted İ fold to i, as I does.
  [0x131, 0x69], [0x130, 0x69],
];

const TABLE = new Map<number, string>();
for (const [start, count] of SAME) {
  for (let i = 0; i < count; i++) TABLE.set(start + i, String.fromCodePoint(start + i));
}
for (const [from, to] of MAP) {
  TABLE.set(from, String.fromCodePoint(to));
}

/** Read-only view of the expanded folding override table (197 `UNLIKE` + 2 Turkish entries). */
export const FOLD_TABLE: ReadonlyMap<number, string> = TABLE;

const STRIP_SCRIPT = /\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic}/u;
const IS_LETTER = /\p{General_Category=L}/u;
const IS_MN = /\p{General_Category=Mn}/u;
const ALL_MN = /\p{General_Category=Mn}/gu;
const ASCII = /^[\x00-\x7f]*$/;

/** UAX #15 Stream-Safe maximum consecutive combining marks kept before Unicode normalization. */
export const MAX_COMBINING_MARKS = 30;
const OVER_MARK_LIMIT = /\p{General_Category=M}{31}/u;
const CAP_MARK_RUN = /(\p{General_Category=M}{30})\p{General_Category=M}+/gu;

/**
 * Bounds every run of Unicode combining marks (`\p{M}`) to at most `MAX_COMBINING_MARKS` (30)
 * code points before normalization so folding takes bounded time. Returns `text` unchanged
 * (zero copies) when no run exceeds 30 marks.
 */
export function limitCombiningMarks(text: string): string {
  if (!OVER_MARK_LIMIT.test(text)) return text;
  return text.replace(CAP_MARK_RUN, "$1");
}

/** One character folded: what the table says, else its lowercase where that is one character, else itself. */
export function foldChar(c: string): string {
  const kept = TABLE.get(c.codePointAt(0)!);
  if (kept !== undefined) return kept;
  const l = c.toLowerCase();
  return l.length === c.length ? l : c;
}

/** A text folded: composed (NFC) with combining-mark runs capped at 30 before and after NFC, then character by character. */
export function fold(text: string): string {
  if (ASCII.test(text)) return text.toLowerCase();
  let out = "";
  for (const c of limitCombiningMarks(limitCombiningMarks(text).normalize("NFC"))) out += foldChar(c);
  return out;
}

/**
 * SR1: removes accents from an already SC9-folded text. Only characters of Unicode scripts
 * Latin, Greek or Cyrillic are decomposed (NFD) with their `Mn` combining marks removed, plus any
 * `Mn` combining mark immediately following such a letter, then recomposed (NFC) with
 * combining-mark runs capped at 30. Characters of other scripts (Thai, Hebrew, Devanagari, etc.)
 * and letters without a combining-mark decomposition (`ß`, `æ`, `ø`) stay unchanged.
 */
export function stripFolded(folded: string): string {
  if (ASCII.test(folded)) return folded;
  let out = "";
  let after = false;
  for (const ch of limitCombiningMarks(folded)) {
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
  return limitCombiningMarks(out).normalize("NFC");
}

// 0: other non-mark; 1: L/G/C letter; 2: L/G/C non-letter non-mark; 3: L/G/C Mn mark; 4: other Mn mark.
type Piece = readonly [text: string, kind: 0 | 1 | 2 | 3 | 4];
/** Bounded per-codepoint cache for `strip()` (at most 20,000 single-codepoint entries). */
export const STRIP_CACHE_LIMIT = 20_000;
const PIECES = new Map<string, Piece>();
function pieceOf(c: string): Piece {
  const known = PIECES.get(c);
  if (known !== undefined) return known;
  const f = foldChar(c);
  let piece: Piece;
  if (STRIP_SCRIPT.test(f)) {
    piece = [f.normalize("NFD").replace(ALL_MN, ""), IS_MN.test(f) ? 3 : IS_LETTER.test(f) ? 1 : 2];
  } else {
    piece = [f, IS_MN.test(f) ? 4 : 0];
  }
  if (PIECES.size < STRIP_CACHE_LIMIT) PIECES.set(c, piece);
  return piece;
}

/** SR1: SC9 folding followed by Latin/Greek/Cyrillic accent stripping. */
export function strip(text: string): string {
  if (ASCII.test(text)) return text.toLowerCase();
  let out = "";
  let after = false;
  for (const c of limitCombiningMarks(limitCombiningMarks(text).normalize("NFC"))) {
    const [piece, kind] = pieceOf(c);
    if (kind === 3) {
      out += piece;
      continue;
    }
    if (kind === 4) {
      if (!after) out += piece;
      continue;
    }
    out += piece;
    after = kind === 1;
  }
  return limitCombiningMarks(out).normalize("NFC");
}

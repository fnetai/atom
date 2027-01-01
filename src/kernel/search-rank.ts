// SC9, SR1, SR2, SR3, SR6, SR7, SR13: pure search-tier classification, UTF-16 match range
// mapping, and within-tier ordering shared by SQLite and PostgreSQL kernels so index-backed and
// small-folder searches produce identical tiers, match ranges, and order.

import type { MatchRange } from "../../contract/model";
import { reduceSearchWords } from "./english";
import {
  WORD_BREAKS,
  NEAR_QUERY_MIN,
  NEAR_QUERY_MAX,
  NEAR_WORD_MIN,
  NEAR_WORD_MAX,
  delKeysOfWord,
  fold,
  isOneEdit,
  isSeparatorOnly,
  mapName,
  mapRange,
  mapText,
  mergeRanges,
  nameWordSpans,
  normalizeNameSep,
  strip,
  wordsOf,
} from "./fold";
import { SEPARATOR } from "./rules";

export type NameTier = "equal" | "begins" | "word" | "holds" | "words";

export const NAME_TIERS: readonly NameTier[] = ["equal", "begins", "word", "holds", "words"];

/** SR11: bounds shared by SQLite and PostgreSQL search kernels. */
export const PLACES_MOST = 20_000;
export const ROOTS_MATCHES_MOST = 10_000;
export const MATCHES_MOST = 50_000;
/** SR11, SR15: maximum visible rows failing `type`/`updated_since` before stopping with `more: true`. */
export const FILTERED_OUT_MOST = 5_000;
/** SR11, SR16: maximum visible text candidates read and scored per search (shared across both parts of `first_in`). */
export const RANK_DOCS_MOST = 100;
/** SR11, SR16: maximum total serialized `atom.doc` UTF-8 bytes read for text ranking per search (shared across both parts of `first_in`). */
export const RANK_BYTES_MOST = 2 * 1024 * 1024;
/** SC8, SC11, SR11: the longest text a search looks for, how many it answers (when not said, and at most), and how many visible matches it collects at most. */
export const FIND_TEXT_MOST = 100;
export const FIND_LIMIT = 20;
export const FIND_LIMIT_MOST = 50;
export const FIND_READS = 1000;

/** SC9, SR1: keys of a name: separator-normalized folded (word 0, 1) and accent-stripped (word 2, 3), plus raw key when starting with a separator. */
export function nameIndexKeysOf(name: string): [number, string][] {
  const add = (base: number, key: string, out: [number, string][]) => {
    const norm = normalizeNameSep(key);
    out.push([base, norm]);
    const chars = [...norm];
    for (let i = 1; i < chars.length; i++) {
      if (chars[i - 1] === " " && chars[i] !== " ") out.push([base + 1, chars.slice(i).join("")]);
    }
    if (key.length > 0 && WORD_BREAKS.has(key[0]!) && key !== norm) {
      out.push([base, key]);
    }
  };
  const keys: [number, string][] = [];
  add(0, fold(name), keys);
  add(2, strip(name), keys);
  return keys;
}

/** SR6, SR16: candidate tracked during zero-hit partial fallback on the places road. */
export interface PartialCandidate<R extends { id: string; updated_at: string }> {
  row: R;
  own: boolean;
  nameMask: number;
  textMask: number;
  knownWords: number;
  nameHits: number;
  hitViaText: boolean;
}

/** SR6, SR16: deterministic pre-read ordering of partial fallback candidates across SQLite and PostgreSQL. */
export function comparePartialCandidate<R extends { id: string; updated_at: string }>(
  a: PartialCandidate<R>,
  b: PartialCandidate<R>,
): number {
  return (
    b.knownWords - a.knownWords ||
    (a.own ? 0 : 1) - (b.own ? 0 : 1) ||
    b.nameHits - a.nameHits ||
    (b.hitViaText ? 1 : 0) - (a.hitViaText ? 1 : 0) ||
    (a.row.updated_at < b.row.updated_at ? 1 : a.row.updated_at > b.row.updated_at ? -1 : 0) ||
    (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0)
  );
}

/** SR16: caller-safe local text ranking bands (lower is better; 5 = stale/unswept). */
export type TextBand = 0 | 1 | 2 | 3 | 4 | 5;

/** Live search bounds (tests override temporarily via `withSearchBounds`; `null` draws the limit per user, `in` and words, SR11). */
export const searchBounds: {
  placesMost: number;
  matchesMost: number | null;
  rootsMatchesMost: number | null;
  filteredOutMost: number;
  rankDocsMost: number;
  rankBytesMost: number;
} = {
  placesMost: PLACES_MOST,
  matchesMost: null,
  rootsMatchesMost: null,
  filteredOutMost: FILTERED_OUT_MOST,
  rankDocsMost: RANK_DOCS_MOST,
  rankBytesMost: RANK_BYTES_MOST,
};

const SEARCH_BUDGET_KEY = crypto.getRandomValues(new Uint8Array(32));

/**
 * SR11: derives an index-row budget near `0.9 * cap` (Laplace draw with scale `0.008 * cap`,
 * clipped to `[floor(0.8 * cap), cap]`) using a process-local random HMAC-SHA-256 key over the
 * asker's user id, `in` (`within`), and the ordered words SR7 searches for (reduced, accents
 * taken off, up to eight; excluding `limit` and `first_in`). Returns `fixed` when tests pin it.
 */
export function drawSearchBudget(
  cap: number,
  fixed: number | null,
  user = "",
  within = "all",
  words: readonly string[] = [],
): number {
  if (fixed !== null) return fixed;
  const min = Math.floor(cap * 0.8);
  const middle = 0.9 * cap;
  const scale = 0.008 * cap;
  const { words: orderedReduced } = reduceSearchWords(words.flatMap(w => wordsOf(strip(w))), 8);
  const hasher = new Bun.CryptoHasher("sha256", SEARCH_BUDGET_KEY);
  hasher.update(JSON.stringify([user, within, orderedReduced]));
  const digest = hasher.digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const n = view.getUint16(0, false) * 0x1_0000_0000 + view.getUint32(2, false);
  const u = (n + 0.5) / 0x1_0000_0000_0000;
  const x = u < 0.5 ? Math.log(2 * u) : -Math.log(2 * (1 - u));
  const raw = Math.floor(middle + scale * x);
  return Math.min(cap, Math.max(min, raw));
}

/**
 * GR4/GR5 (d5): same Laplace draw as `drawSearchBudget` sharing `SEARCH_BUDGET_KEY`,
 * hashing `[user, op, targetId]` verbatim so opaque case-sensitive atom IDs keep full entropy
 * and `kind`/`limit` share one stable budget per `(user, op, targetId)` while Atom runs.
 */
export function drawLinkBudget(
  cap: number,
  fixed: number | null,
  user: string,
  op: string,
  targetId: string,
): number {
  if (fixed !== null) return fixed;
  const min = Math.floor(cap * 0.8);
  const middle = 0.9 * cap;
  const scale = 0.008 * cap;
  const hasher = new Bun.CryptoHasher("sha256", SEARCH_BUDGET_KEY);
  hasher.update(JSON.stringify([user, op, targetId]));
  const digest = hasher.digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const n = view.getUint16(0, false) * 0x1_0000_0000 + view.getUint32(2, false);
  const u = (n + 0.5) / 0x1_0000_0000_0000;
  const x = u < 0.5 ? Math.log(2 * u) : -Math.log(2 * (1 - u));
  const raw = Math.floor(middle + scale * x);
  return Math.min(cap, Math.max(min, raw));
}

/** Optional work counter used by tests to assert identical search work regardless of others' rows. */
export interface SearchWorkCounter {
  statements: number;
  rowsRead: number;
}
let activeWorkCounter: SearchWorkCounter | null = null;

/** Records `statements` and `rowsRead` into the active test work counter, if any. */
export function recordSearchWork(rowsRead: number, statements = 1): void {
  if (activeWorkCounter === null) return;
  activeWorkCounter.statements += statements;
  activeWorkCounter.rowsRead += rowsRead;
}

/** Runs `fn` while counting executed search statements and rows read. */
export async function withSearchWorkCounter<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; work: SearchWorkCounter }> {
  const prev = activeWorkCounter;
  const counter: SearchWorkCounter = { statements: 0, rowsRead: 0 };
  activeWorkCounter = counter;
  try {
    const result = await fn();
    return { result, work: counter };
  } finally {
    activeWorkCounter = prev;
  }
}

/** Subtracts half-open `[lo, hi)` path intervals (`cuts`) from `spans` so excluded subtrees are neither counted nor read. */
export function subtractPathSpans(
  spans: readonly [string, string][],
  cuts: readonly [string, string][],
): [string, string][] {
  if (cuts.length === 0 || spans.length === 0) return spans.map(([lo, hi]) => [lo, hi]);
  const sortedCuts = cuts
    .filter(([lo, hi]) => lo < hi)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const mergedCuts: [string, string][] = [];
  for (const [lo, hi] of sortedCuts) {
    const last = mergedCuts[mergedCuts.length - 1];
    if (last && lo <= last[1]) {
      if (hi > last[1]) last[1] = hi;
    } else {
      mergedCuts.push([lo, hi]);
    }
  }
  const out: [string, string][] = [];
  for (const [sLo, sHi] of spans) {
    let cur = sLo;
    if (cur >= sHi) continue;
    for (const [cLo, cHi] of mergedCuts) {
      if (cHi <= cur) continue;
      if (cLo >= sHi) break;
      if (cLo > cur) out.push([cur, cLo]);
      if (cHi >= sHi) {
        cur = sHi;
        break;
      }
      cur = cHi;
    }
    if (cur < sHi) out.push([cur, sHi]);
  }
  return out;
}

/** Temporarily overrides `searchBounds` for deterministic boundary tests, restoring in `finally`. */
export async function withSearchBounds<T>(
  overrides: Partial<typeof searchBounds>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = { ...searchBounds };
  Object.assign(searchBounds, overrides);
  try {
    return await fn();
  } finally {
    Object.assign(searchBounds, prev);
  }
}

export interface RankablePlace {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly updated_at: string;
}

/** SR6, SR1: maps a name-tier match (`needle` in folded or stripped form) back to UTF-16 ranges in `name`. */
export function matchInName(name: string, needle: string, stripped: boolean, tier: Exclude<NameTier, "words">): MatchRange[] {
  if (tier === "equal") return name.length > 0 ? [[0, name.length]] : [];
  const sepOnly = isSeparatorOnly(needle);
  const mapped = sepOnly ? mapText(name, stripped) : mapName(name, stripped);
  const target = sepOnly ? needle : normalizeNameSep(needle);
  if (tier === "begins") {
    const r = mapRange(mapped, 0, target.length);
    return r === null ? [] : [r];
  }
  if (tier === "word") {
    let prevBreak = false;
    for (let i = 0; i < mapped.text.length; ) {
      const cp = mapped.text.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      const isBreak = sepOnly ? WORD_BREAKS.has(ch) : ch === " ";
      if (i > 0 && prevBreak && !isBreak && mapped.text.startsWith(target, i)) {
        const r = mapRange(mapped, i, i + target.length);
        return r === null ? [] : [r];
      }
      prevBreak = isBreak;
      i += cp > 0xffff ? 2 : 1;
    }
  }
  const at = mapped.text.indexOf(target);
  if (at === -1) return [];
  const r = mapRange(mapped, at, at + target.length);
  return r === null ? [] : [r];
}

/** SR1 (SC9): plan for the fifth name tier (`words`): every kept query word begins a distinct name word in any order. */
export interface NameWordsPlan {
  readonly words: string[];
  /** Longest query word (tie by earliest index), probed via `name_key` (`word = w` and `w + 1`). */
  readonly probe: string;
}

/** SR1: builds a `words` tier plan from `qComp` (already folded or stripped), or `null` when ineligible. */
export function nameWordsPlan(qComp: string, maxWords = 8): NameWordsPlan | null {
  if (isSeparatorOnly(qComp)) return null;
  const raw = nameWordSpans(qComp).map(s => s.word);
  if (raw.length === 0) return null;
  const { words: reduced, droppedFunctionWords } = reduceSearchWords(raw, maxWords);
  const words = [...new Set(reduced)];
  if (words.length < 2 && !(droppedFunctionWords && words.length === 1)) return null;
  let probe = words[0]!;
  for (let i = 1; i < words.length; i++) {
    if ([...words[i]!].length > [...probe].length) probe = words[i]!;
  }
  if ([...probe].length < 3) return null;
  return { words, probe };
}

/** SR1: exact 1-to-1 bipartite matching where every `qw` begins (`startsWith`) a distinct name span. */
function matchNameWordsIndices(
  nameSpans: readonly { word: string }[],
  qWords: readonly string[],
): number[] | null {
  if (nameSpans.length < qWords.length) return null;
  const matchSpanForQ = new Array<number>(qWords.length).fill(-1);
  const matchQForSpan = new Array<number>(nameSpans.length).fill(-1);
  // Most constrained first (longest query word) for fast backtracking.
  const order = qWords.map((_, i) => i).sort((a, b) => qWords[b]!.length - qWords[a]!.length || a - b);

  const tryMatch = (qi: number, seen: Uint8Array): boolean => {
    const qw = qWords[qi]!;
    for (let ni = 0; ni < nameSpans.length; ni++) {
      if (seen[ni] === 1 || !nameSpans[ni]!.word.startsWith(qw)) continue;
      seen[ni] = 1;
      const prev = matchQForSpan[ni]!;
      if (prev === -1 || tryMatch(prev, seen)) {
        matchQForSpan[ni] = qi;
        matchSpanForQ[qi] = ni;
        return true;
      }
    }
    return false;
  };

  for (const qi of order) {
    const seen = new Uint8Array(nameSpans.length);
    if (!tryMatch(qi, seen)) return null;
  }
  return matchSpanForQ;
}

/** SR1: true when every kept word in `plan` begins a distinct word of a pre-folded/stripped name key. */
export function nameWordsMatchKey(rawKey: string, plan: NameWordsPlan): boolean {
  return matchNameWordsIndices(nameWordSpans(rawKey), plan.words) !== null;
}

/** SR1: true when every kept word in `plan` begins a distinct word of `name`. */
export function nameWordsMatch(name: string, plan: NameWordsPlan, accented: boolean): boolean {
  const key = accented ? fold(name) : strip(name);
  return nameWordsMatchKey(key, plan);
}

/** SR1, SR6: maps every matched word prefix in the `words` tier back to UTF-16 ranges in `name`. */
export function matchNameWordsInName(name: string, plan: NameWordsPlan, accented: boolean): MatchRange[] {
  const mapped = mapText(name, !accented);
  const spans = nameWordSpans(mapped.text);
  const indices = matchNameWordsIndices(spans, plan.words);
  if (indices === null) return [];
  const ranges: MatchRange[] = [];
  for (let qi = 0; qi < plan.words.length; qi++) {
    const span = spans[indices[qi]!]!;
    const r = mapRange(mapped, span.start, span.start + plan.words[qi]!.length);
    if (r !== null) ranges.push(r);
  }
  return mergeRanges(ranges);
}

/** SR2: maximum words in a multi-word 1-edit name query (matches SR7's 8-word limit without circular import). */
export const NEAR_MULTI_WORDS_MAX = 8;

export interface MultiWordNearPlan {
  /** Query words split at `WORD_BREAKS` (2..8 words), each as code-point array from `strip(q)`. */
  words: string[][];
  /** String forms matching `words` 1-to-1. */
  wordStrings: string[];
  /** Exact `name_del` keys to probe on the index road (pigeonhole-sound). */
  delKeys: string[];
  /** Substring pre-check pieces for PostgreSQL `buildPgPlacesQuerySql` (`strpos(n.plain, piece) > 0`). */
  pgPieces: string[];
}

/**
 * SR2 (E1): builds a pigeonhole-sound multi-word 1-edit near-match plan reusing existing `name_del`.
 * Allows 2..8 words (split at `WORD_BREAKS`), edits strictly words of 4..24 code points (`len 3` and
 * `len 25` are exact-only), requires at least one editable word, and picks selective probe keys:
 * (1) a `len === 25` word exact if present;
 * (2) else the 2 longest editable words (`4..24`) if at least 2 exist (avoiding hot `len === 3` keys);
 * (3) else `delKeysOfWord` / `nearPiecesOf` on the single editable word.
 */
export function multiWordNearPlan(strippedQ: string): MultiWordNearPlan | null {
  const spans = nameWordSpans(strippedQ);
  if (spans.length < 2 || spans.length > NEAR_MULTI_WORDS_MAX) return null;
  const len25 = spans.filter(s => s.chars.length === NEAR_WORD_MAX);
  const editable = spans.filter(s => s.chars.length >= NEAR_QUERY_MIN && s.chars.length <= NEAR_QUERY_MAX);
  if (editable.length === 0) return null;

  let delKeys: string[];
  let pgPieces: string[];
  if (len25.length >= 1) {
    delKeys = [len25[0]!.word];
    pgPieces = [len25[0]!.word];
  } else if (editable.length >= 2) {
    const sorted = [...editable].sort((a, b) => b.chars.length - a.chars.length);
    const picked = [...new Set([sorted[0]!.word, sorted[1]!.word])];
    delKeys = picked;
    pgPieces = picked;
  } else {
    const only = editable[0]!.word;
    const pieces = nearPiecesOf(only);
    if (pieces === null) return null;
    delKeys = delKeysOfWord(only);
    pgPieces = [...pieces];
  }

  return {
    words: spans.map(s => s.chars),
    wordStrings: spans.map(s => s.word),
    delKeys,
    pgPieces,
  };
}

/**
 * SR2 (E1): exact-first 1-to-1 matcher over `nameSpans` allowing EXACTLY one edited query word
 * (`4..24` cp within 1 Damerau-Levenshtein edit of an unused `3..25` cp name word). Returns the
 * matched name-span indices, or `null` for 0 edits (out-of-order exact words) or >= 2 edits.
 */
function matchMultiWordIndices(
  nameSpans: readonly { word: string; chars: string[] }[],
  plan: MultiWordNearPlan,
): number[] | null {
  const qLen = plan.wordStrings.length;
  if (nameSpans.length < qLen) return null;
  const usedName = new Set<number>();
  const matchedIndices: number[] = [];
  let remQuery = -1;

  // Pass 1: greedy exact 1-to-1 matches (exact because at most 1 query word may differ).
  for (let qi = 0; qi < qLen; qi++) {
    const target = plan.wordStrings[qi]!;
    let foundIdx = -1;
    for (let ni = 0; ni < nameSpans.length; ni++) {
      if (usedName.has(ni)) continue;
      if (nameSpans[ni]!.word === target) {
        foundIdx = ni;
        break;
      }
    }
    if (foundIdx !== -1) {
      usedName.add(foundIdx);
      matchedIndices.push(foundIdx);
    } else {
      if (remQuery !== -1) return null; // >= 2 unmatched query words -> >= 2 edits
      remQuery = qi;
    }
  }

  // Must have EXACTLY 1 unmatched query word (editsUsed === 1; rejects 0-edit out-of-order matches).
  if (remQuery === -1) return null;
  const qChars = plan.words[remQuery]!;
  if (qChars.length < NEAR_QUERY_MIN || qChars.length > NEAR_QUERY_MAX) return null;

  for (let ni = 0; ni < nameSpans.length; ni++) {
    if (usedName.has(ni)) continue;
    const nChars = nameSpans[ni]!.chars;
    if (nChars.length < NEAR_WORD_MIN || nChars.length > NEAR_WORD_MAX) continue;
    if (isOneEdit(nChars, qChars)) {
      matchedIndices.push(ni);
      return matchedIndices;
    }
  }
  return null;
}

/** SR2 (E1): fast pre-check on `strip(name)` before calling `mapText`. */
export function nearMultiWordIn(plain: string, plan: MultiWordNearPlan): boolean {
  return matchMultiWordIndices(nameWordSpans(plain), plan) !== null;
}

/** SR2, SR6 (E1): maps all matched words (exact + single 1-edit word) back to UTF-16 ranges in `name`. */
export function matchNearMultiWordInName(name: string, plan: MultiWordNearPlan): MatchRange[] {
  if (!nearMultiWordIn(strip(name), plan)) return [];
  const mapped = mapText(name, true);
  const spans = nameWordSpans(mapped.text);
  const indices = matchMultiWordIndices(spans, plan);
  if (indices === null) return [];
  const ranges: MatchRange[] = [];
  for (const ni of indices) {
    const span = spans[ni]!;
    const r = mapRange(mapped, span.start, span.end);
    if (r !== null) ranges.push(r);
  }
  return mergeRanges(ranges);
}

/** SR2, SR6: verifies a candidate name has a word (3..25 chars) within 1 edit of `qNearChars`, returning its UTF-16 range in `name`. */
export function matchNearInName(name: string, qNearChars: readonly string[]): MatchRange[] {
  if (!nearWordIn(strip(name), qNearChars)) return [];
  const mapped = mapText(name, true);
  for (const span of nameWordSpans(mapped.text)) {
    if (span.chars.length < NEAR_WORD_MIN || span.chars.length > NEAR_WORD_MAX) continue;
    if (isOneEdit(span.chars, qNearChars)) {
      const r = mapRange(mapped, span.start, span.end);
      return r === null ? [] : [r];
    }
  }
  return [];
}

/** Fast pre-check on stripped name: passes over words of impossible length before calling `mapText`. */
export function nearWordIn(plain: string, q: readonly string[]): boolean {
  let from = 0;
  const n = plain.length;
  for (let i = 0; i <= n; i++) {
    const c = i === n ? 32 : plain.charCodeAt(i);
    if (c !== 32 && c !== 46 && c !== 95 && c !== 45) continue;
    const len = i - from;
    if (len >= q.length - 1 && len <= 2 * (q.length + 1)) {
      const chars = [...plain.slice(from, i)];
      if (
        Math.abs(chars.length - q.length) <= 1 &&
        chars.length >= NEAR_WORD_MIN &&
        chars.length <= NEAR_WORD_MAX &&
        isOneEdit(chars, q)
      ) {
        return true;
      }
    }
    from = i + 1;
  }
  return false;
}

/**
 * Three pieces derived from a near-eligible stripped query such that any one-edit word (insert,
 * delete, substitute, or adjacent swap) contains at least one of them: first half, second half, or
 * the query with its two middle characters swapped.
 */
export function nearPiecesOf(strippedQ: string): [string, string, string] | null {
  const chars = [...strippedQ];
  const len = chars.length;
  if (len < NEAR_QUERY_MIN || len > NEAR_QUERY_MAX || chars.some(ch => WORD_BREAKS.has(ch))) {
    return null;
  }
  const mid = Math.floor(len / 2);
  const p1 = chars.slice(0, mid).join("");
  const p2 = chars.slice(mid).join("");
  const swapped = [...chars];
  [swapped[mid - 1], swapped[mid]] = [swapped[mid]!, swapped[mid - 1]!];
  return [p1, p2, swapped.join("")];
}

/**
 * SC9, SR1, SR13: classifies one pre-folded/stripped name key into its highest matching tier
 * (`equal`, `begins`, `word`, or `holds`), or `null` when it does not match.
 */
export function classifyNameKey(
  rawKey: string,
  sepOnly: boolean,
  normTarget: string,
  normTargetLen: number,
): Exclude<NameTier, "words"> | null {
  const key = sepOnly ? rawKey : normalizeNameSep(rawKey);
  if (!key.includes(normTarget)) return null;
  if (key === normTarget) return "equal";
  if (key > normTarget && key.startsWith(normTarget)) return "begins";
  let prevBreak = false;
  for (let i = 0; i < key.length; ) {
    const cp = key.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const isBreak = sepOnly ? WORD_BREAKS.has(ch) : ch === " ";
    if (i > 0 && prevBreak && !isBreak && key.startsWith(normTarget, i)) return "word";
    prevBreak = isBreak;
    i += cp > 0xffff ? 2 : 1;
  }
  if (normTargetLen >= 3 && key.includes(normTarget)) return "holds";
  return null;
}

/**
 * SC9, SR1, SR13: classifies one atom's name into its highest matching tier (`equal`, `begins`,
 * `word`, or `holds`) against an already folded/stripped `qComp`, or `null` when it does not match.
 * Spaces, `.`, `_`, and `-` compare alike (runs collapsed to one space) unless `qComp` is only separators.
 */
export function classifyNameMatch(
  name: string,
  qComp: string,
  qCompLen: number,
  accented: boolean,
): Exclude<NameTier, "words"> | null {
  const sepOnly = isSeparatorOnly(qComp);
  const rawKey = accented ? fold(name) : strip(name);
  const target = sepOnly ? qComp : normalizeNameSep(qComp);
  const targetLen = sepOnly ? qCompLen : [...target].length;
  return classifyNameKey(rawKey, sepOnly, target, targetLen);
}

/** SR3: true when `place` sits at or below the user's own directory `own`. */
export function isOwnPath(path: string, own: string | undefined): boolean {
  return own !== undefined && path.split(SEPARATOR).includes(own);
}

/** SC9, SR3: ordering inside a name tier (and the near tier): own first, shorter name, newest, id. */
export function compareNameHits(a: RankablePlace, b: RankablePlace, own: string | undefined): number {
  return (
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    [...a.name].length - [...b.name].length ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** SR7, SR3: ordering inside the text tier: own first, newest, id. */
export function compareTextHits(a: RankablePlace, b: RankablePlace, own: string | undefined): number {
  return (
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** SR16, SR6: scored text hit carrying local band, kind (exact vs word form), name-hit count, and doc-local TF score. */
export interface RankedTextPlace extends RankablePlace {
  readonly band: TextBand;
  readonly isForm: boolean;
  readonly nameHits: number;
  readonly tfScore: number;
}

/** SR16, SR6: scored prefix plus unscored overflow returned by `rankTextRows` / `rankFormRows`. */
export interface RankedTextBatch<T extends RankablePlace> {
  readonly scored: Array<{ readonly row: T } & RankedTextPlace>;
  readonly unscored: readonly T[];
}

/**
 * SR16, SR6, SR3: ordering inside scored text hits: own directory first, band ascending,
 * exact before word form in the same band, more query words in the atom's own name, higher
 * doc-local length-normalised term frequency, newest first, id ascending.
 */
export function compareRankedTextHits(
  a: RankedTextPlace,
  b: RankedTextPlace,
  own: string | undefined,
): number {
  return (
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    a.band - b.band ||
    (a.isForm ? 1 : 0) - (b.isForm ? 1 : 0) ||
    b.nameHits - a.nameHits ||
    b.tfScore - a.tfScore ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * SR6, SR7, SC7: minimum distinct query words required for the zero-hit partial fallback.
 * Returns `null` when fewer than 3 distinct words remain after dropping function words
 * (1- and 2-word queries stay empty rather than returning single-word matches).
 * For `N >= 3`: `need = max(2, ceil(N / 2))`.
 */
export function partialNeedOf(uniqueWordCount: number): number | null {
  if (uniqueWordCount < 3) return null;
  return Math.max(2, Math.ceil(uniqueWordCount / 2));
}

/** SR6, SR16: partial fallback hit ordered by more distinct matched words first, then SR16 as it is. */
export interface PartialRankedPlace extends RankedTextPlace {
  readonly matchedWords: number;
}

/** SR6, SR16: orders partial fallback hits by more matched words first, then SR16 (`compareRankedTextHits`). */
export function comparePartialTextHits(
  a: PartialRankedPlace,
  b: PartialRankedPlace,
  own: string | undefined,
): number {
  return b.matchedWords - a.matchedWords || compareRankedTextHits(a, b, own);
}

/**
 * SR6, SR16, SR17: merges exact and word-form ranking batches together by `compareRankedTextHits`,
 * followed by any unscored overflow ordered by own directory, exact before form, newest first, id ascending.
 * When not every exact match could be read (`exact.unscored` is non-empty), all exact matches (scored
 * then unscored) come before all word forms (scored then unscored).
 */
export function mergeRankedTextBatches<T extends RankablePlace>(
  exact: RankedTextBatch<T>,
  forms: RankedTextBatch<T>,
  own: string | undefined,
): T[] {
  const compareOverflow = (a: T, b: T) =>
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  if (exact.unscored.length > 0) {
    const exactScored = [...exact.scored].sort((a, b) => compareRankedTextHits(a, b, own));
    const exactUnscored = [...exact.unscored].sort(compareOverflow);
    const formScored = [...forms.scored].sort((a, b) => compareRankedTextHits(a, b, own));
    const formUnscored = [...forms.unscored].sort(compareOverflow);
    return [
      ...exactScored.map(s => s.row),
      ...exactUnscored,
      ...formScored.map(s => s.row),
      ...formUnscored,
    ];
  }

  const scored = [...exact.scored, ...forms.scored];
  scored.sort((a, b) => compareRankedTextHits(a, b, own));
  if (forms.unscored.length === 0) {
    return scored.map(s => s.row);
  }
  const formUnscored = [...forms.unscored].sort(compareOverflow);
  return [...scored.map(s => s.row), ...formUnscored];
}

const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * SR15: strictly parses an ISO-8601 timestamp with `Z` or `±HH:MM` offset and 0–3 fractional digits,
 * rejecting impossible calendar dates (e.g. `2026-02-30`), out-of-range offsets, and UTC years
 * outside `0000`..`9999`. Returns canonical UTC `YYYY-MM-DDTHH:mm:ss.sssZ`, or `null` when invalid.
 */
export function parseStrictIsoTimestamp(raw: string): string | null {
  const m = STRICT_ISO_RE.exec(raw);
  if (m === null) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const frac = m[7] === undefined ? 0 : Number(m[7].padEnd(3, "0"));

  const d = new Date(0);
  // Use setUTCFullYear to avoid JS Date's +1900 mapping for years 0..99.
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, frac);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second ||
    d.getUTCMilliseconds() !== frac
  ) {
    return null;
  }

  let offsetMs = 0;
  if (m[8] !== "Z") {
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) return null;
    const sign = m[9] === "+" ? 1 : -1;
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const utcMs = d.getTime() - offsetMs;
  const out = new Date(utcMs);
  const outYear = out.getUTCFullYear();
  if (!Number.isFinite(utcMs) || outYear < 0 || outYear > 9999) return null;
  return out.toISOString();
}

// SM1, SM2c, SM3, SM4, SM5a, SR16, SR17: pure any-of word-passage planning and caller-safe
// local BM25 ranking over heading passages for `query`.
//
// - One rule for every question length (`<= 1,000` cp): exact name check (up to `100` cp) plus
//   any-of content-word passage ranking (`atom_search` stays unchanged).
// - Drops common English stopwords and 1-char non-digit tokens, keeps the `12` longest content
//   words (so long questions never lose key terms to first-8 truncation), and expands `SR17`
//   English word forms per slot.
// - Local BM25 (`k1 = 1.2, b = 0.75`, field weights `name: 3, heading: 3, body: 1`) uses ONLY the
//   caller's own read passages' document frequencies (`SR16`).
// - `SM3` words certainty: `high` only when the atom's name equals the question (folded/stripped);
//   `middling` when the name holds all content words, when all content words (at least two) appear
//   in one passage, or when a single content word appears in the name or heading; `low` otherwise.

import type { Id, JsonObject } from "../../contract/model";
import { englishFormsOf, ftsSlotQueryOf, pgTsSlotQueryOf, type EnglishFormSlot } from "./english";
import { fold, strip, wordsOf } from "./fold";
import { cutPassages, formatBodyMetaValues, PASSAGE_TEXT_BYTES_MAX, projectFallbackFieldsText } from "./passages";
import { cutUtf8, isMarkdownAtomType, type SearchPath } from "./text";

/** SM2a: maximum code points accepted for a `query` input. */
export const QUERY_INPUT_MAX_CP = 1_000;

/** SM5a: maximum content words kept per `query` words search (longest kept when more remain). */
export const QUERY_CONTENT_WORDS_MAX = 12;

/** SM5a: per-word posting cap on the wide road (`> 20,000` places). */
export const QUERY_PER_WORD_LIMIT = 2_000;

/** SM2c, SM13: maximum passages returned per atom. */
export const QUERY_PASSAGES_PER_ATOM_MAX = 1;

/**
 * Internal kernel result cap for `queryWordSearchAs` so `query` combining can pull more than `10`
 * word candidates. HTTP/MCP callers are capped at `1..10` (default `5`) per `SM2a`.
 */
export const QUERY_LIMIT_DEFAULT = 5;
export const QUERY_LIMIT_MAX = 50;

/** Local BM25 constants (caller-safe: computed only from the caller's read passages). */
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_NAME_WEIGHT = 3;
const BM25_HEADING_WEIGHT = 3;
const BM25_BODY_WEIGHT = 1;

/** Common English function words excluded from `query` any-of word-passage queries. */
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "i", "me", "my", "we", "our", "you", "your", "it", "its",
  "they", "them", "their", "he", "she", "him", "her", "his", "this", "that",
  "these", "those", "is", "are", "was", "were", "be", "been", "being", "do",
  "does", "did", "done", "have", "has", "had", "how", "what", "when", "where",
  "which", "who", "whom", "whose", "why", "can", "could", "should", "would",
  "will", "shall", "may", "might", "must", "not", "no", "nor", "so", "if",
  "then", "than", "as", "at", "by", "for", "from", "in", "into", "of", "on",
  "off", "onto", "to", "up", "out", "over", "under", "with", "without", "and",
  "or", "but", "until", "before", "after", "once", "some", "any",
  "all", "each", "every", "just", "only", "also", "more",
  "most", "very", "there", "here", "about", "against", "because", "while",
  "during", "again", "through", "both", "few", "own", "too", "such", "many", "much",
]);

export interface QueryWordSlot {
  readonly word: string;
  readonly stem: string;
  readonly forms: ReadonlySet<string>;
  readonly ftsQuery: string;
  readonly pgTsQuery: string;
  readonly formSlot: EnglishFormSlot | null;
}

export interface QueryWordPlan {
  readonly trimmed: string;
  readonly foldedQuery: string;
  readonly strippedQuery: string;
  readonly checkExactName: boolean;
  readonly contentWords: readonly string[];
  readonly slots: readonly QueryWordSlot[];
}

export interface QueryWordCandidateDoc {
  readonly id: Id;
  readonly path: readonly Id[];
  readonly name: string;
  readonly type: string;
  readonly updated_at: string;
  readonly doc: JsonObject;
  readonly paths: readonly SearchPath[];
  readonly nameEqualsQuery: boolean;
}

export interface QueryWordPassageHit {
  readonly id: Id;
  readonly path: readonly Id[];
  readonly name: string;
  readonly heading: string;
  readonly text: string;
  readonly updated_at: string;
  readonly startU16: number;
  readonly endU16: number;
  readonly score: null;
  readonly bm25: number;
  readonly sure: "high" | "middling" | "low";
  readonly found_by: "words";
  readonly matchedWords: number;
  readonly allWordsInPassage: boolean;
  readonly nameEqualsQuery: boolean;
  readonly nameHoldsAllWords: boolean;
  readonly inNameOrHeading: boolean;
  readonly contentHash: Uint8Array | null;
  readonly isFieldsFallback?: boolean;
}

export interface QueryWordSearchResult {
  readonly hits: readonly QueryWordPassageHit[];
  readonly more: boolean;
  /** Names of caller-visible ancestors already read while checking hit visibility (`SM2c`). */
  readonly ancestorNames?: ReadonlyMap<Id, string>;
}

/** Caller-visible path scope for `query` meaning scan (`SM7`) and `catching_up` (`SM8a`). */
export interface QueryScope {
  readonly everywhere: boolean;
  readonly spans: readonly [string, string][] | null;
  readonly outRange: readonly [string, string] | null;
  /** Non-null only on the narrow road (`!everywhere && size <= PLACES_MOST = 20,000`). */
  readonly narrowIds: readonly Id[] | null;
}

function isKeepableToken(token: string): boolean {
  if (token.length === 0) return false;
  if (token.length > 1) return true;
  return /^[0-9]$/.test(token);
}

/**
 * Extracts up to `12` longest non-stopword content tokens from `question` (keeping order of first
 * appearance when selecting), each paired with `SR17` English word forms and index queries.
 */
export function extractQueryWordPlan(question: string): QueryWordPlan {
  const trimmed = question.trim();
  const foldedQuery = fold(trimmed);
  const strippedQuery = strip(trimmed);
  const rawTokens = wordsOf(strippedQuery);
  const dedupedAll: string[] = [];
  const seenAll = new Set<string>();
  for (const tok of rawTokens) {
    if (seenAll.has(tok)) continue;
    seenAll.add(tok);
    dedupedAll.push(tok);
  }
  const filtered = dedupedAll.filter(tok => isKeepableToken(tok) && !QUERY_STOPWORDS.has(tok));
  const pool = filtered.length > 0 ? filtered : dedupedAll;

  let chosen: string[];
  if (pool.length <= QUERY_CONTENT_WORDS_MAX) {
    chosen = pool;
  } else {
    const indexed = pool.map((word, index) => ({ word, index, len: [...word].length }));
    indexed.sort((a, b) => b.len - a.len || a.index - b.index);
    const kept = indexed.slice(0, QUERY_CONTENT_WORDS_MAX);
    kept.sort((a, b) => a.index - b.index);
    chosen = kept.map(k => k.word);
  }

  const slots: QueryWordSlot[] = chosen.map(word => {
    const expanded = englishFormsOf(word);
    const forms = new Set<string>([word]);
    let formSlot: EnglishFormSlot | null = null;
    if (expanded !== null) {
      for (const f of expanded.forms) {
        for (const w of wordsOf(strip(f))) {
          if (w.length > 0) forms.add(w);
        }
      }
      formSlot = {
        exact: word,
        stem: expanded.stem,
        forms: expanded.forms,
        formsSet: forms,
        isPrefix: false,
      };
    }
    return {
      word,
      stem: expanded?.stem ?? word,
      forms,
      ftsQuery: ftsSlotQueryOf(word, false, formSlot),
      pgTsQuery: pgTsSlotQueryOf(word, false, formSlot),
      formSlot,
    };
  });

  return {
    trimmed,
    foldedQuery,
    strippedQuery,
    checkExactName: [...trimmed].length <= 100 && trimmed.length > 0,
    contentWords: chosen,
    slots,
  };
}

function readFieldValue(doc: Record<string, unknown>, parts: readonly string[]): unknown {
  let cur: unknown = doc;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchesNameEquality(name: string, plan: QueryWordPlan): boolean {
  if (!plan.checkExactName || plan.trimmed.length === 0) return false;
  return fold(name.trim()) === plan.foldedQuery || strip(name.trim()) === plan.strippedQuery;
}

function countSlotMatches(tokens: readonly string[], slots: readonly QueryWordSlot[]): number[] {
  const counts = new Array<number>(slots.length).fill(0);
  if (tokens.length === 0 || slots.length === 0) return counts;
  for (const tok of tokens) {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i]!.forms.has(tok)) counts[i]!++;
    }
  }
  return counts;
}

function extractCandidatePassages(atom: QueryWordCandidateDoc): {
  passages: Array<{ heading: string; text: string; startU16: number; endU16: number; contentHash: Uint8Array }>;
  usedFieldsFallback: boolean;
} {
  const out: Array<{ heading: string; text: string; startU16: number; endU16: number; contentHash: Uint8Array }> = [];
  const isMarkdown = isMarkdownAtomType(atom.type);
  let remainingBytes = PASSAGE_TEXT_BYTES_MAX;
  let fieldsPath: SearchPath | null = null;

  for (const path of atom.paths) {
    if (remainingBytes <= 0) break;
    // SM13: skip raw frontmatter `fields` passages on body-bearing notes; remember path for fallback.
    if (path.kind === "fields") {
      fieldsPath ??= path;
      continue;
    }
    const rawValue = readFieldValue(atom.doc as Record<string, unknown>, path.parts);
    if (rawValue === undefined) continue;

    let fieldText = "";
    if (path.kind === "string") {
      if (typeof rawValue === "string" && rawValue.length > 0) fieldText = rawValue;
    } else if (Array.isArray(rawValue)) {
      const lines: string[] = [];
      for (const item of rawValue) {
        if (typeof item === "string" && item.length > 0) lines.push(item);
      }
      if (lines.length > 0) fieldText = lines.join("\n");
    }
    if (fieldText.length === 0) continue;

    const bounded = cutUtf8(fieldText, remainingBytes);
    if (bounded.length === 0) continue;
    remainingBytes -= Buffer.byteLength(bounded, "utf8");
    if (remainingBytes > 0) remainingBytes -= 2;

    const cut = cutPassages(bounded, {
      markdown: isMarkdown && path.name === "text",
      maxBytes: PASSAGE_TEXT_BYTES_MAX,
    });
    for (const p of cut.passages) {
      out.push({
        heading: p.heading,
        text: p.text,
        startU16: p.startU16,
        endU16: p.endU16,
        contentHash: p.contentHash,
      });
    }
  }

  // SM13: properties-only Markdown notes (no body passage) fall back to `doc.fields` excluding
  // `tags` and `queries` only (keeping `summary` and other properties as real text).
  if (out.length === 0 && isMarkdown && fieldsPath !== null) {
    const fallbackText = projectFallbackFieldsText(atom.doc);
    if (fallbackText.length > 0) {
      const bounded = cutUtf8(fallbackText, PASSAGE_TEXT_BYTES_MAX);
      if (bounded.length > 0) {
        const cut = cutPassages(bounded, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
        for (const p of cut.passages) {
          out.push({
            heading: p.heading,
            text: p.text,
            startU16: p.startU16,
            endU16: p.endU16,
            contentHash: p.contentHash,
          });
        }
        if (out.length > 0) return { passages: out, usedFieldsFallback: true };
      }
    }
  }
  return { passages: out, usedFieldsFallback: false };
}

/**
 * Ranks caller-visible candidate docs into heading passages using local BM25 over ONLY the
 * caller's read passages (`SR16`), applying `SM3` words certainty and `<= QUERY_PASSAGES_PER_ATOM_MAX` (`1`) passage per atom.
 */
export function rankQueryWordPassages(
  candidates: readonly QueryWordCandidateDoc[],
  plan: QueryWordPlan,
  options?: { readonly limit?: number; readonly maxPerAtom?: number },
): QueryWordPassageHit[] {
  const limit = options?.limit ?? QUERY_LIMIT_DEFAULT;
  const maxPerAtom = options?.maxPerAtom ?? QUERY_PASSAGES_PER_ATOM_MAX;
  if (candidates.length === 0 || plan.slots.length === 0 || limit <= 0) return [];

  interface PassageEntry {
    readonly atom: QueryWordCandidateDoc;
    readonly heading: string;
    readonly text: string;
    readonly startU16: number;
    readonly endU16: number;
    readonly nameEquals: boolean;
    readonly nameHits: number[];
    readonly headingHits: number[];
    readonly bodyHits: number[];
    readonly weightedLen: number;
    readonly nameHoldsAllWords: boolean;
    readonly allWordsInPassage: boolean;
    readonly matchedWords: number;
    readonly headingHasSingleWord: boolean;
    readonly nameHasSingleWord: boolean;
    readonly inNameOrHeading: boolean;
    readonly contentHash: Uint8Array | null;
    readonly isFieldsFallback: boolean;
  }

  const entries: PassageEntry[] = [];
  const docFreq = new Array<number>(plan.slots.length).fill(0);

  for (const atom of candidates) {
    const nameEquals = atom.nameEqualsQuery || matchesNameEquality(atom.name, plan);
    const nameTokens = wordsOf(strip(atom.name));
    const nameHits = countSlotMatches(nameTokens, plan.slots);
    const nameHoldsAllWords = nameHits.every(c => c > 0);
    const nameHasSingleWord = plan.slots.length === 1 && nameHits[0]! > 0;
    const { passages: rawPassages, usedFieldsFallback } = extractCandidatePassages(atom);
    // Avoid double-counting date/from/state when properties-only fallback already carries them in `p.text`.
    const metaValues = isMarkdownAtomType(atom.type) && !usedFieldsFallback ? formatBodyMetaValues(atom.doc) : "";
    const metaTokens = metaValues.length > 0 ? wordsOf(strip(metaValues)) : [];
    const metaHits = metaTokens.length > 0 ? countSlotMatches(metaTokens, plan.slots) : null;

    if (rawPassages.length === 0) {
      if (nameEquals || nameHits.some(c => c > 0)) {
        const empty = new Array<number>(plan.slots.length).fill(0);
        for (let i = 0; i < plan.slots.length; i++) {
          if (nameHits[i]! > 0) docFreq[i]!++;
        }
        entries.push({
          atom,
          heading: "",
          text: "",
          startU16: 0,
          endU16: 0,
          nameEquals,
          nameHits,
          headingHits: empty,
          bodyHits: empty,
          weightedLen: Math.max(1, nameTokens.length * BM25_NAME_WEIGHT),
          nameHoldsAllWords,
          allWordsInPassage: false,
          matchedWords: nameHits.filter(c => c > 0).length,
          headingHasSingleWord: false,
          nameHasSingleWord,
          inNameOrHeading: nameHits.some(c => c > 0),
          contentHash: null,
          isFieldsFallback: false,
        });
      }
      continue;
    }

    for (const p of rawPassages) {
      const headingTokens = wordsOf(strip(p.heading));
      const bodyTokens = wordsOf(strip(p.text));
      const headingHits = countSlotMatches(headingTokens, plan.slots);
      const rawBodyHits = countSlotMatches(bodyTokens, plan.slots);
      const bodyHits = metaHits ? rawBodyHits.map((c, idx) => c + metaHits[idx]!) : rawBodyHits;
      let matchedAny = 0;
      let matchedInPassage = 0;
      for (let i = 0; i < plan.slots.length; i++) {
        const inPassage = headingHits[i]! > 0 || bodyHits[i]! > 0;
        if (inPassage) matchedInPassage++;
        if (inPassage || nameHits[i]! > 0) {
          matchedAny++;
          docFreq[i]!++;
        }
      }
      if (!nameEquals && matchedAny === 0) continue;
      entries.push({
        atom,
        heading: p.heading,
        text: p.text,
        startU16: p.startU16,
        endU16: p.endU16,
        nameEquals,
        nameHits,
        headingHits,
        bodyHits,
        weightedLen: Math.max(
          1,
          nameTokens.length * BM25_NAME_WEIGHT +
            headingTokens.length * BM25_HEADING_WEIGHT +
            (bodyTokens.length + metaTokens.length) * BM25_BODY_WEIGHT,
        ),
        nameHoldsAllWords,
        allWordsInPassage: matchedInPassage === plan.slots.length,
        matchedWords: matchedAny,
        headingHasSingleWord: plan.slots.length === 1 && headingHits[0]! > 0,
        nameHasSingleWord,
        inNameOrHeading: nameHits.some(c => c > 0) || headingHits.some(c => c > 0),
        contentHash: p.contentHash,
        isFieldsFallback: usedFieldsFallback,
      });
    }
  }

  if (entries.length === 0) return [];

  const totalDocs = entries.length;
  let totalLen = 0;
  for (const e of entries) totalLen += e.weightedLen;
  const avgLen = Math.max(1, totalLen / totalDocs);

  const idfs = docFreq.map(df => Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5)));

  const scored: QueryWordPassageHit[] = entries.map(e => {
    let bm25 = 0;
    for (let i = 0; i < plan.slots.length; i++) {
      const tf =
        e.nameHits[i]! * BM25_NAME_WEIGHT +
        e.headingHits[i]! * BM25_HEADING_WEIGHT +
        e.bodyHits[i]! * BM25_BODY_WEIGHT;
      if (tf <= 0) continue;
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (e.weightedLen / avgLen));
      bm25 += idfs[i]! * ((tf * (BM25_K1 + 1)) / denom);
    }

    let sure: "high" | "middling" | "low";
    if (e.nameEquals) {
      sure = "high";
    } else if (e.nameHoldsAllWords) {
      sure = "middling";
    } else if (plan.slots.length >= 2 && e.allWordsInPassage) {
      sure = "middling";
    } else if (plan.slots.length === 1 && (e.nameHasSingleWord || e.headingHasSingleWord)) {
      sure = "middling";
    } else {
      sure = "low";
    }

    return {
      id: e.atom.id,
      path: e.atom.path,
      name: e.atom.name,
      heading: e.heading,
      text: e.text,
      updated_at: e.atom.updated_at,
      startU16: e.startU16,
      endU16: e.endU16,
      score: null,
      bm25,
      sure,
      found_by: "words" as const,
      matchedWords: e.matchedWords,
      allWordsInPassage: e.allWordsInPassage,
      nameEqualsQuery: e.nameEquals,
      nameHoldsAllWords: e.nameHoldsAllWords,
      inNameOrHeading: e.inNameOrHeading,
      contentHash: e.contentHash,
      isFieldsFallback: e.isFieldsFallback,
    };
  });

  const sureRank = (s: "high" | "middling" | "low"): number => (s === "high" ? 2 : s === "middling" ? 1 : 0);
  scored.sort((a, b) => {
    if (a.nameEqualsQuery !== b.nameEqualsQuery) return a.nameEqualsQuery ? -1 : 1;
    const srDiff = sureRank(b.sure) - sureRank(a.sure);
    if (srDiff !== 0) return srDiff;
    if (b.bm25 !== a.bm25) return b.bm25 - a.bm25;
    if (a.updated_at < b.updated_at) return 1;
    if (a.updated_at > b.updated_at) return -1;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return a.startU16 - b.startU16;
  });

  const out: QueryWordPassageHit[] = [];
  const perAtom = new Map<Id, number>();
  for (const hit of scored) {
    const used = perAtom.get(hit.id) ?? 0;
    if (used >= maxPerAtom) continue;
    perAtom.set(hit.id, used + 1);
    out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}

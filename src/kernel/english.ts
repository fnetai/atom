// SR17: zero-dependency pure-TypeScript English word-form expansion (Porter2 / Snowball English).
// Runs strictly at query time against the existing raw word index (`atom_text`) — zero new tables,
// zero store format changes, zero effect on non-ASCII/accented words or code identifiers.

import { strip, wordsOf } from "./fold";

/** SR17: maximum whole-word English forms generated for one eligible query word. */
export const ENGLISH_FORMS_CAP = 24;

const VOWELS = new Set(["a", "e", "i", "o", "u", "y"]);
const DOUBLES = new Set(["bb", "dd", "ff", "gg", "mm", "nn", "pp", "rr", "tt"]);
const LI_ENDINGS = new Set(["c", "d", "e", "g", "h", "k", "m", "n", "r", "t"]);
const DOUBLEABLE_ENDINGS = new Set(["b", "d", "g", "m", "n", "p", "r", "t"]);

const EXCEPTIONS = new Map<string, string>([
  ["skis", "ski"],
  ["skies", "sky"],
  ["dying", "die"],
  ["lying", "lie"],
  ["tying", "tie"],
  ["idly", "idl"],
  ["gently", "gentl"],
  ["ugly", "ugli"],
  ["early", "earli"],
  ["only", "onli"],
  ["singly", "singl"],
  ["sky", "sky"],
  ["news", "news"],
  ["howe", "howe"],
  ["atlas", "atlas"],
  ["cosmos", "cosmos"],
  ["bias", "bias"],
  ["andes", "andes"],
]);

const EXCEPTIONS2 = new Set([
  "inning",
  "outing",
  "canning",
  "herring",
  "earring",
  "proceed",
  "exceed",
  "succeed",
]);

const STEP2: readonly [string, string][] = [
  ["ational", "ate"],
  ["fulness", "ful"],
  ["iveness", "ive"],
  ["ization", "ize"],
  ["ousness", "ous"],
  ["biliti", "ble"],
  ["lessli", "less"],
  ["tional", "tion"],
  ["alism", "al"],
  ["aliti", "al"],
  ["ation", "ate"],
  ["entli", "ent"],
  ["fulli", "ful"],
  ["iviti", "ive"],
  ["ousli", "ous"],
  ["abli", "able"],
  ["alli", "al"],
  ["anci", "ance"],
  ["ator", "ate"],
  ["enci", "ence"],
  ["izer", "ize"],
  ["bli", "ble"],
  ["ogi", "og"],
  ["li", ""],
];

const STEP3: readonly [string, string][] = [
  ["ational", "ate"],
  ["tional", "tion"],
  ["alize", "al"],
  ["icate", "ic"],
  ["iciti", "ic"],
  ["ative", ""],
  ["ical", "ic"],
  ["ness", ""],
  ["ful", ""],
];

const STEP4: readonly string[] = [
  "ement",
  "ance",
  "ence",
  "able",
  "ible",
  "ment",
  "ant",
  "ent",
  "ism",
  "ate",
  "iti",
  "ous",
  "ive",
  "ize",
  "ion",
  "al",
  "er",
  "ic",
];

// Derivations applied only after every typed-word plain inflection has been added.
const DERIVATION_SUFFIXES = [
  "ment",
  "ments",
  "ion",
  "ions",
  "ation",
  "ations",
  "able",
  "ly",
  "ness",
  "ful",
  "ive",
] as const;

const IZATION_PATTERN = /(?:iz(?:e|es|ed|ing|er|ers|ation|ations)|is(?:e|es|ed|ing|er|ers|ation|ations))$/;
const OUTER_PUNCT = /^[,;:!?"'()[\]{}]+|[,;:!?"'()[\]{}]+$/g;
const ASCII_ALPHA_4_64 = /^[a-zA-Z]{4,64}$/;

const isVowel = (w: string, i: number): boolean => VOWELS.has(w[i]!);
const isVowelChar = (ch: string): boolean => VOWELS.has(ch);
const hasVowel = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (isVowel(s, i)) return true;
  return false;
};

function isShortSyllable(w: string, i: number): boolean {
  if (i === 1 && w.length >= 2) return isVowel(w, 0) && !isVowel(w, 1);
  if (i < 2 || i >= w.length) return false;
  return !isVowel(w, i - 2) && isVowel(w, i - 1) && !isVowel(w, i) && w[i] !== "w" && w[i] !== "x" && w[i] !== "Y";
}

/** Pure-TS Porter2 (Snowball English) stemmer. */
export function porter2Stem(raw: string): string {
  let w = raw.toLowerCase();
  if (w.length <= 2) return w;
  if (EXCEPTIONS.has(w)) return EXCEPTIONS.get(w)!;

  let buf = "";
  for (let i = 0; i < w.length; i++) {
    buf += w[i] === "y" && (i === 0 || isVowel(w, i - 1)) ? "Y" : w[i];
  }
  w = buf;

  let r1 = w.length;
  let r2 = w.length;
  if (w.startsWith("gener") || w.startsWith("arsen")) r1 = 5;
  else if (w.startsWith("commun")) r1 = 6;
  else {
    for (let i = 1; i < w.length; i++) {
      if (!isVowel(w, i) && isVowel(w, i - 1)) {
        r1 = i + 1;
        break;
      }
    }
  }
  for (let i = r1 + 1; i < w.length; i++) {
    if (!isVowel(w, i) && isVowel(w, i - 1)) {
      r2 = i + 1;
      break;
    }
  }

  // Step 1a
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ied") || w.endsWith("ies")) w = w.slice(0, -3).length > 1 ? w.slice(0, -2) : w.slice(0, -1);
  else if (w.endsWith("us") || w.endsWith("ss")) {
    // keep as-is
  } else if (w.endsWith("s") && hasVowel(w.slice(0, -2))) w = w.slice(0, -1);

  if (EXCEPTIONS2.has(w)) return w.replaceAll("Y", "y");

  // Step 1b
  let check1b = false;
  for (const suf of ["eedly", "eed"] as const) {
    if (w.endsWith(suf)) {
      if (w.length - suf.length >= r1) w = w.slice(0, -suf.length) + "ee";
      check1b = false;
      break;
    }
  }
  if (!w.endsWith("eed") && !w.endsWith("eedly")) {
    for (const suf of ["ingly", "edly", "ing", "ed"] as const) {
      if (w.endsWith(suf)) {
        const stem = w.slice(0, -suf.length);
        if (hasVowel(stem)) {
          w = stem;
          check1b = true;
        }
        break;
      }
    }
  }
  if (check1b) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e";
    else if (w.length >= 2 && DOUBLES.has(w.slice(-2))) w = w.slice(0, -1);
    else if (w.length <= r1 && isShortSyllable(w, w.length - 1)) w += "e";
  }

  // Step 1c
  if (w.length > 2 && (w.endsWith("y") || w.endsWith("Y")) && !isVowel(w, w.length - 2)) {
    w = w.slice(0, -1) + "i";
  }

  // Step 2
  for (const [suf, rep] of STEP2) {
    if (w.endsWith(suf)) {
      const base = w.length - suf.length;
      if (base >= r1) {
        if (suf === "ogi") {
          if (base > 0 && w[base - 1] === "l") w = w.slice(0, -1);
        } else if (suf === "li") {
          if (base > 0 && LI_ENDINGS.has(w[base - 1]!)) w = w.slice(0, -2);
        } else {
          w = w.slice(0, base) + rep;
        }
      }
      break;
    }
  }

  // Step 3
  for (const [suf, rep] of STEP3) {
    if (w.endsWith(suf)) {
      const base = w.length - suf.length;
      if (base >= r1) {
        if (suf === "ative") {
          if (base >= r2) w = w.slice(0, base);
        } else {
          w = w.slice(0, base) + rep;
        }
      }
      break;
    }
  }

  // Step 4
  for (const suf of STEP4) {
    if (w.endsWith(suf)) {
      const base = w.length - suf.length;
      if (base >= r2) {
        if (suf === "ion") {
          if (base > 0 && (w[base - 1] === "s" || w[base - 1] === "t")) w = w.slice(0, base);
        } else {
          w = w.slice(0, base);
        }
      }
      break;
    }
  }

  // Step 5
  if (w.endsWith("e")) {
    const base = w.length - 1;
    if (base >= r2 || (base >= r1 && !isShortSyllable(w, base - 1))) w = w.slice(0, base);
  } else if (w.endsWith("ll") && w.length - 1 >= r2) {
    w = w.slice(0, -1);
  }

  return w.replaceAll("Y", "y");
}

/**
 * SR17: true when a raw query token counts as an English word eligible for form expansion:
 * pure ASCII letters, 4 to 64 characters long, and not an identifier (`camelCase`, `SCREAMING_SNAKE`,
 * `snake_case`, digits, dots, slashes, or accented/non-ASCII letters).
 */
export function isEnglishWordEligible(rawToken: string): boolean {
  if (!ASCII_ALPHA_4_64.test(rawToken)) return false;
  return !/[A-Z]/.test(rawToken.slice(1));
}

function endsWithConsonantY(w: string): boolean {
  return w.length >= 2 && w.endsWith("y") && !isVowelChar(w[w.length - 2]!);
}

function endsWithSibilant(w: string): boolean {
  return w.endsWith("s") || w.endsWith("sh") || w.endsWith("ch") || w.endsWith("x") || w.endsWith("z");
}

const UNSTRESSED_NO_DOUBLE_RE = /(?:offer|suffer|buffer|differ|budget|target|limit|profit|ticket|pocket|bucket|market|widget|gadget|rocket|socket|visit|edit|audit|credit|merit|orbit|unit|exit|benefit|bracket|packet|blanket|carpet|helmet|jacket|magnet|wallet|rabbit)$/;
const STRESSED_FINAL_DOUBLE_RE = /^(?:commit|submit|permit|admit|omit|emit|transmit|remit|refer|prefer|defer|infer|confer|transfer|occur|concur|recur|compel|expel|repel|propel|control|patrol|regret|forget|reset|preset|offset|inset|upset|begin|equip|format|reformat|program|reprogram|debug|replan|remap|rescan|unwrap|unzip|cancel|label|model|travel|signal|channel|tunnel|total|level|marvel|quarrel|barrel|funnel|spiral|rival|pencil|jewel|dial|fuel)$/;
const ENCE_ANCE_BASE_RE = /(?:ence|ance)$/;

function countVowelRuns(w: string): number {
  let runs = 0;
  let inVowel = false;
  for (let i = 0; i < w.length; i++) {
    const v = isVowelChar(w[i]!);
    if (v && !inVowel) runs += 1;
    inVowel = v;
  }
  return runs;
}

function canDoubleEnding(w: string): boolean {
  if (w.length < 3) return false;
  const last = w[w.length - 1]!;
  const prev = w[w.length - 2]!;
  const prev2 = w[w.length - 3]!;
  if (STRESSED_FINAL_DOUBLE_RE.test(w)) return true;
  if (last === "l") {
    // British/American single `-l` endings (`cancel`/`label`/`model`/`travel`/`control`), excluding `-al`/`-ol` unstressed nouns.
    return isVowelChar(prev) && !isVowelChar(prev2) && !w.endsWith("al") && !w.endsWith("ol");
  }
  if (!DOUBLEABLE_ENDINGS.has(last) || !isVowelChar(prev) || isVowelChar(prev2)) return false;
  if (UNSTRESSED_NO_DOUBLE_RE.test(w)) return false;
  return w.length <= 4 && countVowelRuns(w) === 1;
}

/** Undoes plain English inflections from `lower` while always keeping `lower` itself first. */
function typedWordBases(lower: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string): void => {
    if (s.length >= 2 && s.length <= 64 && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };

  add(lower);

  if (lower.endsWith("ies") && lower.length > 4) {
    add(`${lower.slice(0, -3)}y`);
  }
  if (lower.endsWith("ied") && lower.length > 4) {
    add(`${lower.slice(0, -3)}y`);
  }
  if (lower.endsWith("es") && lower.length > 4) {
    add(lower.slice(0, -2));
    add(lower.slice(0, -1));
  }
  if (lower.endsWith("s") && lower.length > 4 && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is")) {
    add(lower.slice(0, -1));
  }
  if (lower.endsWith("ed") && lower.length > 4) {
    const base = lower.slice(0, -2);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2] && !isVowelChar(base[base.length - 1]!)) {
      add(base.slice(0, -1));
    }
    add(base);
    add(`${base}e`);
  }
  if (lower.endsWith("ying") && lower.length >= 5) {
    add(`${lower.slice(0, -4)}ie`);
  }
  if (lower.endsWith("ing") && lower.length > 5) {
    const base = lower.slice(0, -3);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2] && !isVowelChar(base[base.length - 1]!)) {
      add(base.slice(0, -1));
      // Avoid inserting raw doubled CVC bases like `"runn"` (would emit `"runned"`), while keeping `"ll"`/`"ss"`/`"zz"`.
      const last = base[base.length - 1];
      if (last === "l" || last === "s" || last === "z") add(base);
    } else {
      add(base);
      add(`${base}e`);
    }
  }
  if (lower.endsWith("iers") && lower.length > 5) {
    add(`${lower.slice(0, -4)}y`);
  }
  if (lower.endsWith("ier") && lower.length > 4) {
    add(`${lower.slice(0, -3)}y`);
  }
  if (lower.endsWith("ers") && lower.length > 5) {
    const base = lower.slice(0, -3);
    add(base);
    add(`${base}e`);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2] && !isVowelChar(base[base.length - 1]!)) {
      add(base.slice(0, -1));
    }
  }
  if (lower.endsWith("er") && lower.length > 4) {
    const base = lower.slice(0, -2);
    add(base);
    add(`${base}e`);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2] && !isVowelChar(base[base.length - 1]!)) {
      add(base.slice(0, -1));
    }
  }
  if (lower.endsWith("rs") && lower.length > 4) {
    add(lower.slice(0, -2));
  }
  if (lower.endsWith("r") && lower.length > 4 && lower.endsWith("er") === false) {
    add(lower.slice(0, -1));
  }

  return out;
}

/** Emits only well-formed English plain inflections for one base word. */
function emitPlainInflections(b: string, isTyped: boolean, tryAdd: (cand: string) => void): void {
  tryAdd(b);
  if (b.endsWith("ie") && b.length === 3) {
    tryAdd(`${b}s`);
    tryAdd(`${b}d`);
    tryAdd(`${b.slice(0, -2)}ying`);
    return;
  }
  if (b.endsWith("ee")) {
    tryAdd(`${b}s`);
    tryAdd(`${b}d`);
    tryAdd(`${b}ing`);
    tryAdd(`${b}r`);
    tryAdd(`${b}rs`);
    return;
  }
  if (b.endsWith("ue")) {
    tryAdd(`${b}s`);
    tryAdd(`${b}d`);
    tryAdd(`${b.slice(0, -1)}ing`);
    tryAdd(`${b}ing`);
    tryAdd(`${b}r`);
    tryAdd(`${b}rs`);
    return;
  }
  if (b.endsWith("e")) {
    tryAdd(`${b}s`);
    tryAdd(`${b}d`);
    tryAdd(`${b.slice(0, -1)}ing`);
    tryAdd(`${b}r`);
    tryAdd(`${b}rs`);
    return;
  }
  if (endsWithConsonantY(b)) {
    const root = b.slice(0, -1);
    tryAdd(`${root}ies`);
    tryAdd(`${root}ied`);
    tryAdd(`${b}ing`);
    tryAdd(`${root}ier`);
    tryAdd(`${root}iers`);
    return;
  }
  if (endsWithSibilant(b)) {
    tryAdd(`${b}es`);
    tryAdd(`${b}ed`);
    tryAdd(`${b}ing`);
    tryAdd(`${b}er`);
    tryAdd(`${b}ers`);
    return;
  }
  if (b.endsWith("o")) {
    tryAdd(`${b}s`);
    tryAdd(`${b}es`);
    tryAdd(`${b}ed`);
    tryAdd(`${b}ing`);
    tryAdd(`${b}er`);
    tryAdd(`${b}ers`);
    return;
  }
  if (b.endsWith("ed")) return;
  if (b.endsWith("ing")) {
    // Allow noun `-ing` plurals (`meeting` -> `meetings`, `building` -> `buildings`) when typed.
    if (isTyped) tryAdd(`${b}s`);
    return;
  }
  tryAdd(`${b}s`);
  tryAdd(`${b}ed`);
  tryAdd(`${b}ing`);
  tryAdd(`${b}er`);
  tryAdd(`${b}ers`);
}

/** Emits doubled-consonant `-ed`/`-ing`/`-er`/`-ers` inflections only where English doubles (incl. British `-l`). */
function emitDoubledInflections(b: string, tryAdd: (cand: string) => void): void {
  if (!canDoubleEnding(b)) return;
  const d = `${b}${b[b.length - 1]!}`;
  tryAdd(`${d}ed`);
  tryAdd(`${d}ing`);
  tryAdd(`${d}er`);
  tryAdd(`${d}ers`);
}

/**
 * SR17: generates up to `ENGLISH_FORMS_CAP` (24) regular English word forms whose own Porter2 stem
 * matches `porter2Stem(rawWord)`. Builds bases from the typed word first (undoing plain inflections
 * and keeping the typed word itself), emits well-formed plain inflections (and doubled consonants
 * only where English doubles, including British/American `-l`), then stem bases and derivations
 * (`-ization`/`-izations` only for `-ize`/`-ise`/`-ization` words). Returns `null` when fewer than
 * 2 forms exist.
 */
export function englishFormsOf(rawWord: string): { stem: string; forms: string[] } | null {
  if (!isEnglishWordEligible(rawWord)) return null;
  const lower = rawWord.toLowerCase();
  const stem = porter2Stem(lower);
  if (stem.length < 2) return null;

  const isIzWord = IZATION_PATTERN.test(lower);
  const wordBases = typedWordBases(lower);
  const wordBaseSet = new Set(wordBases);

  const stemBases: string[] = [];
  const addStemBase = (b: string): void => {
    if (b.length >= 2 && b.length <= 64 && !wordBaseSet.has(b) && !stemBases.includes(b)) {
      stemBases.push(b);
    }
  };
  addStemBase(stem);
  if (!stem.endsWith("e") && !stem.endsWith("i") && !stem.endsWith("y") && stem !== lower) {
    addStemBase(`${stem}e`);
  } else if (stem.endsWith("e") && stem.length >= 3) {
    addStemBase(stem.slice(0, -1));
  }
  if (stem.endsWith("i") && stem.length >= 3) {
    const pre = stem.slice(0, -1);
    addStemBase(`${pre}y`);
    addStemBase(`${pre}ie`);
  }
  if (stem.endsWith("ie") && stem.length === 3) {
    addStemBase(`${stem.slice(0, -2)}y`);
  }
  if (isIzWord && !stem.endsWith("e") && !stem.endsWith("i") && !stem.endsWith("is") && stem.length >= 4) {
    addStemBase(`${stem}ize`);
    addStemBase(`${stem}ise`);
    addStemBase(`${stem}iz`);
    addStemBase(`${stem}is`);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const tryAddForce = (cand: string): void => {
    if (seen.has(cand) || out.length >= ENGLISH_FORMS_CAP) return;
    if (cand.length < 2 || cand.length > 64) return;
    seen.add(cand);
    out.push(cand);
  };
  const tryAdd = (cand: string): void => {
    if (seen.has(cand) || out.length >= ENGLISH_FORMS_CAP) return;
    if (cand.length < 2 || cand.length > 64) return;
    if (porter2Stem(cand) === stem) {
      seen.add(cand);
      out.push(cand);
    }
  };

  // Always keep the typed word itself at index 0 (so last-word prefix applies strictly to it).
  tryAdd(lower);

  // Tier 1: plain inflections from typed-word bases first (e.g. validate -> validates/validated/validating).
  // For `-ence`/`-ance` bases (where Porter2 Step 4 disagrees between `reference` -> `refer` and
  // `referenced` -> `referenc`), emit the exact 4 plain inflections directly so they stay connected.
  for (const b of wordBases) {
    if (b.length >= 6 && ENCE_ANCE_BASE_RE.test(b)) {
      const forms4 = [b, `${b}s`, `${b}d`, `${b.slice(0, -1)}ing`];
      if (forms4.includes(lower)) {
        for (const f of forms4) tryAddForce(f);
      }
    }
    emitPlainInflections(b, b === lower, tryAdd);
  }
  // Tier 1b: doubled-consonant inflections from typed-word bases (incl. British/American -l).
  for (const b of wordBases) {
    emitDoubledInflections(b, tryAdd);
  }

  // Tier 2: plain inflections from stem bases (covers noun<->verb forms like sanitization -> sanitize).
  for (const b of stemBases) {
    emitPlainInflections(b, false, tryAdd);
  }
  for (const b of stemBases) {
    emitDoubledInflections(b, tryAdd);
  }

  // Tier 3: common derivations (typed-word bases first, then stem bases).
  const allBases = [...wordBases, ...stemBases];
  const derivs = isIzWord && !stem.endsWith("is") ? [...DERIVATION_SUFFIXES, "ization", "izations"] : DERIVATION_SUFFIXES;
  for (const suf of derivs) {
    for (const b of allBases) {
      const root = b.endsWith("e") ? b.slice(0, -1) : b;
      tryAdd(root + suf);
    }
  }

  return out.length > 1 ? { stem, forms: out } : null;
}

export interface EnglishFormSlot {
  exact: string;
  stem: string | null;
  forms: string[];
  formsSet: ReadonlySet<string> | null;
  isPrefix: boolean;
}

export interface EnglishFormPlan {
  slots: EnglishFormSlot[];
}

/**
 * SR7: closed list of English function words dropped from text matching when at least one
 * non-function word remains. Negation and direction particles (`not`, `no`, `never`, `out`, `up`,
 * `off`, `down`, `over`, `under`, `all`, `one`, `none`) and ambiguous short words (`may`, `it`,
 * `us`, `will`) are intentionally kept.
 */
export const ENGLISH_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the",
  "of", "to", "in", "on", "at", "by", "for", "with", "from", "into", "about", "as", "than", "then",
  "and", "or", "but", "if", "so", "when", "while", "where", "because", "that", "which", "who", "whom", "whose", "what", "how", "why",
  "i", "me", "my", "mine", "you", "your", "yours", "he", "him", "his", "she", "her", "hers", "its", "we", "our", "ours", "they", "them", "their", "theirs",
  "this", "these", "those",
  "am", "is", "are", "was", "were", "be", "been", "being",
  "do", "does", "did", "have", "has", "had",
  "would", "can", "could", "should", "might", "must", "shall",
]);

/**
 * SR7: drops English function words when at least one other word remains, then keeps at most
 * `maxWords` words. If only function words were typed (e.g. `"to be"`), all words stay.
 */
export function reduceSearchWords(
  words: readonly string[],
  maxWords = 8,
): { words: string[]; droppedFunctionWords: boolean } {
  const kept = words.filter(w => !ENGLISH_FUNCTION_WORDS.has(w));
  if (kept.length > 0 && kept.length < words.length) {
    return { words: kept.slice(0, maxWords), droppedFunctionWords: true };
  }
  return { words: words.slice(0, maxWords), droppedFunctionWords: false };
}

/**
 * SR17: builds an English word-form query plan mapping each normalized `qWords[k]` to its raw
 * token from `rawQ`. Non-ASCII tokens, identifiers (`camelCase`, `snake_case`, `SCREAMING_SNAKE`),
 * and words under 4 letters stay strictly exact (`formsSet: null`). Returns `null` when zero slots
 * expand.
 */
export function englishFormQueryPlan(rawQ: string, qWords: readonly string[]): EnglishFormPlan | null {
  if (qWords.length === 0) return null;
  const rawTokens = rawQ
    .trim()
    .split(/\s+/)
    .map(tok => tok.replace(OUTER_PUNCT, ""))
    .filter(tok => tok.length > 0);

  // Align each raw token's extracted SR5 word(s) with `qWords` in order.
  const rawByIndex: (string | null)[] = new Array<string | null>(qWords.length).fill(null);
  let cursor = 0;
  for (const rawTok of rawTokens) {
    const parts = wordsOf(strip(rawTok));
    if (parts.length === 1 && cursor < qWords.length && parts[0] === qWords[cursor]) {
      rawByIndex[cursor] = rawTok;
      cursor += 1;
    } else {
      for (const p of parts) {
        if (cursor < qWords.length && p === qWords[cursor]) cursor += 1;
      }
    }
  }

  let anyExpanded = false;
  const slots: EnglishFormSlot[] = qWords.map((word, k) => {
    const isPrefix = k === qWords.length - 1 && [...word].length >= 3;
    const rawTok = rawByIndex[k];
    if (rawTok !== null && rawTok !== undefined) {
      const expanded = englishFormsOf(rawTok);
      if (expanded !== null) {
        anyExpanded = true;
        return {
          exact: word,
          stem: expanded.stem,
          forms: expanded.forms,
          formsSet: new Set(expanded.forms),
          isPrefix,
        };
      }
    }
    return { exact: word, stem: null, forms: [word], formsSet: null, isPrefix };
  });

  return anyExpanded ? { slots } : null;
}

/** SR17: SQLite FTS5 MATCH query using whole-word `OR` groups joined by explicit `AND` (FTS5 requires `AND` around parenthesized groups; last-word prefix applies only to the typed exact word). */
export function ftsFormsQueryOf(plan: EnglishFormPlan): string {
  return plan.slots
    .map(slot => {
      if (slot.formsSet !== null) {
        return `(${slot.forms
          .map((f, idx) => {
            const quoted = `"${f.replaceAll('"', '""')}"`;
            return idx === 0 && slot.isPrefix ? `${quoted}*` : quoted;
          })
          .join(" OR ")})`;
      }
      const quoted = `"${slot.exact.replaceAll('"', '""')}"`;
      return slot.isPrefix ? `${quoted}*` : quoted;
    })
    .join(" AND ");
}

/** SR17: SQLite FTS5 MATCH query matching English word forms while excluding hits that already match all exact words. */
export function ftsFormsOnlyQueryOf(plan: EnglishFormPlan, exactFtsQuery: string): string {
  return `(${ftsFormsQueryOf(plan)}) NOT (${exactFtsQuery})`;
}

/** SR17, CL4: PostgreSQL `tsquery` literal using whole-word `|` groups for expanded English slots (last-word prefix applies only to the typed exact word). */
export function pgTsFormsQueryOf(plan: EnglishFormPlan): string {
  const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("'", "''");
  return plan.slots
    .map(slot => {
      if (slot.formsSet !== null) {
        return `(${slot.forms
          .map((f, idx) => `'${esc(f)}'${idx === 0 && slot.isPrefix ? ":*" : ""}`)
          .join(" | ")})`;
      }
      return `'${esc(slot.exact)}'${slot.isPrefix ? ":*" : ""}`;
    })
    .join(" & ");
}

/** SR17, SR6: SQLite FTS5 expression for one query word (expanded whole-word OR group when eligible, last-word prefix only on the typed word). */
export function ftsSlotQueryOf(word: string, isPrefix: boolean, slot?: EnglishFormSlot | null): string {
  if (slot && slot.formsSet !== null) {
    return `(${slot.forms
      .map((f, idx) => {
        const quoted = `"${f.replaceAll('"', '""')}"`;
        return idx === 0 && slot.isPrefix ? `${quoted}*` : quoted;
      })
      .join(" OR ")})`;
  }
  const quoted = `"${word.replaceAll('"', '""')}"`;
  return isPrefix ? `${quoted}*` : quoted;
}

/** SR17, CL4, SR6: PostgreSQL `tsquery` expression for one query word (expanded whole-word `|` group when eligible, last-word prefix only on the typed word). */
export function pgTsSlotQueryOf(word: string, isPrefix: boolean, slot?: EnglishFormSlot | null): string {
  const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("'", "''");
  if (slot && slot.formsSet !== null) {
    return `(${slot.forms
      .map((f, idx) => `'${esc(f)}'${idx === 0 && slot.isPrefix ? ":*" : ""}`)
      .join(" | ")})`;
  }
  return `'${esc(word)}'${isPrefix ? ":*" : ""}`;
}

/** SR17, CL4: PostgreSQL `tsquery` literal matching English word forms while excluding hits that already match all exact words. */
export function pgTsFormsOnlyQueryOf(plan: EnglishFormPlan, exactTsQuery: string): string {
  return `(${pgTsFormsQueryOf(plan)}) & !(${exactTsQuery})`;
}

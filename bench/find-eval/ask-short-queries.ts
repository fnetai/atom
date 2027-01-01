// Single source of truth for the blind 150-package npm README evaluation manifest,
// 60-question benchmark, and 20 short `ask` questions (`words` + `forms`).
// The 150 README texts stay out of the repository and are re-fetchable from the npm
// registry by `name`, `version`, and `sha256` recorded in `blind-corpus.json`.

import blindCorpusJson from "./blind-corpus.json";
import blindQuestionsJson from "./blind-questions.json";

export type BlindQueryKind = "words" | "forms" | "typo" | "partial" | "name" | "meaning";
export type AskShortQueryKind = "words" | "forms";

export interface BlindCorpusEntry {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BlindEvalQuery {
  readonly id: string;
  readonly num: number;
  readonly kind: BlindQueryKind;
  readonly q: string;
  readonly want: readonly string[];
  readonly why: string;
}

export interface AskShortQuery {
  readonly id: string;
  readonly kind: AskShortQueryKind;
  readonly q: string;
  readonly want: readonly string[];
}

interface RawBlindQuestion {
  readonly id: number;
  readonly kind: BlindQueryKind;
  readonly q: string;
  readonly expect: readonly string[];
  readonly why: string;
}

export const BLIND_CORPUS: readonly BlindCorpusEntry[] = blindCorpusJson as readonly BlindCorpusEntry[];

export const BLIND_QUESTIONS: readonly BlindEvalQuery[] = (blindQuestionsJson as readonly RawBlindQuestion[]).map(
  entry => ({
    id: `bl-${String(entry.id).padStart(2, "0")}`,
    num: entry.id,
    kind: entry.kind,
    q: entry.q,
    want: entry.expect,
    why: entry.why,
  }),
);

/** The 20 short `ask` evaluation questions (`words` and `forms`), matching `docs-queries.ts` shape. */
export const ASK_SHORT_QUERIES: readonly AskShortQuery[] = BLIND_QUESTIONS.filter(
  (entry): entry is BlindEvalQuery & { readonly kind: AskShortQueryKind } =>
    entry.kind === "words" || entry.kind === "forms",
).map(({ id, kind, q, want }) => ({ id, kind, q, want }));

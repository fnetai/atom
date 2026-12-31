// Part 1 (#235): types for the English-first Find evaluation harness and privacy gate.

import type { JsonObject, SearchIn } from "../../contract/model";

export type EvalSlice =
  | "exact"
  | "prefix"
  | "substring"
  | "typo"
  | "stemming"
  | "paraphrase"
  | "code"
  | "scoped"
  | "graph"
  | "files"
  | "ranking"
  | "typo_holdout"
  | "stemming_holdout"
  | "multilingual";

/** Blocking English-first slices evaluated by every Find PR. */
export const PRIMARY_SLICES: readonly EvalSlice[] = [
  "exact",
  "prefix",
  "substring",
  "typo",
  "stemming",
  "paraphrase",
  "code",
  "scoped",
  "graph",
  "files",
  "ranking",
];

/** Frozen holdout slices reported separately without altering `overall_english` baseline sums. */
export const HOLDOUT_SLICES: readonly EvalSlice[] = ["typo_holdout", "stemming_holdout"];

/** Non-blocking regression slice ("do not make existing behavior worse"). */
export const NON_BLOCKING_SLICES: readonly EvalSlice[] = ["multilingual"];

export type AtomLang = "en" | "tr" | "fr" | "de" | "el" | "ru";
export type AtomKind =
  | "eval.note"
  | "eval.doc"
  | "eval.code"
  | "atom.file.markdown"
  | "atom.file.text"
  | "atom.file.json"
  | "atom.file.yaml";

export type AtomVisibility = "visible" | "hidden_rbac" | "hidden_parent" | "secret_folder";

export interface CorpusAtomSpec {
  /** Stable synthetic key used to map query relevance back to created atom IDs. */
  slug: string;
  /** Folder segments relative to the evaluation root (unused for secret/system placements). */
  folder: readonly string[];
  /** Atom name (`doc.name`). */
  name: string;
  /** Synthetic evaluation type (`eval.note`, `eval.doc`, `eval.code`, or `atom.file.{markdown,text,json,yaml}`). */
  type: AtomKind;
  lang: AtomLang;
  visibility: AtomVisibility;
  /** For `secret_folder`, the URN of the folder in `SECRET_FOLDERS`. */
  secretUrn?: string;
  /** For `secret_folder`, exact allowed child type name under that folder's type validation. */
  childType?: string;
  /** Searchable text fields (SR4 `search: true`). */
  summary?: string;
  body?: string;
  tags?: readonly string[];
  headings?: readonly string[];
  code?: string;
  symbols?: readonly string[];
  format?: string;
  /** Non-searchable relation metadata reserved for Part 3 (`atom_edge` / `FL17`). */
  links?: readonly string[];
  /** For `atom.file*` atoms (FL5–FL9): raw UTF-8 file text, MIME type, and parsed Markdown frontmatter fields. */
  fileText?: string;
  contentType?: string;
  fields?: JsonObject;
  /** Optional 2 ms sleep before insertion so paired recency-tie atoms get strictly distinct `updated_at` timestamps. */
  timestampGapBefore?: boolean;
}

export interface EvalQuerySpec {
  id: string;
  slice: EvalSlice;
  q: string;
  in: SearchIn;
  /** Optional folder slug (relative path joined by `/`) evaluated via SR13 `first_in` (and future subtree filters). */
  under?: string;
  /** Optional seed atom slug for future graph/related evaluation. */
  seedSlug?: string;
  /** Graded relevance: `2` = primary target, `1` = secondary relevant atom. */
  relevance: Record<string, 1 | 2>;
  /** `true` for primary English slices; `false` for non-blocking multilingual smoke checks. */
  blocking: boolean;
  /** `true` for queries held out from tuning on frozen slices (e.g. `ranking`). */
  holdout?: boolean;
}

export interface CanaryProbe {
  id: string;
  kind: "hidden_rbac" | "hidden_parent" | "secret_folder" | "governed_secret" | "sign_in_settings" | "draft" | "bin";
  q: string;
  canary: string;
  /** Also assert zero hits for `root` admin (true for `SECRET_FOLDERS`, `draft`, and `bin`). */
  checkAsAdmin?: boolean;
  /** Evaluate with the agent/MCP `settings/sign-in` ban predicate (`MC8`). */
  asAgent?: boolean;
}

export interface OracleProbe {
  id: string;
  q: string;
  in: SearchIn;
  expectedVisibleSlug: string;
}

export interface QueryOutcome {
  id: string;
  slice: EvalSlice;
  blocking: boolean;
  holdout?: boolean;
  q: string;
  latencyMs: number;
  returnedCount: number;
  more: boolean;
  recall5: number;
  recall10: number;
  mrr10: number;
  ndcg10: number;
  topSlugs: string[];
}

export interface SliceMetrics {
  slice: EvalSlice | "overall_english" | "overall_multilingual" | "first_in" | "ranking_dev" | "ranking_holdout";
  blocking: boolean;
  queries: number;
  recall5: number;
  recall10: number;
  mrr10: number;
  ndcg10: number;
  p50Ms: number;
  p99Ms: number;
}

export interface PrivacyCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PrivacyGateReport {
  ok: boolean;
  checks: PrivacyCheckResult[];
}

export interface ScaleMetrics {
  atoms: number;
  dbMiB: number | null;
  insertAtomsPerSec: number;
  rebuildMs: number | null;
  p50Ms: number;
  p99Ms: number;
  placeScopedP50Ms: number;
  placeScopedP99Ms: number;
  queriesRun: number;
}

export interface DocsEvalSummary {
  overall: {
    queries: number;
    recall1: number;
    recall3: number;
    recall5: number;
    recall10: number;
    mrr10: number;
    ndcg10: number;
  };
  byKind: Array<{
    kind: string;
    queries: number;
    recall1: number;
    recall3: number;
    recall5: number;
    recall10: number;
    mrr10: number;
  }>;
  outcomes: Array<{
    id: string;
    kind: string;
    q: string;
    rank: number | null;
    topPaths: string[];
  }>;
}

export interface EvalReport {
  backend: "sqlite" | "postgres";
  format: number;
  bunVersion: string;
  platform: string;
  arch: string;
  timestamp: string;
  corpus: {
    englishVisible: number;
    multilingualVisible: number;
    hidden: number;
    oracleHidden: number;
    drafts: number;
    binned: number;
    totalCreated: number;
  };
  english: {
    overall: SliceMetrics;
    slices: SliceMetrics[];
  };
  /** SR13: `scoped` queries evaluated through the two-part `first_in` (`{ under }` + `{ outside }`) flow. */
  firstIn: SliceMetrics;
  /** SR16: frozen `ranking` slice split into 2/3 dev and 1/3 holdout reported separately. */
  rankingDev: SliceMetrics;
  rankingHoldout: SliceMetrics;
  typoHoldout: SliceMetrics;
  stemmingHoldout: SliceMetrics;
  multilingual: SliceMetrics;
  /** Part F1 (#236): seen 50-query slice over the frozen front-matter-stripped `.justai` Markdown snapshot at `1d62f6a7`. */
  docs: DocsEvalSummary;
  privacy: PrivacyGateReport;
  scale: ScaleMetrics | null;
  outcomes: QueryOutcome[];
}

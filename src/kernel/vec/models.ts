// SM3, SM9, SM11: known embedding model table (prefixes, dimensions, and calibrated `sure`
// thresholds). Only models measured on our own blind evaluation carry `calibrated: true`;
// unknown or unmeasured models stay `calibrated: false` so callers cap `sure` at `middling`.
// Non-OSI / non-commercial models (e.g. `cc-by-nc-4.0`) are never listed or bundled;
// unmeasured OSI models (such as Apache-2.0 EmbeddingGemma 2) stay unlisted until threshold-calibrated.

export type SureLevel = "high" | "middling" | "low";

export interface ModelSpec {
  readonly id: string;
  readonly dim: number;
  readonly queryPrefix: string;
  readonly docPrefix: string;
  readonly calibrated: boolean;
  readonly sureHigh: number | null;
  readonly sureMid: number | null;
  readonly sureMarginFloor: number | null;
  readonly sureMarginGap: number | null;
  readonly doorMid: number | null;
  readonly doorSpread: number | null;
  readonly license: "Apache-2.0" | "MIT";
}

/** Fixed ASCII probe sentence used for `SM9` `probe_vec` cosine weight-drift checks. */
export const PROBE_SENTENCE = "Atom keeps notes, links, and files under one roof for private search.";

/** Official retrieval query instruction for `qwen3-embedding:0.6b` (documents take empty prefix). */
export const QWEN3_QUERY_PREFIX =
  "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";

/** Calibrated and known permissive-license embedding models. */
export const KNOWN_MODELS: Readonly<Record<string, ModelSpec>> = {
  "qwen3-embedding:0.6b": {
    id: "qwen3-embedding:0.6b",
    dim: 1024,
    queryPrefix: QWEN3_QUERY_PREFIX,
    docPrefix: "",
    // Measured across 3 blind lists (150 docs each): ~8% of best wrong docs reached 0.60 (high)
    // and ~14–21% reached 0.55 (middling), versus 36–61% at 0.48.
    // Short notes with 2–4 word queries sit lower overall, so a verified meaning passage at
    // >= 0.35 that beats the caller's 5th distinct atom by >= 0.15 also qualifies as middling.
    calibrated: true,
    sureHigh: 0.60,
    sureMid: 0.55,
    sureMarginFloor: 0.35,
    sureMarginGap: 0.15,
    doorMid: 0.55,
    doorSpread: 0.064,
    license: "Apache-2.0",
  },
  "nomic-embed-text-v2-moe": {
    id: "nomic-embed-text-v2-moe",
    dim: 768,
    queryPrefix: "search_query: ",
    docPrefix: "search_document: ",
    calibrated: false,
    sureHigh: null,
    sureMid: null,
    sureMarginFloor: null,
    sureMarginGap: null,
    doorMid: null,
    doorSpread: null,
    license: "Apache-2.0",
  },
  "nomic-embed-text": {
    id: "nomic-embed-text",
    dim: 768,
    queryPrefix: "search_query: ",
    docPrefix: "search_document: ",
    calibrated: false,
    sureHigh: null,
    sureMid: null,
    sureMarginFloor: null,
    sureMarginGap: null,
    doorMid: null,
    doorSpread: null,
    license: "Apache-2.0",
  },
  "nomic-embed-text-v1.5": {
    id: "nomic-embed-text-v1.5",
    dim: 768,
    queryPrefix: "search_query: ",
    docPrefix: "search_document: ",
    calibrated: false,
    sureHigh: null,
    sureMid: null,
    sureMarginFloor: null,
    sureMarginGap: null,
    doorMid: null,
    doorSpread: null,
    license: "Apache-2.0",
  },
  "multilingual-e5-small": {
    id: "multilingual-e5-small",
    dim: 384,
    queryPrefix: "query: ",
    docPrefix: "passage: ",
    calibrated: false,
    sureHigh: null,
    sureMid: null,
    sureMarginFloor: null,
    sureMarginGap: null,
    doorMid: null,
    doorSpread: null,
    license: "MIT",
  },
};

export interface ResolvedModel {
  readonly spec: ModelSpec | null;
  readonly id: string;
  readonly dim: number | null;
  readonly queryPrefix: string;
  readonly docPrefix: string;
  readonly calibrated: boolean;
  readonly sureHigh: number | null;
  readonly sureMid: number | null;
  readonly sureMarginFloor: number | null;
  readonly sureMarginGap: number | null;
  readonly doorMid: number | null;
  readonly doorSpread: number | null;
}

function familyPrefixesFor(normalizedModelId: string): { readonly queryPrefix: string; readonly docPrefix: string } {
  const lower = normalizedModelId.toLowerCase();
  if (lower.includes("qwen3-embedding")) {
    return { queryPrefix: QWEN3_QUERY_PREFIX, docPrefix: "" };
  }
  if (lower.includes("nomic-embed")) {
    return { queryPrefix: "search_query: ", docPrefix: "search_document: " };
  }
  if (lower.includes("multilingual-e5") || /(^|[/:_-])e5-/.test(lower)) {
    return { queryPrefix: "query: ", docPrefix: "passage: " };
  }
  return { queryPrefix: "", docPrefix: "" };
}

/**
 * Resolves a configured model ID against `KNOWN_MODELS` (stripping a trailing `:latest` tag).
 * Unknown models inherit known family prefixes when recognized, with `calibrated: false`.
 */
export function resolveModelSpec(modelId: string): ResolvedModel {
  const trimmed = modelId.trim();
  const normalized = trimmed.endsWith(":latest") ? trimmed.slice(0, -":latest".length) : trimmed;
  const spec = Object.hasOwn(KNOWN_MODELS, trimmed)
    ? KNOWN_MODELS[trimmed]!
    : Object.hasOwn(KNOWN_MODELS, normalized)
      ? KNOWN_MODELS[normalized]!
      : null;
  if (spec === null) {
    const family = familyPrefixesFor(normalized);
    return {
      spec: null,
      id: trimmed,
      dim: null,
      queryPrefix: family.queryPrefix,
      docPrefix: family.docPrefix,
      calibrated: false,
      sureHigh: null,
      sureMid: null,
      sureMarginFloor: null,
      sureMarginGap: null,
      doorMid: null,
      doorSpread: null,
    };
  }
  return {
    spec,
    id: trimmed,
    dim: spec.dim,
    queryPrefix: spec.queryPrefix,
    docPrefix: spec.docPrefix,
    calibrated: spec.calibrated,
    sureHigh: spec.sureHigh,
    sureMid: spec.sureMid,
    sureMarginFloor: spec.sureMarginFloor,
    sureMarginGap: spec.sureMarginGap,
    doorMid: spec.doorMid,
    doorSpread: spec.doorSpread,
  };
}

/** Applies the model's query or document prefix. */
export function applyModelPrefix(resolved: Pick<ResolvedModel, "queryPrefix" | "docPrefix">, kind: "query" | "document", text: string): string {
  const prefix = kind === "query" ? resolved.queryPrefix : resolved.docPrefix;
  return prefix.length > 0 ? `${prefix}${text}` : text;
}

/**
 * SM3: maps a meaning cosine score to `high | middling | low`.
 * When a measured margin pair (`sureMarginFloor`, `sureMarginGap`) and the caller's 5th distinct
 * atom score (`fifthAtomScore`) are supplied, a score >= `sureMarginFloor` that clears
 * `fifthAtomScore` by at least `sureMarginGap` lifts from `low` to `middling` (never `high`).
 * Uncalibrated models return `"low"` unconditionally (never fabricate a fixed cosine floor).
 */
export function classifySure(
  score: number | null,
  model: Pick<ResolvedModel, "calibrated" | "sureHigh" | "sureMid"> & {
    readonly sureMarginFloor?: number | null;
    readonly sureMarginGap?: number | null;
  },
  fifthAtomScore?: number | null,
): SureLevel {
  if (score === null || !Number.isFinite(score)) return "low";
  if (model.calibrated && model.sureHigh !== null && model.sureMid !== null) {
    if (score >= model.sureHigh) return "high";
    if (score >= model.sureMid) return "middling";
    if (
      fifthAtomScore !== null &&
      fifthAtomScore !== undefined &&
      Number.isFinite(fifthAtomScore) &&
      model.sureMarginFloor !== null &&
      model.sureMarginFloor !== undefined &&
      Number.isFinite(model.sureMarginFloor) &&
      model.sureMarginGap !== null &&
      model.sureMarginGap !== undefined &&
      Number.isFinite(model.sureMarginGap) &&
      score >= model.sureMarginFloor &&
      score - fifthAtomScore >= model.sureMarginGap - 1e-9
    ) {
      return "middling";
    }
  }
  return "low";
}

/**
 * Standard normal upper-tail quantile `Phi^-1(1 - p)` via Abramowitz & Stegun 26.2.23
 * rational approximation (valid for `p in (0, 0.5]`, error `< 4.5e-4`).
 */
export function normalUpperTailZ(p: number): number {
  const clamped = Math.max(1e-12, Math.min(0.5, p));
  const t = Math.sqrt(-2 * Math.log(clamped));
  const num = 2.515517 + 0.802853 * t + 0.010328 * t * t;
  const den = 1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t;
  return t - num / den;
}

const NORMAL_Z_001 = normalUpperTailZ(0.01);

/**
 * SM13: extreme-value max-of-K door threshold adjustment for a note carrying `k` door rows.
 * Returns `null` when uncalibrated or when `doorMid` is unavailable (fail closed).
 */
export function doorThresholdForK(doorMid: number | null, doorSpread: number | null, k: number): number | null {
  if (doorMid === null || !Number.isFinite(doorMid) || !Number.isFinite(k)) return null;
  const count = Math.max(1, Math.floor(k));
  if (count <= 1 || doorSpread === null || !Number.isFinite(doorSpread) || doorSpread <= 0) {
    return doorMid;
  }
  return doorMid + doorSpread * (normalUpperTailZ(0.01 / count) - NORMAL_Z_001);
}

/**
 * SM4, SM13: certainty for a frontmatter `queries:` door hit using the max-of-K adjusted
 * threshold. Always returns `"middling"` or `"low"` — a door alone can never reach `"high"`.
 */
export function classifyDoorSure(
  score: number | null,
  model: Pick<ResolvedModel, "calibrated"> & {
    readonly doorMid?: number | null;
    readonly doorSpread?: number | null;
  },
  doorCount: number,
): "middling" | "low" {
  if (!model.calibrated || score === null || !Number.isFinite(score)) return "low";
  const threshold = doorThresholdForK(model.doorMid ?? null, model.doorSpread ?? null, doorCount);
  if (threshold === null || !Number.isFinite(threshold)) return "low";
  return score >= threshold ? "middling" : "low";
}

// Part 1 (#235): deterministic IR and latency metrics for the Find evaluation harness.

import type { EvalSlice, QueryOutcome, SliceMetrics } from "./types";
import { NON_BLOCKING_SLICES, PRIMARY_SLICES } from "./types";

const round4 = (n: number): number => Number(n.toFixed(4));
const round3 = (n: number): number => Number(n.toFixed(3));

/** Nearest-rank percentile matching `bench/targets.ts`. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return round3(sorted[idx]!);
}

/** Fraction of relevant slugs present in the top `k` ranked results. */
export function recallAtK(ranked: readonly string[], relevance: Readonly<Record<string, number>>, k: number): number {
  const relevant = Object.keys(relevance).filter(slug => (relevance[slug] ?? 0) > 0);
  if (relevant.length === 0) return 0;
  const top = new Set(ranked.slice(0, k));
  let hits = 0;
  for (const slug of relevant) {
    if (top.has(slug)) hits++;
  }
  return hits / relevant.length;
}

/** Reciprocal rank of the first relevant result within the top `k` (0 if absent). */
export function mrrAtK(ranked: readonly string[], relevance: Readonly<Record<string, number>>, k: number): number {
  const limit = Math.min(k, ranked.length);
  for (let i = 0; i < limit; i++) {
    if ((relevance[ranked[i]!] ?? 0) > 0) return 1 / (i + 1);
  }
  return 0;
}

/** Normalized Discounted Cumulative Gain at `k` using gain `(2^rel - 1) / log2(rank + 1)`. */
export function ndcgAtK(ranked: readonly string[], relevance: Readonly<Record<string, number>>, k: number): number {
  const limit = Math.min(k, ranked.length);
  let dcg = 0;
  const seen = new Set<string>();
  for (let i = 0; i < limit; i++) {
    const slug = ranked[i]!;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const rel = relevance[slug] ?? 0;
    if (rel > 0) dcg += (Math.pow(2, rel) - 1) / Math.log2(i + 2);
  }

  const idealRels = Object.values(relevance)
    .filter(rel => rel > 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  if (idealRels.length === 0) return 0;

  let idcg = 0;
  for (let i = 0; i < idealRels.length; i++) {
    idcg += (Math.pow(2, idealRels[i]!) - 1) / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

export function summarizeSlice(
  slice: SliceMetrics["slice"],
  blocking: boolean,
  items: readonly QueryOutcome[],
): SliceMetrics {
  const n = items.length;
  if (n === 0) {
    return { slice, blocking, queries: 0, recall5: 0, recall10: 0, mrr10: 0, ndcg10: 0, p50Ms: 0, p99Ms: 0 };
  }
  const avg = (pick: (o: QueryOutcome) => number) => round4(items.reduce((sum, o) => sum + pick(o), 0) / n);
  const latencies = items.map(o => o.latencyMs);
  return {
    slice,
    blocking,
    queries: n,
    recall5: avg(o => o.recall5),
    recall10: avg(o => o.recall10),
    mrr10: avg(o => o.mrr10),
    ndcg10: avg(o => o.ndcg10),
    p50Ms: percentile(latencies, 0.5),
    p99Ms: percentile(latencies, 0.99),
  };
}

/** Aggregates per-query outcomes into blocking English slices + non-blocking multilingual summary. */
export function aggregateMetrics(outcomes: readonly QueryOutcome[]): {
  english: { overall: SliceMetrics; slices: SliceMetrics[] };
  rankingDev: SliceMetrics;
  rankingHoldout: SliceMetrics;
  typoHoldout: SliceMetrics;
  stemmingHoldout: SliceMetrics;
  multilingual: SliceMetrics;
} {
  const bySlice = new Map<EvalSlice, QueryOutcome[]>();
  for (const outcome of outcomes) {
    let list = bySlice.get(outcome.slice);
    if (list === undefined) {
      list = [];
      bySlice.set(outcome.slice, list);
    }
    list.push(outcome);
  }

  const slices = PRIMARY_SLICES.map(slice => summarizeSlice(slice, true, bySlice.get(slice) ?? []));
  const englishAll = outcomes.filter(o => o.blocking && PRIMARY_SLICES.includes(o.slice));
  const multiAll = outcomes.filter(o => NON_BLOCKING_SLICES.includes(o.slice));
  const rankingAll = bySlice.get("ranking") ?? [];

  return {
    english: {
      overall: summarizeSlice("overall_english", true, englishAll),
      slices,
    },
    rankingDev: summarizeSlice("ranking_dev", true, rankingAll.filter(o => o.holdout !== true)),
    rankingHoldout: summarizeSlice("ranking_holdout", true, rankingAll.filter(o => o.holdout === true)),
    typoHoldout: summarizeSlice("typo_holdout", true, bySlice.get("typo_holdout") ?? []),
    stemmingHoldout: summarizeSlice("stemming_holdout", true, bySlice.get("stemming_holdout") ?? []),
    multilingual: summarizeSlice("overall_multilingual", false, multiAll),
  };
}

// Part 1 (#235): deterministic tests for the English-first Find evaluation harness and privacy gate.

import { describe, expect, test } from "bun:test";
import { FORMAT } from "../../src/kernel/store";
import { ASK_SHORT_QUERIES, BLIND_CORPUS, BLIND_QUESTIONS } from "./ask-short-queries";
import blindNumbers from "./blind-numbers.json";
import blind3Corpus from "./blind3-corpus.json";
import blind3Numbers from "./blind3-numbers.json";
import blind3Questions from "./blind3-questions.json";
import { buildCorpus, ORACLE_HIDDEN_ATOMS, SIGN_IN_CANARY } from "./corpus";
import { aggregateMetrics, mrrAtK, ndcgAtK, percentile, recallAtK } from "./metrics";
import { CANARY_PROBES, EVAL_QUERIES, ORACLE_PROBES } from "./queries";
import { runEval } from "./run";
import { HOLDOUT_SLICES, PRIMARY_SLICES } from "./types";

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

describe("find-eval dataset invariants (#235)", () => {
  test("meets English-first corpus, query, and privacy hygiene bounds", () => {
    const corpus = buildCorpus();
    const slugs = new Set<string>();
    const enVisible = new Set<string>();
    const mlVisible = new Set<string>();
    let hidden = 0;

    for (const atom of corpus) {
      expect(slugs.has(atom.slug)).toBe(false);
      slugs.add(atom.slug);
      if (atom.visibility === "visible") {
        if (atom.lang === "en") enVisible.add(atom.slug);
        else mlVisible.add(atom.slug);
      } else {
        hidden++;
      }
    }

    expect(enVisible.size).toBeGreaterThanOrEqual(200);
    expect(mlVisible.size).toBeGreaterThanOrEqual(20);
    expect(hidden).toBeGreaterThanOrEqual(30);
    expect(ORACLE_HIDDEN_ATOMS.length).toBeGreaterThan(0);

    const blocking = EVAL_QUERIES.filter(q => q.blocking);
    const nonBlocking = EVAL_QUERIES.filter(q => !q.blocking);
    expect(blocking.length).toBeGreaterThanOrEqual(100);
    expect(nonBlocking.length).toBeGreaterThanOrEqual(15);

    const queryIds = new Set<string>();
    const folderSet = new Set(corpus.filter(a => a.visibility === "visible").map(a => a.folder.join("/")));
    for (const q of EVAL_QUERIES) {
      expect(queryIds.has(q.id)).toBe(false);
      queryIds.add(q.id);
      expect(PRIMARY_SLICES.includes(q.slice) || HOLDOUT_SLICES.includes(q.slice)).toBe(q.blocking);
      const targets = Object.keys(q.relevance);
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(slugs.has(target)).toBe(true);
        if (q.blocking) expect(enVisible.has(target)).toBe(true);
        else expect(mlVisible.has(target)).toBe(true);
      }
      expect((q.slice === "scoped")).toBe(q.under !== undefined);
      if (q.under !== undefined) expect(folderSet.has(q.under)).toBe(true);
      if (q.seedSlug !== undefined) expect(enVisible.has(q.seedSlug)).toBe(true);
    }

    for (const probe of ORACLE_PROBES) {
      expect(enVisible.has(probe.expectedVisibleSlug)).toBe(true);
    }
    expect(CANARY_PROBES.some(p => p.canary === SIGN_IN_CANARY && p.asAgent === true)).toBe(true);

    const ranking = EVAL_QUERIES.filter(q => q.slice === "ranking");
    const rankingDev = ranking.filter(q => q.holdout !== true);
    const rankingHoldout = ranking.filter(q => q.holdout === true);
    expect(ranking.length).toBe(24);
    expect(rankingDev.length).toBe(16);
    expect(rankingHoldout.length).toBe(8);
    expect(EVAL_QUERIES.filter(q => q.slice === "typo_holdout").length).toBe(8);
    expect(EVAL_QUERIES.filter(q => q.slice === "stemming_holdout").length).toBe(8);
  });
});

describe("find-eval metrics (#235)", () => {
  test("computes recall@k, MRR@k, nDCG@k, percentile, and slice aggregation exactly", () => {
    const rel = { a: 2, b: 1 };
    expect(recallAtK(["x", "a", "y", "z", "b"], rel, 5)).toBe(1);
    expect(recallAtK(["x", "a", "y"], rel, 3)).toBe(0.5);
    expect(mrrAtK(["x", "a", "b"], rel, 10)).toBe(0.5);
    expect(mrrAtK(["x", "y", "z"], rel, 3)).toBe(0);
    // Ideal: [a(2), b(1)] -> 3/log2(2) + 1/log2(3). Actual: [b(1), a(2)] -> 1/log2(2) + 3/log2(3).
    const ideal = 3 + 1 / Math.log2(3);
    const actual = 1 + 3 / Math.log2(3);
    expect(ndcgAtK(["b", "a"], rel, 10)).toBeCloseTo(actual / ideal, 8);
    // Duplicate `a` at rank 2 contributes 0; `b` is scored at rank 3 (log2(4) = 2).
    const dupActual = 3 + 1 / Math.log2(4);
    expect(ndcgAtK(["a", "a", "b"], rel, 10)).toBeCloseTo(dupActual / ideal, 8);
    expect(percentile([10, 2, 8, 4, 6], 0.5)).toBe(6);
    expect(percentile([], 0.99)).toBe(0);

    const agg = aggregateMetrics([
      { id: "1", slice: "exact", blocking: true, q: "a", latencyMs: 1, returnedCount: 1, more: false, recall5: 1, recall10: 1, mrr10: 1, ndcg10: 1, topSlugs: ["a"] },
      { id: "2", slice: "multilingual", blocking: false, q: "b", latencyMs: 2, returnedCount: 1, more: false, recall5: 0.5, recall10: 1, mrr10: 0.5, ndcg10: 0.6, topSlugs: ["b"] },
    ]);
    expect(agg.english.overall.queries).toBe(1);
    expect(agg.english.overall.mrr10).toBe(1);
    expect(agg.multilingual.queries).toBe(1);
    expect(agg.multilingual.blocking).toBe(false);
    expect(agg.multilingual.recall5).toBe(0.5);
  });
});

describe("find-eval runner (#235)", () => {
  test("passes privacy gate and produces finite English-first baseline metrics on SQLite", async () => {
    const report = await runEval({ scale: 0 });
    expect(report.backend).toBe("sqlite");
    expect(report.format).toBe(FORMAT);
    expect(report.privacy.ok).toBe(true);
    expect(report.privacy.checks.length).toBeGreaterThanOrEqual(8);
    for (const check of report.privacy.checks) {
      expect(check.ok).toBe(true);
    }
    expect(report.privacy.checks.find(c => c.name === "drafts_excluded")?.ok).toBe(true);
    expect(report.privacy.checks.find(c => c.name === "bin_excluded")?.ok).toBe(true);
    expect(report.privacy.checks.find(c => c.name === "place_scoped_isolation")?.ok).toBe(true);
    expect(report.privacy.checks.find(c => c.name === "filtered_isolation")?.ok).toBe(true);
    expect(report.privacy.checks.find(c => c.name === "ranking_hidden_invariance")?.ok).toBe(true);
    expect(report.rankingDev.queries).toBe(16);
    expect(report.docs.overall.queries).toBe(50);
    expect(report.rankingHoldout.queries).toBe(8);
    expect(report.typoHoldout.queries).toBe(8);
    expect(report.stemmingHoldout.queries).toBe(8);

    const overall = report.english.overall;
    expect(overall.queries).toBeGreaterThanOrEqual(100);
    expect(overall.recall5).toBeGreaterThanOrEqual(0);
    expect(overall.recall5).toBeLessThanOrEqual(1);
    expect(overall.mrr10).toBeGreaterThanOrEqual(0);
    expect(overall.mrr10).toBeLessThanOrEqual(1);
    expect(overall.ndcg10).toBeGreaterThanOrEqual(0);
    expect(overall.ndcg10).toBeLessThanOrEqual(1);

    const exact = report.english.slices.find(s => s.slice === "exact")!;
    expect(exact.recall5).toBeGreaterThanOrEqual(0.9);
    const files = report.english.slices.find(s => s.slice === "files")!;
    expect(files.recall5).toBeGreaterThanOrEqual(0.9);
    const scoped = report.english.slices.find(s => s.slice === "scoped")!;
    expect(report.firstIn.queries).toBe(scoped.queries);
    expect(report.firstIn.mrr10).toBeGreaterThanOrEqual(scoped.mrr10);
    // Non-blocking multilingual smoke slice verifies existing SC9/SR1 still works cleanly.
    expect(report.multilingual.recall5).toBeGreaterThanOrEqual(0.7);
  });

  test.skipIf(!PG_URL)("matches privacy gate and baseline parity on PostgreSQL", async () => {
    const sqlite = await runEval({ scale: 0 });
    const pg = await runEval({ scale: 0, pgUrl: PG_URL });
    expect(pg.backend).toBe("postgres");
    expect(pg.format).toBe(FORMAT);
    expect(pg.privacy.ok).toBe(true);
    expect(pg.privacy.checks.length).toBeGreaterThanOrEqual(8);
    expect(pg.privacy.checks.find(c => c.name === "drafts_excluded")?.ok).toBe(true);
    expect(pg.privacy.checks.find(c => c.name === "bin_excluded")?.ok).toBe(true);
    expect(pg.privacy.checks.find(c => c.name === "place_scoped_isolation")?.ok).toBe(true);
    expect(pg.privacy.checks.find(c => c.name === "filtered_isolation")?.ok).toBe(true);
    expect(pg.privacy.checks.find(c => c.name === "ranking_hidden_invariance")?.ok).toBe(true);
    expect(Math.abs(pg.english.overall.mrr10 - sqlite.english.overall.mrr10)).toBeLessThan(0.05);
    expect(Math.abs(pg.firstIn.mrr10 - sqlite.firstIn.mrr10)).toBeLessThan(0.05);
  }, 60_000);
});

describe("blind package-README evaluation manifest", () => {
  test("pins 150 permissively licensed manifests without texts, 60 questions, 20 short ask queries, and recorded numbers", () => {
    const allowedLicenses = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"]);
    const names = new Set<string>();
    const files = new Set<string>();
    let totalBytes = 0;

    expect(BLIND_CORPUS.length).toBe(150);
    for (const entry of BLIND_CORPUS) {
      expect(names.has(entry.name)).toBe(false);
      names.add(entry.name);
      files.add(`${entry.name}.md`);
      expect(allowedLicenses.has(entry.license)).toBe(true);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect("text" in entry).toBe(false);
      expect("body" in entry).toBe(false);
      totalBytes += entry.bytes;
    }

    const expectedKinds = ["words", "forms", "typo", "partial", "name", "meaning"] as const;
    const ids = new Set<string>();
    const nums = new Set<number>();
    const counts = new Map<string, number>();

    expect(BLIND_QUESTIONS.length).toBe(60);
    for (const q of BLIND_QUESTIONS) {
      expect(ids.has(q.id)).toBe(false);
      expect(nums.has(q.num)).toBe(false);
      ids.add(q.id);
      nums.add(q.num);
      expect(q.want.length).toBeGreaterThan(0);
      for (const target of q.want) {
        expect(files.has(target)).toBe(true);
      }
      counts.set(q.kind, (counts.get(q.kind) ?? 0) + 1);
    }
    for (const kind of expectedKinds) {
      expect(counts.get(kind)).toBe(10);
    }

    const expectedShort = BLIND_QUESTIONS.filter(
      (q): q is (typeof BLIND_QUESTIONS)[number] & { readonly kind: "words" | "forms" } =>
        q.kind === "words" || q.kind === "forms",
    ).map(({ id, kind, q, want }) => ({
      id,
      kind,
      q,
      want,
    }));
    expect(ASK_SHORT_QUERIES.length).toBe(20);
    expect(ASK_SHORT_QUERIES.filter(q => q.kind === "words").length).toBe(10);
    expect(ASK_SHORT_QUERIES.filter(q => q.kind === "forms").length).toBe(10);
    expect(ASK_SHORT_QUERIES).toEqual(expectedShort);

    expect(blindNumbers.corpus.documents).toBe(150);
    expect(blindNumbers.corpus.total_bytes).toBe(totalBytes);
    expect(blindNumbers.questions.total).toBe(60);
    expect(blindNumbers.questions.short_ask).toBe(20);
    expect(blindNumbers.lexical_find_as.total.n).toBe(60);
    expect(blindNumbers.lexical_find_as.total.r1).toBeGreaterThan(0);
    expect(blindNumbers.meaning_models.length).toBe(3);
    expect(blindNumbers.self_calibration_24_pairs.length).toBe(5);
    for (const row of blindNumbers.self_calibration_24_pairs) {
      expect(Number.isFinite(row.sure_high)).toBe(true);
      expect(Number.isFinite(row.sure_mid)).toBe(true);
    }
  });

  test("pins third disjoint 150-package blind manifest without texts, 70 questions (incl. 10 none), and recorded numbers", () => {
    const allowedLicenses = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"]);
    const prevNames = new Set(BLIND_CORPUS.map(e => e.name));
    const names = new Set<string>();
    const files = new Set<string>();
    let totalBytes = 0;

    expect(blind3Corpus.length).toBe(150);
    for (const entry of blind3Corpus) {
      expect(prevNames.has(entry.name)).toBe(false);
      expect(names.has(entry.name)).toBe(false);
      names.add(entry.name);
      files.add(`${entry.name}.md`);
      expect(allowedLicenses.has(entry.license)).toBe(true);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect("text" in entry).toBe(false);
      expect("body" in entry).toBe(false);
      totalBytes += entry.bytes;
    }

    const ids = new Set<number>();
    const counts = new Map<string, number>();
    expect(blind3Questions.length).toBe(70);
    for (const q of blind3Questions) {
      expect(ids.has(q.id)).toBe(false);
      ids.add(q.id);
      if (q.kind === "none") {
        expect(q.expect.length).toBe(0);
      } else {
        expect(q.expect.length).toBeGreaterThan(0);
        for (const target of q.expect) {
          expect(files.has(target)).toBe(true);
        }
      }
      counts.set(q.kind, (counts.get(q.kind) ?? 0) + 1);
    }
    expect(counts.get("none")).toBe(10);
    expect(counts.get("named")).toBe(10);
    expect(counts.get("short")).toBe(10);

    expect(blind3Numbers.corpus.documents).toBe(150);
    expect(blind3Numbers.corpus.total_bytes).toBe(totalBytes);
    expect(blind3Numbers.questions.total).toBe(70);
    expect(blind3Numbers.questions.answerable).toBe(60);
    expect(blind3Numbers.questions.unanswerable).toBe(10);
    expect(blind3Numbers.runs.qwen3_0_6b_mid_0_55_named_tiebreak.total.r1).toBe(57);
    expect(blind3Numbers.runs.qwen3_0_6b_mid_0_55_named_tiebreak.total.r3).toBe(60);
  });
});

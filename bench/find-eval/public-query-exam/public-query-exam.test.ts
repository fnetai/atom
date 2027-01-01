// SM17: deterministic offline public-docs query exam (zero network, zero model in CI).
// Guards all future search/ranking/query PRs against regressions on a frozen snapshot of
// 16 public `.justai/expert/**/*.md` documents and precomputed Int8 fixture vectors.

import { describe, expect, test } from "bun:test";
import { sha256Bytes } from "../../../src/kernel/vec/filler";
import { loadFrozenPublicExam, runPublicQueryExam } from "./run";

const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("SM17 public-docs offline query exam", () => {
  test("frozen manifest integrity, register balance, and public-only corpus", async () => {
    const { docsFile, queriesFile, fixture } = await loadFrozenPublicExam();
    const { manifest } = fixture;

    expect(docsFile.docs.length).toBe(16);
    for (const d of docsFile.docs) {
      expect(
        d.rel.startsWith(".justai/expert/") &&
          !d.rel.includes("\\") &&
          !d.rel.includes("\0") &&
          !d.rel.split("/").includes(".."),
      ).toBe(true);
    }
    expect(bytesToHex(sha256Bytes(JSON.stringify(docsFile.docs)))).toBe(manifest.doc_sha256);

    const ans = queriesFile.questions.filter(q => q.expect_answerable);
    const unans = queriesFile.questions.filter(q => !q.expect_answerable);
    expect(queriesFile.questions.length).toBe(56);
    expect(ans.length).toBe(49);
    expect(unans.length).toBe(7);

    const regs = ["question", "statement", "task", "symptom", "fragment", "keyword_trail", "verbatim_error"];
    for (const reg of regs) {
      expect(ans.filter(q => q.register === reg).length).toBe(7);
      expect(unans.filter(q => q.register === reg).length).toBe(1);
    }
    expect(manifest.query_count).toBe(56);
    expect(manifest.dim).toBe(768);
  });

  test("executes all 56 queries through real runAsk with no regressions", async () => {
    const report = await runPublicQueryExam({ maxQueries: 24, limit: 5 });

    // Compact summary for CI logs (shows before/after cleanly on ranking PRs).
    console.log(
      `[SM17 q@${report.query_limit}] ans=${report.answerable.first}/${report.answerable.top3}/${report.answerable.top5} ` +
        `ns=${report.answerable.nothing_sure} cw1=${report.answerable.cw_top1} acw=${report.answerable.any_cw} | ` +
        `un_ns=${report.unanswerable.nothing_sure}/${report.unanswerable.n} un_cw=${report.unanswerable.any_cw} | ` +
        `weak=${report.weakest_register.register}(${report.weakest_register.first}/${report.weakest_register.top3}/${report.weakest_register.top5}) | ` +
        `heads=${report.head_slots}/${report.total_slots} distinct=${report.distinct_mean}`,
    );

    // Baseline floors measured on origin/main @ 1b463eb7 (embeddinggemma-2:latest, 768d, q@24)
    // after adding multi-doc labels to d09/dp08 and exact frontmatter head_slots matching:
    //   answerable(49): first=34, top3=46, top5=48, ns=9, cw1=11, acw=29
    //   unanswerable(7): ns=6, cw1=1, acw=1
    //   weakest: symptom (4/5/7), heads=46/280 (r1=8), distinct_mean=3.38
    // Raise these floors as ranking, calibration, and graph changes improve retrieval.
    expect(report.answerable.first!).toBeGreaterThanOrEqual(34);
    expect(report.answerable.top3!).toBeGreaterThanOrEqual(46);
    expect(report.answerable.top5!).toBeGreaterThanOrEqual(48);
    expect(report.answerable.cw_top1).toBeLessThanOrEqual(11);
    expect(report.answerable.any_cw).toBeLessThanOrEqual(29);
    expect(report.unanswerable.cw_top1).toBeLessThanOrEqual(1);
    expect(report.weakest_register.top5).toBeGreaterThanOrEqual(6);
    expect(report.distinct_mean).toBeGreaterThanOrEqual(3.3);
  });
});

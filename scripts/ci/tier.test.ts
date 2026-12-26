// RT1, RT2, RT3, RT12: tests for `scripts/ci/tier.ts` (changed paths to CI plan; never macOS on a PR).

import { describe, expect, test } from "bun:test";
import { discoverFormats, formatGithubOutputs, isDocOnlyPath, isWideningPath, planFor } from "./tier";

const FORMATS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

describe("RT2, RT12: scripts/ci/tier.ts", () => {
  test("discovers existing store format fixtures in ascending order", () => {
    const found = discoverFormats();
    expect(found).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });

  test("docs-only changes (.justai/**, **/*.md other than CHANGELOG.md and changes/*.md, changes/README.md, LICENSE) skip all test legs", () => {
    const docChanges = [
      ".justai/expert/contract/the-release-trains.md",
      "README.md",
      "CLAUDE.md",
      "changes/README.md",
      "docs/guide.md",
      "LICENSE",
    ];
    for (const f of docChanges) expect(isDocOnlyPath(f)).toBe(true);

    const plan = planFor("pull_request", docChanges, FORMATS);
    expect(plan.tier).toBe("skip");
    expect(plan.runFast).toBe(false);
    expect(plan.runFormats).toBe(false);
    expect(plan.formats).toEqual([]);
    expect(plan.runFull).toBe(false);
    expect(plan.macos).toBe(false);
  });

  test("CHANGELOG.md and changes/*.md fragments are NOT doc-only and run the fast leg", () => {
    expect(isDocOnlyPath("CHANGELOG.md")).toBe(false);
    expect(isDocOnlyPath("changes/221.md")).toBe(false);
    for (const path of ["CHANGELOG.md", "changes/221.md"]) {
      const plan = planFor("pull_request", [path], FORMATS);
      expect(plan.tier).toBe("fast");
      expect(plan.runFast).toBe(true);
      expect(plan.runFormats).toBe(false);
      expect(plan.runFull).toBe(false);
      expect(plan.macos).toBe(false);
    }
  });

  test("ordinary code changes run fast leg on Ubuntu only, never macOS", () => {
    const plan = planFor("pull_request", ["src/shell/views/home.tsx", "src/cli/dispatch.ts"], FORMATS);
    expect(plan.tier).toBe("fast");
    expect(plan.runFast).toBe(true);
    expect(plan.runFormats).toBe(false);
    expect(plan.formats).toEqual([]);
    expect(plan.runFull).toBe(false);
    expect(plan.macos).toBe(false);
  });

  test("widening paths add per-format kernel legs beside fast leg, still never macOS on a PR", () => {
    const triggers = [
      "src/kernel/kernel.ts",
      "src/kernel/fixtures/format-7.sqlite",
      "src/server/store/passwords.ts",
      "src/server/fixtures/extra.sqlite",
      "contract/model.ts",
      ".bun-version",
      "bun.lock",
      "package.json",
    ];
    for (const path of triggers) {
      expect(isWideningPath(path)).toBe(true);
      const plan = planFor("pull_request", ["README.md", path], FORMATS);
      expect(plan.tier).toBe("fast");
      expect(plan.runFast).toBe(true);
      expect(plan.runFormats).toBe(true);
      expect(plan.formats).toEqual(FORMATS);
      expect(plan.runFull).toBe(false);
      expect(plan.macos).toBe(false);
    }
  });

  test("empty file list on pull_request safely defaults to fast leg rather than skipping", () => {
    const plan = planFor("pull_request", [], FORMATS);
    expect(plan.tier).toBe("fast");
    expect(plan.runFast).toBe(true);
    expect(plan.runFull).toBe(false);
    expect(plan.macos).toBe(false);
  });

  test("merge_group, schedule, and workflow_dispatch always run the full tier (Ubuntu + macOS)", () => {
    for (const event of ["merge_group", "schedule", "workflow_dispatch"] as const) {
      const plan = planFor(event, ["README.md"], FORMATS);
      expect(plan.tier).toBe("full");
      expect(plan.runFast).toBe(false);
      expect(plan.runFormats).toBe(false);
      expect(plan.formats).toEqual([]);
      expect(plan.runFull).toBe(true);
      expect(plan.macos).toBe(true);
    }
  });

  test("formats GitHub outputs cleanly without newlines inside values", () => {
    const out = formatGithubOutputs(planFor("pull_request", ["src/kernel/store.ts"], [1, 2]));
    expect(out).toContain("tier=fast\n");
    expect(out).toContain("run_fast=true\n");
    expect(out).toContain("run_formats=true\n");
    expect(out).toContain("formats=[1,2]\n");
    expect(out).toContain("run_full=false\n");
  });
});

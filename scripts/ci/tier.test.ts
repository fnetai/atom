// RT1, RT2, RT3, RT12: tests for `scripts/ci/tier.ts` (changed paths to CI plan; never macOS on a PR).

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  changedFilesInMergeGroup,
  changedFilesLocally,
  discoverFormats,
  DOC_TEST_FILES,
  formatGithubOutputs,
  isDocOnlyPath,
  isTestOnlyPath,
  isWideningPath,
  planFor,
} from "./tier";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function findDocReadingTests(root: string, extraSkip: ReadonlySet<string> = new Set()): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (/\.test\.tsx?$/.test(ent.name)) {
        const rel = relative(root, full).replaceAll("\\", "/");
        if (extraSkip.has(rel)) continue;
        const src = readFileSync(full, "utf8");
        const readsRepoDocs =
          /\b(?:readFileSync|readFile|readdirSync|existsSync|statSync|Bun\.file)\s*\([\s\S]{0,160}?(?:REPO_ROOT|ROOT|WORKFLOWS_DIR|import\.meta\.dir)[\s\S]{0,160}?(?:README\.md|CHANGELOG\.md|LICENSE|"changes"|'changes'|\.justai|\.md)/.test(
            src
              .split(/\r?\n/)
              .filter(line => !/^\s*(\/\/|\*)/.test(line))
              .join("\n"),
          );
        if (readsRepoDocs) found.push(rel);
      }
    }
  };
  walk(join(root, "src"));
  walk(join(root, "scripts"));
  return found.sort();
}

const FORMATS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

describe("RT2, RT12: scripts/ci/tier.ts", () => {
  test("discovers existing store format fixtures in ascending order", () => {
    const found = discoverFormats();
    expect(found).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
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

    expect(isDocOnlyPath(".justai/../src/foo.ts")).toBe(false);
    const plan = planFor("pull_request", docChanges, FORMATS);
    expect(plan.tier).toBe("skip");
    expect(plan.runDocs).toBe(false);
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

  test("merge_group runs docs leg on Ubuntu when all changed paths are doc-only; empty or code runs full tier", () => {
    const docPlan = planFor("merge_group", [".justai/expert/contract/the-release-trains.md", "README.md"], FORMATS);
    expect(docPlan.tier).toBe("docs");
    expect(docPlan.runDocs).toBe(true);
    expect(docPlan.runFast).toBe(false);
    expect(docPlan.runFormats).toBe(false);
    expect(docPlan.formats).toEqual([]);
    expect(docPlan.runFull).toBe(false);
    expect(docPlan.macos).toBe(false);

    for (const files of [[], ["src/shell/app.tsx"], ["README.md", "src/kernel/store.ts"], ["CHANGELOG.md"], ["changes/221.md"]]) {
      const plan = planFor("merge_group", files, FORMATS);
      expect(plan.tier).toBe("full");
      expect(plan.runDocs).toBe(false);
      expect(plan.runFull).toBe(true);
      expect(plan.macos).toBe(true);
    }
  });

  test("schedule and workflow_dispatch always run the full tier (Ubuntu + macOS), even for doc-only files", () => {
    for (const event of ["schedule", "workflow_dispatch"] as const) {
      const plan = planFor(event, ["README.md"], FORMATS);
      expect(plan.tier).toBe("full");
      expect(plan.runDocs).toBe(false);
      expect(plan.runFast).toBe(false);
      expect(plan.runFormats).toBe(false);
      expect(plan.formats).toEqual([]);
      expect(plan.runFull).toBe(true);
      expect(plan.macos).toBe(true);
    }
  });

  test("changedFilesInMergeGroup diffs only this single-parent entry, and returns null for root, multi-parent, or empty commits", () => {
    const repo = mkdtempSync(join(tmpdir(), "atom-mg-diff-"));
    const git = (args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
      return res.stdout.toString().trim();
    };
    try {
      git(["init", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      writeFileSync(join(repo, "README.md"), "# Start\n");
      git(["add", "README.md"]);
      git(["commit", "-m", "root"]);
      // Root commit (no parent) -> null (full tier fallback).
      expect(changedFilesInMergeGroup(repo)).toBeNull();

      // Stacked queue entry 1: code commit on top of main.
      writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
      git(["add", "app.ts"]);
      git(["commit", "-m", "code entry"]);
      expect(changedFilesInMergeGroup(repo)).toEqual(["app.ts"]);

      // Stacked queue entry 2: docs-only commit on top of code entry.
      writeFileSync(join(repo, "README.md"), "# Updated\n");
      git(["add", "README.md"]);
      git(["commit", "-m", "docs entry"]);
      expect(changedFilesInMergeGroup(repo)).toEqual(["README.md"]);

      // Empty commit -> null (full tier fallback).
      git(["commit", "--allow-empty", "-m", "empty"]);
      expect(changedFilesInMergeGroup(repo)).toBeNull();

      // Rename code -> doc emits BOTH old and new paths (--no-renames), so it runs full tier (never docs-only).
      writeFileSync(join(repo, "code.ts"), "export const v = 'line1\\nline2\\nline3\\nline4\\n';\n");
      git(["add", "code.ts"]);
      git(["commit", "-m", "add code"]);
      git(["mv", "code.ts", "copied.md"]);
      git(["commit", "-m", "rename code to doc"]);
      const renamed = changedFilesInMergeGroup(repo);
      expect(renamed).toEqual(["code.ts", "copied.md"]);
      expect(planFor("merge_group", renamed ?? [], FORMATS).tier).toBe("full");

      // Multi-parent merge commit -> null (full tier fallback).
      git(["checkout", "-b", "side", "HEAD~2"]);
      writeFileSync(join(repo, "side.md"), "side\n");
      git(["add", "side.md"]);
      git(["commit", "-m", "side"]);
      git(["checkout", "main"]);
      git(["merge", "--no-ff", "-m", "merge", "side"]);
      expect(changedFilesInMergeGroup(repo)).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("DOC_TEST_FILES exists on disk and covers every test file that reads repo docs", () => {
    for (const rel of DOC_TEST_FILES) {
      expect(existsSync(join(REPO_ROOT, rel)), `missing doc test file: ${rel}`).toBe(true);
    }
    const discovered = findDocReadingTests(REPO_ROOT, new Set(["scripts/ci/tier.test.ts"]));
    const missing = discovered.filter(f => !DOC_TEST_FILES.includes(f));
    expect(missing).toEqual([]);

    // Prove the honesty guard red on an unlisted doc-reading test and green once listed.
    const scratch = mkdtempSync(join(tmpdir(), "atom-doc-guard-"));
    try {
      const testDir = join(scratch, "scripts/ci");
      Bun.spawnSync(["mkdir", "-p", testDir]);
      writeFileSync(join(testDir, "extra.test.ts"), 'const raw = readFileSync(join(REPO_ROOT, "README.md"), "utf8");\n');
      const found = findDocReadingTests(scratch);
      expect(found).toEqual(["scripts/ci/extra.test.ts"]);
      expect(found.filter(f => ![...DOC_TEST_FILES].includes(f))).toEqual(["scripts/ci/extra.test.ts"]);
      expect(found.filter(f => ![...DOC_TEST_FILES, "scripts/ci/extra.test.ts"].includes(f))).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("isTestOnlyPath accepts standalone *.test.ts(x) and rejects helpers, fixtures, testing/, docs, and product code", () => {
    expect(isTestOnlyPath("src/server/shell-home.test.ts")).toBe(true);
    expect(isTestOnlyPath("src/shell/ui/row.test.tsx")).toBe(true);
    expect(isTestOnlyPath("scripts/ci/tier.test.ts")).toBe(true);

    for (const bad of [
      "",
      "src/server/testing/chrome.test.ts",
      "src/server/testing/helper.ts",
      "src/kernel/fixtures/format-15.sqlite",
      "src/server/fixtures/sample.test.ts",
      "src/server/helpers/util.test.ts",
      "src/server/shell.ts",
      "README.md",
      "package.json",
    ]) {
      expect(isTestOnlyPath(bad), bad).toBe(false);
    }
  });

  test("changedFilesLocally fails closed when explicit base ref cannot be resolved instead of returning only untracked files", () => {
    const repo = mkdtempSync(join(tmpdir(), "atom-local-diff-"));
    const git = (args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
      return res.stdout.toString().trim();
    };
    try {
      git(["init", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
      git(["add", "app.ts"]);
      git(["commit", "-m", "init"]);
      writeFileSync(join(repo, "new.test.ts"), "export {};\n");
      expect(() => changedFilesLocally(repo, "nonexistent-ref")).toThrow(/merge-base/);
      expect(changedFilesLocally(repo, "main")).toEqual(["new.test.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("formats GitHub outputs cleanly without newlines inside values", () => {
    const out = formatGithubOutputs(planFor("pull_request", ["src/kernel/store.ts"], [1, 2]));
    expect(out).toContain("tier=fast\n");
    expect(out).toContain("run_docs=false\n");
    expect(out).toContain("run_fast=true\n");
    expect(out).toContain("run_formats=true\n");
    expect(out).toContain("formats=[1,2]\n");
    expect(out).toContain("run_full=false\n");

    const docsOut = formatGithubOutputs(planFor("merge_group", ["README.md"], [1, 2]));
    expect(docsOut).toContain("tier=docs\n");
    expect(docsOut).toContain("run_docs=true\n");
    expect(docsOut).toContain("run_full=false\n");
  });
});

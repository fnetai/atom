#!/usr/bin/env bun
// RT1, RT2, RT3, RT6: decides which CI test legs a change needs, and runs the fast tier locally (`bun run test:fast`).

import { appendFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { readSuiteDefaultTimeoutMs } from "../preflight/lib";

export type CiEvent = "pull_request" | "merge_group" | "schedule" | "workflow_dispatch";
export type TierKind = "skip" | "docs" | "fast" | "full";

export interface TestPlan {
  tier: TierKind;
  runDocs: boolean;
  runFast: boolean;
  runFormats: boolean;
  formats: number[];
  runFull: boolean;
  macos: boolean;
  reason: string;
}

/**
 * RT3: test files run on a docs-only `merge_group` entry (Ubuntu only).
 * Guarded by `scripts/ci/tier.test.ts`, which scans all `*.test.ts(x)` files for repo doc reads.
 */
export const DOC_TEST_FILES: readonly string[] = [
  "scripts/ci/changelog.test.ts",
  "scripts/ci/extract-readme-install.test.ts",
  "scripts/ci/hygiene.test.ts",
  "scripts/ci/tier.test.ts",
  "scripts/ci/workflows.test.ts",
];

const DEFAULT_ROOT = resolve(import.meta.dir, "../..");

/** Discovers all store-format fixture numbers under `src/kernel/fixtures/format-<n>.sqlite`, sorted ascending. */
export function discoverFormats(repoRoot: string = DEFAULT_ROOT): number[] {
  const dir = join(repoRoot, "src/kernel/fixtures");
  const formats: number[] = [];
  for (const name of readdirSync(dir)) {
    const match = /^format-(\d+)\.sqlite$/.exec(name);
    if (match) formats.push(Number(match[1]));
  }
  return formats.sort((a, b) => a - b);
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * RT2: changes only to `.justai/**`, `**\/*.md` other than `CHANGELOG.md` and `changes/*.md`
 * (excluding `changes/README.md`), or `LICENSE` skip all test legs; a change to `CHANGELOG.md`
 * or a changelog fragment under `changes/` runs the fast leg.
 */
export function isDocOnlyPath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (norm === "") return false;
  if (norm.split("/").includes("..")) return false;
  if (norm.startsWith(".justai/")) return true;
  if (norm === "LICENSE") return true;
  if (norm === "changes/README.md") return true;
  if (norm.startsWith("changes/")) return false;
  if (norm.endsWith(".md") && basename(norm) !== "CHANGELOG.md") return true;
  return false;
}

/**
 * RT2: changes to `src/kernel/**`, `src/server/store/**`, any store fixture, `contract/**`,
 * `.bun-version`, `bun.lock`, or `package.json` widen the fast tier with per-format kernel legs.
 */
export function isWideningPath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (norm === "") return false;
  if (norm.startsWith("src/kernel/")) return true;
  if (norm.startsWith("src/server/store/")) return true;
  if (norm.startsWith("contract/")) return true;
  if (norm === ".bun-version" || norm === "bun.lock" || norm === "package.json") return true;
  if (norm.endsWith(".sqlite")) return true;
  return false;
}

/**
 * RT6: true only when `filePath` is a standalone test file (`*.test.ts` / `*.test.tsx`) outside
 * shared helpers, fixtures, and `src/server/testing/`. Any helper, fixture, doc, or product file
 * returns `false` so local preflight runs the full suite.
 */
export function isTestOnlyPath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (norm === "") return false;
  if (!/\.test\.tsx?$/.test(norm)) return false;
  if (norm.startsWith("src/server/testing/")) return false;
  if (norm.includes("/fixtures/") || norm.startsWith("fixtures/")) return false;
  if (norm.includes("/helpers/") || norm.startsWith("helpers/")) return false;
  if (norm.includes("/node_modules/") || norm.startsWith("node_modules/")) return false;
  return true;
}

/** Computes the CI execution plan for `event` and `changedFiles` (RT1, RT2, RT3). */
export function planFor(event: CiEvent, changedFiles: readonly string[], availableFormats: readonly number[]): TestPlan {
  if (event === "schedule" || event === "workflow_dispatch") {
    return {
      tier: "full",
      runDocs: false,
      runFast: false,
      runFormats: false,
      formats: [],
      runFull: true,
      macos: true,
      reason: `${event}: full suite on Ubuntu and macOS`,
    };
  }

  const files = changedFiles.map(normalizePath).filter(f => f !== "");

  if (event === "merge_group") {
    if (files.length > 0 && files.every(isDocOnlyPath)) {
      return {
        tier: "docs",
        runDocs: true,
        runFast: false,
        runFormats: false,
        formats: [],
        runFull: false,
        macos: false,
        reason: "merge_group: docs-only entry; doc tests on Ubuntu",
      };
    }
    return {
      tier: "full",
      runDocs: false,
      runFast: false,
      runFormats: false,
      formats: [],
      runFull: true,
      macos: true,
      reason: `${event}: full suite on Ubuntu and macOS`,
    };
  }

  if (event !== "pull_request") {
    throw new Error(`Unsupported CI event for tier planning: ${String(event)}`);
  }

  if (files.length > 0 && files.every(isDocOnlyPath)) {
    return {
      tier: "skip",
      runDocs: false,
      runFast: false,
      runFormats: false,
      formats: [],
      runFull: false,
      macos: false,
      reason: "docs-only change; skipping test legs",
    };
  }

  const formats = [...availableFormats].sort((a, b) => a - b);
  if (files.some(isWideningPath) && formats.length > 0) {
    return {
      tier: "fast",
      runDocs: false,
      runFast: true,
      runFormats: true,
      formats,
      runFull: false,
      macos: false,
      reason: `fast leg + ${formats.length} store-format legs (${formats.join(",")})`,
    };
  }

  return {
    tier: "fast",
    runDocs: false,
    runFast: true,
    runFormats: false,
    formats: [],
    runFull: false,
    macos: false,
    reason: "fast leg on Ubuntu",
  };
}

function runGit(args: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", maxBuffer: 32 * 1024 * 1024 });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
  };
}

/** RT2: changed paths of a pull request merge commit (`git diff --no-renames --name-only HEAD^1 HEAD`, with `fetch-depth: 2`). */
export function changedFilesInPr(cwd: string = DEFAULT_ROOT): string[] {
  const diff = runGit(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"], cwd);
  if (diff.exitCode !== 0) {
    throw new Error(`git diff --no-renames --name-only HEAD^1 HEAD failed (exit ${diff.exitCode}): ${diff.stderr.trim()}`);
  }
  return diff.stdout.split("\0").filter(line => line !== "");
}

/**
 * RT3: changed paths of THIS merge_group queue entry only (`HEAD^1..HEAD`, `--no-renames`).
 * Note: GitHub's `merge_group.base_sha` points to `main`, NOT the preceding queued entry when
 * entries are stacked. With squash + `grouping_strategy: ALLGREEN` (RT1), each queue commit on
 * `gh-readonly-queue/` has exactly one parent: the previous entry (or `main`).
 * Returns `null` on any error, root commit, multi-parent merge commit, or empty diff so the caller
 * safely falls back to the full tier.
 */
export function changedFilesInMergeGroup(cwd: string = DEFAULT_ROOT): string[] | null {
  const parents = runGit(["rev-list", "--parents", "-n", "1", "HEAD"], cwd);
  if (parents.exitCode !== 0) return null;
  const shas = parents.stdout.trim().split(/\s+/).filter(Boolean);
  if (shas.length !== 2) return null;

  const diff = runGit(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"], cwd);
  if (diff.exitCode !== 0) return null;

  const files = diff.stdout.split("\0").filter(line => line !== "");
  return files.length > 0 ? files : null;
}

/** RT6: changed and untracked paths on a local developer branch relative to its base (`origin/main` or `main`). Throws if git fails so callers fail closed. */
export function changedFilesLocally(cwd: string = DEFAULT_ROOT, baseRef?: string): string[] {
  if (baseRef !== undefined && (baseRef.trim() === "" || baseRef.startsWith("-"))) {
    throw new Error(`Invalid base ref: ${baseRef}`);
  }
  const candidates = baseRef ? [baseRef] : ["origin/main", "main"];
  let mergeBase: string | null = null;
  for (const ref of candidates) {
    const res = runGit(["merge-base", "HEAD", ref], cwd);
    if (res.exitCode === 0 && res.stdout.trim() !== "") {
      mergeBase = res.stdout.trim();
      break;
    }
  }
  if (mergeBase === null && baseRef !== undefined) {
    throw new Error(`git merge-base HEAD ${baseRef} failed`);
  }
  const files = new Set<string>();
  if (mergeBase !== null) {
    const diff = runGit(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", mergeBase, "--"], cwd);
    if (diff.exitCode !== 0) {
      throw new Error(`git diff --no-renames --name-only ${mergeBase} failed (exit ${diff.exitCode}): ${diff.stderr.trim()}`);
    }
    for (const line of diff.stdout.split("\0")) {
      if (line !== "") files.add(line);
    }
  }
  const untracked = runGit(["-c", "core.quotePath=false", "ls-files", "-z", "--others", "--exclude-standard"], cwd);
  if (untracked.exitCode !== 0) {
    throw new Error(`git ls-files --others failed (exit ${untracked.exitCode}): ${untracked.stderr.trim()}`);
  }
  for (const line of untracked.stdout.split("\0")) {
    const trimmed = line.trim();
    if (trimmed !== "") files.add(trimmed);
  }
  return [...files].sort();
}

export function formatGithubOutputs(plan: TestPlan): string {
  const safeReason = plan.reason.replace(/[\r\n]+/g, " ").trim();
  return [
    `tier=${plan.tier}`,
    `run_docs=${plan.runDocs}`,
    `run_fast=${plan.runFast}`,
    `run_formats=${plan.runFormats}`,
    `formats=${JSON.stringify(plan.formats)}`,
    `run_full=${plan.runFull}`,
    `reason=${safeReason}`,
  ].join("\n") + "\n";
}

function runInherited(cmd: string[], env: Record<string, string | undefined>, cwd: string): number {
  const res = Bun.spawnSync(cmd, { cwd, env, stdout: "inherit", stderr: "inherit", stdin: "inherit" });
  return res.exitCode;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const hasFlag = (name: string): boolean => args.includes(name);

  const repoRoot = DEFAULT_ROOT;
  const formats = discoverFormats(repoRoot);

  if (hasFlag("--run-docs")) {
    const began = Date.now();
    console.log(`[docs] running ${DOC_TEST_FILES.length} doc/hygiene test file(s): ${DOC_TEST_FILES.join(", ")}`);
    const code = runInherited(["bun", "run", "test", ...DOC_TEST_FILES], { ...process.env, ATOM_TEST_TIER: "fast" }, repoRoot);
    if (code !== 0) process.exit(code);
    const elapsed = ((Date.now() - began) / 1000).toFixed(1);
    console.log(`[docs] passed in ${elapsed}s`);
    process.exit(0);
  }

  if (hasFlag("--run")) {
    const files = changedFilesLocally(repoRoot, flag("--base"));
    const plan = planFor("pull_request", files, formats);
    console.log(`[test:fast] plan: ${plan.tier} (${plan.reason})`);
    if (plan.tier === "skip") {
      console.log("[test:fast] docs-only change; nothing to run.");
      process.exit(0);
    }
    const began = Date.now();
    let code = runInherited(["bun", "run", "typecheck"], process.env, repoRoot);
    if (code !== 0) process.exit(code);

    code = runInherited(["bun", "run", "test"], { ...process.env, ATOM_TEST_TIER: "fast", ATOM_TEST_FORMATS: undefined }, repoRoot);
    if (code !== 0) process.exit(code);

    const suiteTimeoutMs = readSuiteDefaultTimeoutMs(repoRoot);
    for (const fmt of plan.formats) {
      console.log(`[test:fast] widened store-format leg: format ${fmt}`);
      code = runInherited(
        ["bun", "test", `--timeout=${suiteTimeoutMs}`, "src/kernel/kernel.test.ts"],
        { ...process.env, ATOM_TEST_TIER: "fast", ATOM_TEST_FORMATS: String(fmt) },
        repoRoot,
      );
      if (code !== 0) process.exit(code);
    }
    const elapsed = ((Date.now() - began) / 1000).toFixed(1);
    console.log(`[test:fast] passed in ${elapsed}s`);
    process.exit(0);
  }

  const rawEvent = flag("--event") ?? process.env.GITHUB_EVENT_NAME ?? "pull_request";
  if (rawEvent !== "pull_request" && rawEvent !== "merge_group" && rawEvent !== "schedule" && rawEvent !== "workflow_dispatch") {
    console.error(`Unsupported CI event: ${rawEvent}`);
    process.exit(1);
  }

  let changed: string[] = [];
  if (rawEvent === "pull_request") {
    changed = changedFilesInPr(repoRoot);
  } else if (rawEvent === "merge_group") {
    const mgFiles = changedFilesInMergeGroup(repoRoot);
    if (mgFiles === null) {
      console.error("[tier] merge_group diff unavailable, empty, or multi-parent; falling back to full tier");
      changed = [];
    } else {
      changed = mgFiles;
    }
  }
  const plan = planFor(rawEvent, changed, formats);

  const outFile = flag("--github-output") ?? process.env.GITHUB_OUTPUT;
  if (outFile) {
    appendFileSync(outFile, formatGithubOutputs(plan), "utf8");
  }
  console.log(JSON.stringify(plan));
}

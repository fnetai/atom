#!/usr/bin/env bun
// RT10: PR changelog fragment gate run in `test.yml` (`plan` job on `pull_request`) and locally (`--local`).
// - Refuses direct edits to `CHANGELOG.md` outside release-cut PRs (`release/*` branch, `release` label, or `Changelog: release`).
// - Refuses PRs touching user-visible paths without a valid `changes/<issue-or-pr>.md` fragment,
//   unless explicitly opted out via the `no-changelog` label or a `Changelog: none` line in the PR body.
// - Validates every added/modified file under `changes/`.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { FRAGMENT_DIR_NAME, isChangelogFragmentPath, parseChangelogFragment } from "../release/train";

const DEFAULT_ROOT = resolve(import.meta.dir, "../..");

export interface ChangedFileEntry {
  /** Single-letter git status (`A`, `M`, `D`, `T`, etc.). */
  status: string;
  /** Repo-relative POSIX path. */
  path: string;
}

export interface ChangelogPrInput {
  changedFiles: readonly ChangedFileEntry[];
  repoRoot?: string;
  labels?: readonly string[];
  prBody?: string;
  headRef?: string;
}

export interface ChangelogPrResult {
  ok: boolean;
  errors: string[];
  reason: string;
  userVisibleFiles: string[];
  fragmentsChecked: string[];
  optOut: "label" | "body" | null;
  releaseCut: boolean;
}

const NO_CHANGELOG_LINE_RE = /^Changelog:\s*none(?:\s*(?:\([^)]+\)|[—–:-]\s*.+))?\s*$/im;
const RELEASE_CHANGELOG_LINE_RE = /^Changelog:\s*release(?:\s*(?:\([^)]+\)|[—–:-]\s*.+))?\s*$/im;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function stripFencedCodeBlocks(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

/** RT10: returns true if `filePath` is a user-visible product/packaging/runtime path that requires a changelog fragment. */
export function isUserVisiblePath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (norm === "") return false;
  // Test files, test helpers, and store test fixtures are never user-visible on their own.
  if (norm.endsWith(".test.ts") || norm.endsWith(".test.tsx")) return false;
  if (norm.startsWith("src/server/testing/")) return false;
  if (norm.startsWith("src/kernel/fixtures/")) return false;
  // Product code, built-in apps, seed, assets, macOS/installer packaging, container, and runtime/dependency pins.
  if (norm.startsWith("src/")) return true;
  if (norm.startsWith("apps/")) return true;
  if (norm.startsWith("seed/")) return true;
  if (norm.startsWith("assets/")) return true;
  if (norm.startsWith("packaging/")) return true;
  if (norm === "install.sh" || norm === "Dockerfile") return true;
  if (norm === "package.json" || norm === "bun.lock" || norm === ".bun-version") return true;
  return false;
}

/** Returns true if a PR body contains a standalone `Changelog: none` opt-out line outside fenced code blocks. */
export function hasNoChangelogTrailer(prBody: string): boolean {
  return NO_CHANGELOG_LINE_RE.test(stripFencedCodeBlocks(prBody));
}

/** Returns true if a PR body contains a standalone `Changelog: release` line outside fenced code blocks. */
export function hasReleaseChangelogTrailer(prBody: string): boolean {
  return RELEASE_CHANGELOG_LINE_RE.test(stripFencedCodeBlocks(prBody));
}

/** Evaluates RT10 changelog fragment rules for a pull request. */
export function evaluateChangelogPr(input: ChangelogPrInput): ChangelogPrResult {
  const repoRoot = input.repoRoot ?? DEFAULT_ROOT;
  const labelsLower = new Set((input.labels ?? []).map(l => l.trim().toLowerCase()).filter(Boolean));
  const prBody = input.prBody ?? "";
  const headRef = (input.headRef ?? "").trim();

  const hasNoChangelogLabel = labelsLower.has("no-changelog");
  const hasNoChangelogBody = hasNoChangelogTrailer(prBody);
  const optOut: "label" | "body" | null = hasNoChangelogLabel ? "label" : hasNoChangelogBody ? "body" : null;

  const releaseCut =
    headRef.startsWith("release/") ||
    labelsLower.has("release") ||
    hasReleaseChangelogTrailer(prBody);

  const errors: string[] = [];
  const userVisibleFiles: string[] = [];
  const addedOrModifiedFragments: string[] = [];
  const deletedFragments: string[] = [];
  let touchesChangelog = false;

  for (const rawEntry of input.changedFiles) {
    const status = rawEntry.status.trim().toUpperCase().slice(0, 1);
    const norm = normalizePath(rawEntry.path);
    if (norm === "") continue;

    if (norm === "CHANGELOG.md") {
      touchesChangelog = true;
      if (status === "D") {
        errors.push("RT10: CHANGELOG.md must not be deleted.");
      }
      continue;
    }

    if (norm === `${FRAGMENT_DIR_NAME}/README.md`) {
      if (status === "D") {
        errors.push(`RT10: ${FRAGMENT_DIR_NAME}/README.md must not be deleted.`);
      } else {
        const readmeAbs = join(repoRoot, norm);
        if (!existsSync(readmeAbs) || !lstatSync(readmeAbs).isFile()) {
          errors.push(`RT10: ${FRAGMENT_DIR_NAME}/README.md must be a regular file.`);
        }
      }
      continue;
    }

    if (norm.startsWith(`${FRAGMENT_DIR_NAME}/`)) {
      if (status === "D") {
        if (isChangelogFragmentPath(norm)) {
          deletedFragments.push(norm);
        }
        continue;
      }
      if (!isChangelogFragmentPath(norm)) {
        errors.push(`RT10: invalid path under ${FRAGMENT_DIR_NAME}/: '${norm}' (expected a flat file ${FRAGMENT_DIR_NAME}/<issue-or-pr>.md).`);
        continue;
      }
      addedOrModifiedFragments.push(norm);
      const abs = join(repoRoot, norm);
      if (!existsSync(abs)) {
        errors.push(`RT10: changelog fragment '${norm}' does not exist on disk.`);
        continue;
      }
      const stat = lstatSync(abs);
      if (!stat.isFile()) {
        errors.push(`RT10: changelog fragment '${norm}' must be a regular file.`);
        continue;
      }
      try {
        parseChangelogFragment(basename(norm), readFileSync(abs, "utf8"));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }

    if (isUserVisiblePath(norm)) {
      userVisibleFiles.push(norm);
    }
  }

  if (deletedFragments.length > 0) {
    if (!releaseCut) {
      errors.push(
        `RT10: only release-cut PRs (branch 'release/*', label 'release', or 'Changelog: release') may delete changelog fragments (${deletedFragments.join(", ")}).`,
      );
    }
    if (!touchesChangelog) {
      errors.push(
        `RT10: deleting changelog fragments (${deletedFragments.join(", ")}) requires folding them into CHANGELOG.md in the same release PR.`,
      );
    }
  }

  if (touchesChangelog) {
    if (!releaseCut) {
      errors.push(
        "RT10: direct edits to CHANGELOG.md are forbidden in feature/fix PRs. Add a fragment under changes/<issue-or-pr>.md instead (or mark a release-cut PR with branch 'release/*', label 'release', or 'Changelog: release').",
      );
    }
    if (userVisibleFiles.length > 0) {
      const sample = userVisibleFiles.slice(0, 5).join(", ");
      const more = userVisibleFiles.length > 5 ? ` (+${userVisibleFiles.length - 5} more)` : "";
      errors.push(
        `RT10: a release-cut PR that edits CHANGELOG.md must not mix user-visible code changes (${sample}${more}).`,
      );
    }
    if (addedOrModifiedFragments.length > 0) {
      errors.push(
        `RT10: a release-cut PR that edits CHANGELOG.md must not add or modify fragments under ${FRAGMENT_DIR_NAME}/ (${addedOrModifiedFragments.join(", ")}).`,
      );
    }
    const changelogAbs = join(repoRoot, "CHANGELOG.md");
    if (!existsSync(changelogAbs)) {
      if (!errors.some(e => e.includes("CHANGELOG.md must not be deleted"))) {
        errors.push("RT10: CHANGELOG.md does not exist on disk.");
      }
    } else if (!lstatSync(changelogAbs).isFile()) {
      errors.push("RT10: CHANGELOG.md must be a regular file.");
    } else {
      const rawChangelog = readFileSync(changelogAbs, "utf8");
      if (/^## Unreleased\s*$/m.test(rawChangelog)) {
        errors.push("RT10: CHANGELOG.md must not contain a '## Unreleased' section; use changes/<issue-or-pr>.md fragments instead.");
      }
    }
  }

  if (userVisibleFiles.length > 0 && addedOrModifiedFragments.length === 0 && optOut === null) {
    const sample = userVisibleFiles.slice(0, 5).join(", ");
    const more = userVisibleFiles.length > 5 ? ` (+${userVisibleFiles.length - 5} more)` : "";
    errors.push(
      `RT10: user-visible paths changed (${sample}${more}) without a changelog fragment under changes/<issue-or-pr>.md. ` +
        `Add a fragment file with one or more '- <text>' bullets, or opt out an internal-only PR with the 'no-changelog' label or a 'Changelog: none — <reason>' line in the PR description.`,
    );
  }

  let reason: string;
  if (errors.length > 0) {
    reason = `failed (${errors.length} violation${errors.length === 1 ? "" : "s"})`;
  } else if (touchesChangelog) {
    reason = `release-cut PR (${deletedFragments.length} fragment${deletedFragments.length === 1 ? "" : "s"} folded into CHANGELOG.md)`;
  } else if (addedOrModifiedFragments.length > 0) {
    reason = `valid changelog fragment (${addedOrModifiedFragments.join(", ")})`;
  } else if (userVisibleFiles.length > 0 && optOut !== null) {
    reason = `opted out via ${optOut === "label" ? "'no-changelog' label" : "'Changelog: none' PR body line"}`;
  } else {
    reason = "no user-visible paths changed";
  }

  return {
    ok: errors.length === 0,
    errors,
    reason,
    userVisibleFiles,
    fragmentsChecked: addedOrModifiedFragments,
    optOut,
    releaseCut,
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

function parseNameStatusZ(raw: string): ChangedFileEntry[] {
  const tokens = raw.split("\0");
  const out: ChangedFileEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]!.trim();
    const path = tokens[i + 1]!;
    if (status === "" || path === "") continue;
    out.push({ status, path });
  }
  return out;
}

/** RT10: changed paths + statuses on a GitHub pull_request merge commit (`HEAD^1..HEAD`, fetched 2 deep). */
export function changedFilesWithStatusInPr(cwd: string = DEFAULT_ROOT): ChangedFileEntry[] {
  const diff = runGit(["-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", "-z", "HEAD^1", "HEAD", "--"], cwd);
  if (diff.exitCode !== 0) {
    throw new Error(`git diff --name-status HEAD^1 HEAD failed (exit ${diff.exitCode}): ${diff.stderr.trim()}`);
  }
  return parseNameStatusZ(diff.stdout);
}

/** Local branch changed + untracked paths + statuses relative to `baseRef` (`origin/main` or `main`). */
export function changedFilesWithStatusLocally(cwd: string = DEFAULT_ROOT, baseRef?: string): ChangedFileEntry[] {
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
  const byPath = new Map<string, string>();
  if (mergeBase !== null) {
    const diff = runGit(["-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", "-z", mergeBase, "--"], cwd);
    if (diff.exitCode === 0) {
      for (const entry of parseNameStatusZ(diff.stdout)) {
        byPath.set(entry.path, entry.status);
      }
    }
  }
  const untracked = runGit(["-c", "core.quotePath=false", "ls-files", "-z", "--others", "--exclude-standard"], cwd);
  if (untracked.exitCode === 0) {
    for (const raw of untracked.stdout.split("\0")) {
      if (raw !== "" && !byPath.has(raw)) byPath.set(raw, "A");
    }
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, status]) => ({ status, path }));
}

/** Safely extracts PR labels, body, and head branch ref from GitHub Actions' `GITHUB_EVENT_PATH` JSON. */
export function parsePullRequestEvent(eventJson: unknown): { labels: string[]; prBody: string; headRef: string } {
  if (!eventJson || typeof eventJson !== "object") {
    return { labels: [], prBody: "", headRef: "" };
  }
  const pr = (eventJson as { pull_request?: unknown }).pull_request;
  if (!pr || typeof pr !== "object") {
    return { labels: [], prBody: "", headRef: "" };
  }
  const obj = pr as {
    body?: unknown;
    head?: { ref?: unknown };
    labels?: Array<{ name?: unknown }>;
  };
  const prBody = typeof obj.body === "string" ? obj.body : "";
  const headRef = typeof obj.head?.ref === "string" ? obj.head.ref : "";
  const labels = Array.isArray(obj.labels)
    ? obj.labels.map(l => (typeof l?.name === "string" ? l.name : "")).filter(Boolean)
    : [];
  return { labels, prBody, headRef };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const flagsAll = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && i + 1 < args.length) out.push(args[i + 1]!);
    }
    return out;
  };

  const repoRoot = flag("--repo-root") ?? DEFAULT_ROOT;
  const isLocal = args.includes("--local");
  const eventPath = flag("--event-path") ?? (!isLocal ? process.env.GITHUB_EVENT_PATH : undefined);

  let labels: string[] = flagsAll("--label");
  let prBody = flag("--body") ?? "";
  let headRef = flag("--head-ref") ?? "";

  const bodyFile = flag("--body-file");
  if (bodyFile) {
    prBody = readFileSync(bodyFile, "utf8");
  }

  if (eventPath && existsSync(eventPath)) {
    const parsed = parsePullRequestEvent(JSON.parse(readFileSync(eventPath, "utf8")));
    if (labels.length === 0) labels = parsed.labels;
    if (prBody === "") prBody = parsed.prBody;
    if (headRef === "") headRef = parsed.headRef;
  }

  if (isLocal && headRef === "") {
    const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
    if (branchRes.exitCode === 0) headRef = branchRes.stdout.trim();
  }

  try {
    const changedFiles = isLocal
      ? changedFilesWithStatusLocally(repoRoot, flag("--base"))
      : changedFilesWithStatusInPr(repoRoot);
    const result = evaluateChangelogPr({ changedFiles, repoRoot, labels, prBody, headRef });
    if (!result.ok) {
      for (const err of result.errors) console.error(err);
      process.exit(1);
    }
    console.log(`[changelog] OK: ${result.reason}`);
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

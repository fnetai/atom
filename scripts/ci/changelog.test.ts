// RT10: tests for `scripts/ci/changelog.ts` (per-PR changelog fragments gate).

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateChangelogPr,
  hasNoChangelogTrailer,
  hasReleaseChangelogTrailer,
  isUserVisiblePath,
  parsePullRequestEvent,
} from "./changelog";

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "atom-changelog-pr-"));
  mkdirSync(join(dir, "changes"), { recursive: true });
  writeFileSync(join(dir, "changes/README.md"), "# Changelog fragments\n", "utf8");
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0-beta.7\n\n- Existing release.\n", "utf8");
  return dir;
}

describe("RT10: scripts/ci/changelog.ts", () => {
  test("classifies user-visible vs non-user-visible paths accurately", () => {
    for (const p of [
      "src/cli/main.ts",
      "src/shell/views/home.tsx",
      "src/server/activity/runs.ts",
      "apps/markdown/index.tsx",
      "seed/types.json",
      "assets/icon.svg",
      "packaging/macos/notify/main.swift",
      "install.sh",
      "Dockerfile",
      "package.json",
      "bun.lock",
      ".bun-version",
    ]) {
      expect(isUserVisiblePath(p)).toBe(true);
    }

    for (const p of [
      "src/server/shell-people.test.ts",
      "src/shell/views/home.test.tsx",
      "src/cli/release.test.ts",
      "src/server/testing/chrome.ts",
      "src/kernel/fixtures/format-10.sqlite",
      "scripts/ci/changelog.ts",
      "scripts/release/train.ts",
      ".github/workflows/test.yml",
      ".justai/expert/contract/the-release-trains.md",
      "README.md",
      "CLAUDE.md",
      "CHANGELOG.md",
      "changes/221.md",
      "changes/README.md",
      "bench/targets.ts",
      "contract/model.ts",
    ]) {
      expect(isUserVisiblePath(p)).toBe(false);
    }
  });

  test("parses Changelog: none and Changelog: release trailers outside fenced code blocks (including CRLF)", () => {
    expect(hasNoChangelogTrailer("Summary\r\n\r\nChangelog: none\r\n")).toBe(true);
    expect(hasNoChangelogTrailer("Changelog: none — internal refactor")).toBe(true);
    expect(hasNoChangelogTrailer("Changelog: none (test-only helper)")).toBe(true);
    expect(hasNoChangelogTrailer("```md\nChangelog: none\n```\n")).toBe(false);
    expect(hasNoChangelogTrailer("Mentions `Changelog: none` inline.")).toBe(false);

    expect(hasReleaseChangelogTrailer("Summary\r\n\r\nChangelog: release\r\n")).toBe(true);
    expect(hasReleaseChangelogTrailer("Changelog: release — cut 0.1.0-beta.8")).toBe(true);
    expect(hasReleaseChangelogTrailer("```md\nChangelog: release\n```\n")).toBe(false);
  });

  test("refuses user-visible PR without a fragment unless opted out via label or PR body line", () => {
    const repo = makeTempRepo();
    try {
      const missing = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "M", path: "src/cli/main.ts" }],
      });
      expect(missing.ok).toBe(false);
      expect(missing.errors[0]).toContain("without a changelog fragment");

      // Opt-out via `no-changelog` label
      const byLabel = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "M", path: "src/cli/main.ts" }],
        labels: ["no-changelog"],
      });
      expect(byLabel.ok).toBe(true);
      expect(byLabel.optOut).toBe("label");

      // Opt-out via `Changelog: none` line in PR body
      const byBody = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "M", path: "src/cli/main.ts" }],
        prBody: "## Summary\r\nRefactor helper.\r\n\r\nChangelog: none — internal refactor\r\n",
      });
      expect(byBody.ok).toBe(true);
      expect(byBody.optOut).toBe("body");

      // Valid fragment satisfies user-visible PR
      writeFileSync(join(repo, "changes/221.md"), "Fixes: #221\n\n- Fixed helper registration cleanup.\n", "utf8");
      const withFragment = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "src/cli/main.ts" },
          { status: "A", path: "changes/221.md" },
        ],
      });
      expect(withFragment.ok).toBe(true);
      expect(withFragment.fragmentsChecked).toEqual(["changes/221.md"]);

      // Invalid fragment content fails even when user-visible PR has a fragment file
      writeFileSync(join(repo, "changes/222.md"), "## Bad heading\n\n- Bullet.\n", "utf8");
      const badFragment = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "src/cli/main.ts" },
          { status: "A", path: "changes/222.md" },
        ],
      });
      expect(badFragment.ok).toBe(false);
      expect(badFragment.errors[0]).toContain("Markdown headings");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("refuses direct CHANGELOG.md edits in feature PRs, allows release-cut PRs folding fragments without product code", () => {
    const repo = makeTempRepo();
    try {
      // Feature PR editing CHANGELOG.md directly -> refused (even with no-changelog label!)
      const direct = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "src/cli/main.ts" },
          { status: "M", path: "CHANGELOG.md" },
        ],
        labels: ["no-changelog"],
      });
      expect(direct.ok).toBe(false);
      expect(direct.errors.some(e => e.includes("direct edits to CHANGELOG.md are forbidden"))).toBe(true);

      // Even with `release` label, mixing user-visible code + CHANGELOG.md is refused!
      const mixedRelease = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "src/cli/main.ts" },
          { status: "M", path: "CHANGELOG.md" },
        ],
        labels: ["release"],
        headRef: "release/0.1.0-beta.8",
      });
      expect(mixedRelease.ok).toBe(false);
      expect(mixedRelease.errors.some(e => e.includes("must not mix user-visible code"))).toBe(true);

      // Clean release-cut PR via `release/*` branch, `release` label alone, or `Changelog: release` body alone -> passes
      for (const relCtx of [
        { headRef: "release/0.1.0-beta.8" },
        { labels: ["release"] },
        { prBody: "Cut beta.\r\n\r\nChangelog: release — beta 8" },
      ]) {
        const cleanRelease = evaluateChangelogPr({
          repoRoot: repo,
          changedFiles: [
            { status: "M", path: "CHANGELOG.md" },
            { status: "D", path: "changes/221.md" },
            { status: "D", path: "changes/225.md" },
          ],
          ...relCtx,
        });
        expect(cleanRelease.ok).toBe(true);
        expect(cleanRelease.releaseCut).toBe(true);
      }

      // Release-cut PR adding/modifying a fragment alongside CHANGELOG.md -> refused
      writeFileSync(join(repo, "changes/229.md"), "- New fragment.\n", "utf8");
      const releaseAddingFragment = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "CHANGELOG.md" },
          { status: "A", path: "changes/229.md" },
        ],
        headRef: "release/0.1.0-beta.8",
      });
      expect(releaseAddingFragment.ok).toBe(false);
      expect(releaseAddingFragment.errors.some(e => e.includes("must not add or modify fragments"))).toBe(true);

      // Deleting or symlinking CHANGELOG.md -> refused even on a release-cut PR
      unlinkSync(join(repo, "CHANGELOG.md"));
      const deletedChangelog = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "D", path: "CHANGELOG.md" },
          { status: "D", path: "changes/221.md" },
        ],
        headRef: "release/0.1.0-beta.8",
      });
      expect(deletedChangelog.ok).toBe(false);
      expect(deletedChangelog.errors.some(e => e.includes("CHANGELOG.md must not be deleted"))).toBe(true);

      symlinkSync(join(repo, "changes/README.md"), join(repo, "CHANGELOG.md"));
      const symlinkChangelog = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "T", path: "CHANGELOG.md" }],
        headRef: "release/0.1.0-beta.8",
      });
      expect(symlinkChangelog.ok).toBe(false);
      expect(symlinkChangelog.errors.some(e => e.includes("CHANGELOG.md must be a regular file"))).toBe(true);
      unlinkSync(join(repo, "CHANGELOG.md"));
      writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0-beta.7\n\n- Existing release.\n", "utf8");

      // Deleting fragments without editing CHANGELOG.md -> refused
      const deleteWithoutFold = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "D", path: "changes/221.md" }],
        headRef: "release/0.1.0-beta.8",
      });
      expect(deleteWithoutFold.ok).toBe(false);
      expect(deleteWithoutFold.errors.some(e => e.includes("requires folding them into CHANGELOG.md"))).toBe(true);

      // Deleting fragments on a non-release PR -> refused
      const featureDelete = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "D", path: "changes/221.md" }],
        headRef: "fix/something",
      });
      expect(featureDelete.ok).toBe(false);
      expect(featureDelete.errors.some(e => e.includes("only release-cut PRs"))).toBe(true);

      // Re-introducing ## Unreleased into CHANGELOG.md -> refused even on a release PR
      writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.7\n\n- Old.\n", "utf8");
      const unreleased = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "M", path: "CHANGELOG.md" }],
        headRef: "release/0.1.0-beta.8",
      });
      expect(unreleased.ok).toBe(false);
      expect(unreleased.errors.some(e => e.includes("## Unreleased"))).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("allows internal/docs/test-only PRs without fragments and rejects invalid paths under changes/", () => {
    const repo = makeTempRepo();
    try {
      const testOnly = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "src/server/shell-people.test.ts" },
          { status: "M", path: ".justai/expert/how-is-a-change-made.md" },
          { status: "M", path: "changes/README.md" },
        ],
      });
      expect(testOnly.ok).toBe(true);

      const stray = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "A", path: "changes/nested/221.md" }],
      });
      expect(stray.ok).toBe(false);
      expect(stray.errors[0]).toContain("invalid path under changes/");

      // Lowercase changes/readme.md and trailing-space paths are rejected (never silently trimmed/ignored).
      const lowerReadme = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "A", path: "changes/readme.md" }],
      });
      expect(lowerReadme.ok).toBe(false);
      expect(lowerReadme.errors[0]).toContain("invalid path under changes/");

      writeFileSync(join(repo, "changes/221.md"), "- Valid.\n", "utf8");
      const trailingSpace = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "A", path: "changes/221.md " }],
      });
      expect(trailingSpace.ok).toBe(false);
      expect(trailingSpace.errors[0]).toContain("invalid path under changes/");

      // Invalid fragment content fails even on a docs-only PR with zero user-visible files.
      writeFileSync(join(repo, "changes/222.md"), "No dash prefix.\n", "utf8");
      const docsWithBadFragment = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [
          { status: "M", path: "README.md" },
          { status: "A", path: "changes/222.md" },
        ],
      });
      expect(docsWithBadFragment.ok).toBe(false);
      expect(docsWithBadFragment.errors[0]).toContain("must be a '- <text>' bullet");

      // Symlinked fragment under changes/ is rejected (lstatSync, never statSync).
      symlinkSync(join(repo, "changes/221.md"), join(repo, "changes/223.md"));
      const symlinkFragment = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "A", path: "changes/223.md" }],
      });
      expect(symlinkFragment.ok).toBe(false);
      expect(symlinkFragment.errors[0]).toContain("must be a regular file");

      // Deleting or symlinking changes/README.md is rejected on PRs.
      const deletedReadme = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "D", path: "changes/README.md" }],
      });
      expect(deletedReadme.ok).toBe(false);
      expect(deletedReadme.errors[0]).toContain("changes/README.md must not be deleted");

      unlinkSync(join(repo, "changes/README.md"));
      symlinkSync(join(repo, "changes/221.md"), join(repo, "changes/README.md"));
      const symlinkReadme = evaluateChangelogPr({
        repoRoot: repo,
        changedFiles: [{ status: "T", path: "changes/README.md" }],
      });
      expect(symlinkReadme.ok).toBe(false);
      expect(symlinkReadme.errors[0]).toContain("changes/README.md must be a regular file");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("parsePullRequestEvent safely reads labels, body, and headRef from GitHub event JSON", () => {
    expect(
      parsePullRequestEvent({
        pull_request: {
          body: "Hello\r\nChangelog: none",
          head: { ref: "release/0.1.0-beta.8" },
          labels: [{ name: "no-changelog" }, { name: "release" }],
        },
      }),
    ).toEqual({
      labels: ["no-changelog", "release"],
      prBody: "Hello\r\nChangelog: none",
      headRef: "release/0.1.0-beta.8",
    });
    expect(parsePullRequestEvent(null)).toEqual({ labels: [], prBody: "", headRef: "" });
  });

  test("CLI end-to-end on real git PR merge commit with --event-path and --local", () => {
    const scratch = mkdtempSync(join(tmpdir(), "atom-changelog-cli-"));
    const scriptPath = resolve(import.meta.dir, "changelog.ts");
    try {
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: scratch,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.invalid",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.invalid",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
      };
      git("init", "-q", "-b", "main");
      mkdirSync(join(scratch, "src/cli"), { recursive: true });
      mkdirSync(join(scratch, "changes"), { recursive: true });
      writeFileSync(join(scratch, "src/cli/main.ts"), "export const v = 1;\n", "utf8");
      writeFileSync(join(scratch, "changes/README.md"), "# Fragments\n", "utf8");
      writeFileSync(join(scratch, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0-beta.7\n\n- Old.\n", "utf8");
      git("add", ".");
      git("commit", "-q", "-m", "init");

      // Create PR branch modifying src/cli/main.ts without a fragment
      git("checkout", "-q", "-b", "feat/demo");
      writeFileSync(join(scratch, "src/cli/main.ts"), "export const v = 2;\n", "utf8");
      git("add", "src/cli/main.ts");
      git("commit", "-q", "-m", "feat: bump v");

      // Local check without fragment -> fails
      const failLocal = Bun.spawnSync(["bun", scriptPath, "--local", "--base", "main", "--repo-root", scratch], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(failLocal.exitCode).toBe(1);
      expect(failLocal.stderr.toString("utf8")).toContain("without a changelog fragment");

      // Simulate GitHub PR merge commit (`HEAD^1` = main, `HEAD^2` = feat/demo) with `no-changelog` event JSON -> passes
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "feat/demo", "-m", "Merge feat/demo");
      const eventFile = join(scratch, "event.json");
      writeFileSync(
        eventFile,
        JSON.stringify({ pull_request: { body: "Internal.\r\n\r\nChangelog: none", head: { ref: "feat/demo" }, labels: [] } }),
        "utf8",
      );
      const passPr = Bun.spawnSync(["bun", scriptPath, "--repo-root", scratch, "--event-path", eventFile], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(passPr.exitCode).toBe(0);
      expect(passPr.stdout.toString("utf8")).toContain("opted out");

      // Without opt-out in event JSON -> fails
      writeFileSync(
        eventFile,
        JSON.stringify({ pull_request: { body: "No opt out.", head: { ref: "feat/demo" }, labels: [] } }),
        "utf8",
      );
      const failPr = Bun.spawnSync(["bun", scriptPath, "--repo-root", scratch, "--event-path", eventFile], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(failPr.exitCode).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// RT8, RT9, RT10: tests for `scripts/release/train.ts`.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildReleaseMetadata } from "./build-release";
import { makeReleaseKeys } from "./make-keys";
import {
  compareNatural,
  evaluateTrain,
  extractReleaseChanges,
  FIXES_LINE_RE,
  foldChangelogFragments,
  isChangelogFragmentPath,
  isValidFragmentFilename,
  listChangelogFragments,
  parseChangelogFragment,
  parseReleaseTag,
  SEVEN_DAYS_MS,
  validateAnnotatedTag,
  type OpenBlocker,
  type PublishedRelease,
  type TrainApi,
} from "./train";
import { expectedAssetForTarget, RELEASE_TARGETS, type ReleaseManifest, type ReleaseTarget } from "../../src/cli/release";

const SHA_MAIN = "1".repeat(40);
const SHA_OTHER = "2".repeat(40);
const NOW = new Date("2026-12-20T12:00:00.000Z");

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function makeApi(overrides: Partial<TrainApi> = {}): TrainApi {
  return {
    async compare() {
      return "identical";
    },
    async listReleases(): Promise<PublishedRelease[]> {
      return [];
    },
    async resolveTagCommit() {
      return SHA_MAIN;
    },
    async listReleaseBlockers(): Promise<OpenBlocker[]> {
      return [];
    },
    ...overrides,
  };
}

describe("RT8, RT9, RT10: scripts/release/train.ts", () => {
  test("parses stable and beta release tags and rejects invalid tags", () => {
    expect(parseReleaseTag("v0.2.0")).toEqual({ tag: "v0.2.0", version: "0.2.0", channel: "stable" });
    expect(parseReleaseTag("v0.2.0-beta.3")).toEqual({ tag: "v0.2.0-beta.3", version: "0.2.0-beta.3", channel: "beta" });
    expect(() => parseReleaseTag("v0.2.0-alpha.1")).toThrow(/Invalid release tag/);
    expect(() => parseReleaseTag("dev-12")).toThrow(/Invalid release tag/);
  });

  test("RT10: refuses lightweight tag, empty message, wrong heading, and heading-only message; strips headings for changes", () => {
    expect(() => validateAnnotatedTag("commit", "## 0.2.0-beta.1\n\n- Added feature", "0.2.0-beta.1")).toThrow(/annotated tag/);
    expect(() => validateAnnotatedTag("tag", "", "0.2.0-beta.1")).toThrow(/empty/);
    expect(() => validateAnnotatedTag("tag", "## 0.1.9-beta.1\n\n- Wrong version", "0.2.0-beta.1")).toThrow(/must begin with '## 0.2.0-beta.1'/);
    expect(() => validateAnnotatedTag("tag", "## 0.2.0-beta.1\n\n### Only headings", "0.2.0-beta.1")).toThrow(/no notes/);

    const msg = "## 0.2.0\n\n## 0.2.0-beta.2\n\n- Second fix.\n\n## 0.2.0-beta.1\n\n- First change.\n";
    const ok = validateAnnotatedTag("tag", msg, "0.2.0");
    expect(ok.notes).toBe(msg.trim());
    expect(ok.changes).toBe("- Second fix.\n\n- First change.");
    expect(extractReleaseChanges("## 1.0.0\n\n- Hello\n")).toBe("- Hello");

    // Signed annotated tag PGP signature block is stripped cleanly.
    const signed = "## 0.2.0-beta.1\n\n- Signed change.\n-----BEGIN PGP SIGNATURE-----\nabc123\n-----END PGP SIGNATURE-----\n";
    expect(validateAnnotatedTag("tag", signed, "0.2.0-beta.1").changes).toBe("- Signed change.");
  });

  test("RT8: beta requires commit on main (compare/main...<sha> is behind or identical)", async () => {
    const msg = "## 0.2.0-beta.1\n\n- First beta.";
    for (const status of ["behind", "identical"]) {
      const res = await evaluateTrain({
        tag: "v0.2.0-beta.1",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: msg,
        now: NOW,
        api: makeApi({ async compare(base, head) { expect(base).toBe("main"); expect(head).toBe(SHA_MAIN); return status; } }),
      });
      expect(res.channel).toBe("beta");
    }
    for (const status of ["ahead", "diverged"]) {
      await expect(
        evaluateTrain({
          tag: "v0.2.0-beta.1",
          commitSha: SHA_MAIN,
          tagType: "tag",
          message: msg,
          now: NOW,
          api: makeApi({ async compare() { return status; } }),
        }),
      ).rejects.toThrow(/not on main/);
    }
  });

  test("RT8: beta enforces 7-day cadence by published_at unless Fixes: #<issue> is present", async () => {
    const recentBeta: PublishedRelease = {
      tag_name: "v0.2.0-beta.1",
      draft: false,
      prerelease: true,
      published_at: daysAgo(3),
    };
    const oldBeta: PublishedRelease = {
      tag_name: "v0.2.0-beta.1",
      draft: false,
      prerelease: true,
      published_at: new Date(NOW.getTime() - SEVEN_DAYS_MS).toISOString(),
    };

    // 3 days ago without Fixes -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.0-beta.2",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: "## 0.2.0-beta.2\n\n- Routine tweak.",
        now: NOW,
        api: makeApi({ async listReleases() { return [recentBeta]; } }),
      }),
    ).rejects.toThrow(/< 7 days/);

    // 3 days ago WITH Fixes: #142 -> allowed
    const withFixes = await evaluateTrain({
      tag: "v0.2.0-beta.2",
      commitSha: SHA_MAIN,
      tagType: "tag",
      message: "## 0.2.0-beta.2\n\n- Fix crash on start.\n\nFixes: #142",
      now: NOW,
      api: makeApi({ async listReleases() { return [recentBeta]; } }),
    });
    expect(withFixes.override).toBe("fixes");

    // Exactly 7 days ago -> allowed
    const afterWeek = await evaluateTrain({
      tag: "v0.2.0-beta.2",
      commitSha: SHA_MAIN,
      tagType: "tag",
      message: "## 0.2.0-beta.2\n\n- Weekly beta.",
      now: NOW,
      api: makeApi({ async listReleases() { return [oldBeta]; } }),
    });
    expect(afterWeek.override).toBeNull();
  });

  test("RT9: stable requires newest beta's commit, >= 7 days since published_at, on main, and no release-blocker", async () => {
    const msg = "## 0.2.0\n\n## 0.2.0-beta.2\n\n- Ready for stable.";
    const betas: PublishedRelease[] = [
      { tag_name: "v0.2.0-beta.1", draft: false, prerelease: true, published_at: daysAgo(20) },
      { tag_name: "v0.2.0-beta.2", draft: false, prerelease: true, published_at: daysAgo(8) },
    ];

    // Happy path
    const ok = await evaluateTrain({
      tag: "v0.2.0",
      commitSha: SHA_MAIN,
      tagType: "tag",
      message: msg,
      now: NOW,
      api: makeApi({
        async listReleases() { return betas; },
        async resolveTagCommit(tag) { expect(tag).toBe("v0.2.0-beta.2"); return SHA_MAIN; },
      }),
    });
    expect(ok.channel).toBe("stable");
    expect(ok.override).toBeNull();

    // Open release-blocker -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.0",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: msg,
        now: NOW,
        api: makeApi({
          async listReleases() { return betas; },
          async listReleaseBlockers() { return [{ number: 150, title: "Data bug" }]; },
        }),
      }),
    ).rejects.toThrow(/release-blocker.*#150/);

    // Newest beta too young (< 7 days) -> refused even though older beta was 20 days ago
    await expect(
      evaluateTrain({
        tag: "v0.2.0",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: msg,
        now: NOW,
        api: makeApi({
          async listReleases() {
            return [
              { tag_name: "v0.2.0-beta.1", draft: false, prerelease: true, published_at: daysAgo(20) },
              { tag_name: "v0.2.0-beta.2", draft: false, prerelease: true, published_at: daysAgo(4) },
            ];
          },
        }),
      }),
    ).rejects.toThrow(/at least 7 days/);

    // Commit does not match newest beta's commit -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.0",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: msg,
        now: NOW,
        api: makeApi({
          async listReleases() { return betas; },
          async resolveTagCommit() { return SHA_OTHER; },
        }),
      }),
    ).rejects.toThrow(/not the commit of the newest beta/);
  });

  test("RT9: Patch: security and Patch: data-loss bypass 7-day beta wait but require descent from last stable", async () => {
    const stables: PublishedRelease[] = [
      { tag_name: "v0.2.0", draft: false, prerelease: false, published_at: daysAgo(2) },
    ];

    for (const kind of ["security", "data-loss"] as const) {
      const ok = await evaluateTrain({
        tag: "v0.2.1",
        commitSha: SHA_OTHER,
        tagType: "tag",
        message: `## 0.2.1\n\n- Emergency fix.\n\nPatch: ${kind}`,
        now: NOW,
        api: makeApi({
          async listReleases() { return stables; },
          async compare(base, head) {
            expect(base).toBe("v0.2.0");
            expect(head).toBe(SHA_OTHER);
            return "ahead";
          },
        }),
      });
      expect(ok.override).toBe(kind);
    }

    // Patch commit NOT descending from last stable -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.1",
        commitSha: SHA_OTHER,
        tagType: "tag",
        message: "## 0.2.1\n\n- Emergency fix.\n\nPatch: security",
        now: NOW,
        api: makeApi({
          async listReleases() { return stables; },
          async compare() { return "diverged"; },
        }),
      }),
    ).rejects.toThrow(/does not descend from last stable v0.2.0/);

    // Unsupported, empty, or duplicate Patch values -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.1",
        commitSha: SHA_OTHER,
        tagType: "tag",
        message: "## 0.2.1\n\n- Hurry.\n\nPatch: feature",
        now: NOW,
        api: makeApi({ async listReleases() { return stables; } }),
      }),
    ).rejects.toThrow(/unsupported 'Patch: feature'/);

    expect(() => validateAnnotatedTag("tag", "## 0.2.1\n\n- Empty.\n\nPatch:", "0.2.1")).toThrow(/unsupported 'Patch: '/);
    expect(() =>
      validateAnnotatedTag("tag", "## 0.2.1\n\n- Two.\n\nPatch: security\nPatch: data-loss", "0.2.1"),
    ).toThrow(/at most one 'Patch:'/);

    // Patch directive on a beta tag -> refused
    await expect(
      evaluateTrain({
        tag: "v0.2.1-beta.1",
        commitSha: SHA_MAIN,
        tagType: "tag",
        message: "## 0.2.1-beta.1\n\n- Beta patch.\n\nPatch: security",
        now: NOW,
        api: makeApi(),
      }),
    ).rejects.toThrow(/only valid on a stable release tag/);

    // Untrimmed SHA with newline -> refused (prevents GITHUB_OUTPUT newline injection)
    await expect(
      evaluateTrain({
        tag: "v0.2.1-beta.1",
        commitSha: `\n${SHA_MAIN}`,
        tagType: "tag",
        message: "## 0.2.1-beta.1\n\n- Change.",
        now: NOW,
        api: makeApi(),
      }),
    ).rejects.toThrow(/Invalid commit SHA/);
  });

  test("RT10 CLI: extracts notes and heading-stripped changes from a real annotated git tag", () => {
    const scratch = mkdtempSync(join(tmpdir(), "atom-train-cli-"));
    const scriptPath = resolve(import.meta.dir, "train.ts");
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
      git("init", "-q");
      writeFileSync(join(scratch, "f.txt"), "x\n");
      git("add", "f.txt");
      git("commit", "-q", "-m", "init");

      const msgFile = join(scratch, "msg.md");
      writeFileSync(msgFile, "## 0.2.0\n\n## 0.2.0-beta.1\n\n- Added release trains.\n");
      git("tag", "-a", "--cleanup=verbatim", "-F", msgFile, "v0.2.0");

      const outNotes = join(scratch, "notes.md");
      const outChanges = join(scratch, "changes.txt");
      const res = Bun.spawnSync(
        ["bun", scriptPath, "--extract-only", "--tag", "v0.2.0", "--out-notes", outNotes, "--out-changes", outChanges],
        { cwd: scratch, stdout: "pipe", stderr: "pipe" },
      );
      expect(res.exitCode).toBe(0);
      expect(readFileSync(outNotes, "utf8")).toBe("## 0.2.0\n\n## 0.2.0-beta.1\n\n- Added release trains.\n");
      expect(readFileSync(outChanges, "utf8")).toBe("- Added release trains.\n");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("RT10: parses and validates changelog fragments, rejecting headings, Patch:, bad Fixes:, and non-bullet prose", () => {
    expect(isValidFragmentFilename("221.md")).toBe(true);
    expect(isValidFragmentFilename("221-launchservices.md")).toBe(true);
    expect(isValidFragmentFilename("pr-230.md")).toBe(true);
    expect(isValidFragmentFilename("README.md")).toBe(false);
    expect(isValidFragmentFilename("readme.md")).toBe(false);
    expect(isValidFragmentFilename(".hidden.md")).toBe(false);
    expect(isValidFragmentFilename("foo..bar.md")).toBe(false);
    expect(isValidFragmentFilename("notes.txt")).toBe(false);
    expect(isChangelogFragmentPath("changes/221.md")).toBe(true);
    expect(isChangelogFragmentPath("changes/README.md")).toBe(false);
    expect(isChangelogFragmentPath("changes/nested/221.md")).toBe(false);

    expect(["1000.md", "217.md", "221.md", "221-a.md", "221-b.md"].sort(compareNatural)).toEqual([
      "217.md",
      "221-a.md",
      "221-b.md",
      "221.md",
      "1000.md",
    ]);

    const parsed = parseChangelogFragment(
      "221.md",
      "Fixes: #221, #222\r\n\r\n- First bullet line.\r\n  Continued line.\r\n- Second bullet.\r\n",
    );
    expect(parsed.fixes).toEqual([221, 222]);
    expect(parsed.bullets).toEqual(["- First bullet line.\n  Continued line.", "- Second bullet."]);

    const noFixes = parseChangelogFragment("pr-230.md", "- Plain change without issue number.\n");
    expect(noFixes.fixes).toEqual([]);
    expect(noFixes.bullets).toEqual(["- Plain change without issue number."]);

    const multiFixes = parseChangelogFragment("221.md", "Fixes: #221\nFixes: #222, #221\n\n- Merged fixes.\n");
    expect(multiFixes.fixes).toEqual([221, 222]);

    expect(() => parseChangelogFragment("empty.md", "   \n")).toThrow(/empty/);
    expect(() => parseChangelogFragment("heading.md", "## 0.1.0-beta.8\n\n- Nope.\n")).toThrow(/Markdown headings/);
    expect(() => parseChangelogFragment("patch.md", "Patch: security\n\n- Nope.\n")).toThrow(/Patch:/);
    expect(() => parseChangelogFragment("bad-fixes.md", "Fixes: #0\n\n- Nope.\n")).toThrow(/invalid 'Fixes:'/);
    expect(() => parseChangelogFragment("huge-fixes.md", "Fixes: #99999999999999999999\n\n- Nope.\n")).toThrow(/out-of-range issue number/);
    expect(() => parseChangelogFragment("prose.md", "Plain sentence without dash.\n")).toThrow(/must be a '- <text>' bullet/);
    expect(() => parseChangelogFragment("fixes-only.md", "Fixes: #221\n")).toThrow(/at least one '- <text>' bullet/);
    expect(() => parseChangelogFragment("empty-bullet.md", "-   \n")).toThrow(/non-empty bullet/);
  });

  test("RT10: listChangelogFragments ignores .DS_Store, rejects symlinks, subdirs, and lowercase readme.md", () => {
    const scratch = mkdtempSync(join(tmpdir(), "atom-train-list-"));
    try {
      const changesDir = join(scratch, "changes");
      mkdirSync(changesDir);
      writeFileSync(join(changesDir, "README.md"), "# Fragments\n", "utf8");
      writeFileSync(join(changesDir, ".DS_Store"), "finder-meta", "utf8");
      writeFileSync(join(changesDir, "221.md"), "- Ok.\n", "utf8");
      expect(listChangelogFragments(scratch)).toEqual(["221.md"]);

      // Symlink under changes/ -> refused
      symlinkSync(join(changesDir, "221.md"), join(changesDir, "222.md"));
      expect(() => listChangelogFragments(scratch)).toThrow(/unexpected non-file entry/);
      unlinkSync(join(changesDir, "222.md"));

      // Subdirectory under changes/ -> refused
      mkdirSync(join(changesDir, "nested"));
      expect(() => listChangelogFragments(scratch)).toThrow(/unexpected non-file entry/);
      rmSync(join(changesDir, "nested"), { recursive: true, force: true });

      // Wrong-cased readme.md -> refused on case-sensitive FS (and exact README.md required)
      rmSync(join(changesDir, "README.md"));
      writeFileSync(join(changesDir, "readme.md"), "# Wrong case\n", "utf8");
      expect(() => listChangelogFragments(scratch)).toThrow(/invalid changelog fragment filename/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("RT10 & DI14: folds fragments into CHANGELOG.md, deletes consumed fragments, preserves Fixes:/FIXES_LINE_RE and DI14 size note", () => {
    const scratch = mkdtempSync(join(tmpdir(), "atom-train-fold-"));
    try {
      const changesDir = join(scratch, "changes");
      mkdirSync(changesDir);
      writeFileSync(join(changesDir, "README.md"), "# Fragments\n", "utf8");
      writeFileSync(
        join(changesDir, "225.md"),
        "Fixes: #225\n\n- Upgraded Bun to 1.5.1 (uncompressed binary size grew by 12% due to updated ICU tables).\n",
        "utf8",
      );
      writeFileSync(
        join(changesDir, "221.md"),
        "Fixes: #221, #225\n\n- Mac test runs no longer leave stale LaunchServices registrations.\n",
        "utf8",
      );
      writeFileSync(
        join(scratch, "CHANGELOG.md"),
        "# Changelog\n\nChanges to avioos written for people as each change is made (RT10).\n\n## 0.1.0-beta.7\n\n- Earlier beta.\n",
        "utf8",
      );

      expect(listChangelogFragments(scratch)).toEqual(["221.md", "225.md"]);

      // Dry-run validates without mutating files.
      const dry = foldChangelogFragments({ version: "0.1.0-beta.8", repoRoot: scratch, extraFixes: [230], dryRun: true });
      expect(dry.fixes).toEqual([221, 225, 230]);
      expect(dry.fragmentsConsumed).toEqual(["221.md", "225.md"]);
      expect(FIXES_LINE_RE.test(dry.section)).toBe(true);
      expect(existsSync(join(changesDir, "221.md"))).toBe(true);

      // Real fold writes CHANGELOG.md and removes consumed fragments (leaving README.md intact).
      const folded = foldChangelogFragments({ version: "0.1.0-beta.8", repoRoot: scratch, extraFixes: [230] });
      expect(existsSync(join(changesDir, "README.md"))).toBe(true);
      expect(existsSync(join(changesDir, "221.md"))).toBe(false);
      expect(existsSync(join(changesDir, "225.md"))).toBe(false);

      const expectedSection = [
        "## 0.1.0-beta.8",
        "",
        "Fixes: #221, #225, #230",
        "",
        "- Mac test runs no longer leave stale LaunchServices registrations.",
        "- Upgraded Bun to 1.5.1 (uncompressed binary size grew by 12% due to updated ICU tables).",
      ].join("\n");
      expect(folded.section).toBe(expectedSection);

      const updatedChangelog = readFileSync(join(scratch, "CHANGELOG.md"), "utf8");
      expect(updatedChangelog).toContain(`${expectedSection}\n\n## 0.1.0-beta.7`);

      // Folded section passes validateAnnotatedTag with hasFixes=true and flows through DI14 size check!
      const validated = validateAnnotatedTag("tag", folded.section, "0.1.0-beta.8");
      expect(validated.hasFixes).toBe(true);
      expect(validated.changes).toContain("binary size grew by 12%");

      // End-to-end DI14 check: buildReleaseMetadata accepts >10% size growth because the folded fragment explains size.
      const distDir = join(scratch, "dist");
      mkdirSync(distDir);
      const prevFiles: Partial<Record<ReleaseTarget, { asset: string; url: string; sha256: string; size: number; unpacked_size: number }>> = {};
      const unpackedSizes: Partial<Record<ReleaseTarget, number>> = {};
      for (const target of RELEASE_TARGETS) {
        const asset = expectedAssetForTarget(target);
        writeFileSync(join(distDir, asset), new Uint8Array(64));
        unpackedSizes[target] = 1200;
        prevFiles[target] = { asset, url: `https://example.invalid/${asset}`, sha256: "0".repeat(64), size: 64, unpacked_size: 1000 };
      }
      const prevManifest: ReleaseManifest = {
        version: "0.1.0-beta.7",
        channel: "beta",
        date: NOW.toISOString(),
        changes: "- Earlier beta.",
        files: prevFiles,
      };
      const keysDir = join(scratch, "keys");
      makeReleaseKeys(keysDir);
      const releasePrivateKey = readFileSync(join(keysDir, "release.key"), "utf8").trim();
      const freshnessPrivateKey = readFileSync(join(keysDir, "freshness.key"), "utf8").trim();
      const built = buildReleaseMetadata({
        dir: distDir,
        version: "0.1.0-beta.8",
        channel: "beta",
        baseUrl: "https://github.com/fnetai/atom/releases/download/v0.1.0-beta.8",
        changes: validated.changes,
        releasePrivateKey,
        freshnessPrivateKey,
        unpackedSizes,
        previousManifest: prevManifest,
        now: NOW,
      });
      expect(built.sizeAlerts.length).toBeGreaterThan(0);
      expect(built.manifest.changes).toContain("binary size grew by 12%");

      // And without a size explanation in the folded fragment, DI14 still refuses >10% growth.
      expect(() =>
        buildReleaseMetadata({
          dir: distDir,
          version: "0.1.0-beta.8",
          channel: "beta",
          baseUrl: "https://github.com/fnetai/atom/releases/download/v0.1.0-beta.8",
          changes: "- Unrelated fix.",
          releasePrivateKey,
          freshnessPrivateKey,
          unpackedSizes,
          previousManifest: prevManifest,
          now: NOW,
        }),
      ).toThrow(/DI14 size growth/);

      // Folding again with zero remaining fragments fails cleanly.
      expect(() => foldChangelogFragments({ version: "0.1.0-beta.9", repoRoot: scratch })).toThrow(/no changelog fragments found/);

      // Duplicate version refuses even if a new fragment is added.
      writeFileSync(join(changesDir, "226.md"), "- Another change.\n", "utf8");
      expect(() => foldChangelogFragments({ version: "0.1.0-beta.8", repoRoot: scratch })).toThrow(/already contains/);
      expect(() => foldChangelogFragments({ version: "v0.1.0-beta.9", repoRoot: scratch })).toThrow(/must not start with 'v'/);

      // Refuses CHANGELOG.md that still contains ## Unreleased
      writeFileSync(join(scratch, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.8\n\n- Old.\n", "utf8");
      expect(() => foldChangelogFragments({ version: "0.1.0-beta.9", repoRoot: scratch })).toThrow(/## Unreleased/);

      // Empty and headerless CHANGELOG.md produce no leading blank lines
      writeFileSync(join(scratch, "CHANGELOG.md"), "", "utf8");
      const emptyFold = foldChangelogFragments({ version: "0.1.0-beta.9", repoRoot: scratch, dryRun: true });
      expect(emptyFold.changelog.startsWith("## 0.1.0-beta.9\n")).toBe(true);

      writeFileSync(join(scratch, "CHANGELOG.md"), "## 0.1.0-beta.8\n\n- Old.\n", "utf8");
      const headerlessFold = foldChangelogFragments({ version: "0.1.0-beta.9", repoRoot: scratch, dryRun: true });
      expect(headerlessFold.changelog.startsWith("## 0.1.0-beta.9\n\n- Another change.\n\n## 0.1.0-beta.8")).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("RT10 CLI --fold: writes CHANGELOG.md, deletes fragments, and emits --out-notes / --out-changes", () => {
    const scratch = mkdtempSync(join(tmpdir(), "atom-train-fold-cli-"));
    const scriptPath = resolve(import.meta.dir, "train.ts");
    try {
      mkdirSync(join(scratch, "changes"));
      writeFileSync(join(scratch, "changes/README.md"), "# Fragments\n", "utf8");
      writeFileSync(join(scratch, "changes/221.md"), "Fixes: #221\n\n- Cleaned up test registrations.\n", "utf8");
      writeFileSync(join(scratch, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0-beta.7\n\n- Old.\n", "utf8");

      const outNotes = join(scratch, "notes.md");
      const outChanges = join(scratch, "changes.txt");
      const res = Bun.spawnSync(
        [
          "bun",
          scriptPath,
          "--fold",
          "--version",
          "0.1.0-beta.8",
          "--repo-root",
          scratch,
          "--out-notes",
          outNotes,
          "--out-changes",
          outChanges,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(res.exitCode).toBe(0);
      expect(existsSync(join(scratch, "changes/221.md"))).toBe(false);
      expect(readFileSync(outNotes, "utf8")).toBe("## 0.1.0-beta.8\n\nFixes: #221\n\n- Cleaned up test registrations.\n");
      expect(readFileSync(outChanges, "utf8")).toBe("Fixes: #221\n\n- Cleaned up test registrations.\n");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

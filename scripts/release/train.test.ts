// RT8, RT9, RT10: tests for `scripts/release/train.ts`.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateTrain,
  extractReleaseChanges,
  parseReleaseTag,
  SEVEN_DAYS_MS,
  validateAnnotatedTag,
  type OpenBlocker,
  type PublishedRelease,
  type TrainApi,
} from "./train";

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
});

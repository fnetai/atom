import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ALL_OSES,
  canRetryFailedUnit,
  checkTestsNearLimit,
  DEFAULT_OSES,
  defaultImageTag,
  encodePowerShellCommand,
  extractPreflightJson,
  firstErrorOf,
  formatDuration,
  formatFailedSummaryLines,
  formatNearLimitSummaryLines,
  formatOsSummaryLine,
  formatPrSummaryLine,
  hasUnhandledErrorSummary,
  isTransientPrlctlError,
  JSON_BEGIN,
  JSON_END,
  MAX_UNSTEADY_RETRY_FILES,
  MIN_DOCKER_FREE_MB,
  NEAR_LIMIT_ADVICE,
  normalizeRepoRelPath,
  parseBunTestOutput,
  parseJunitFailedTests,
  parseJunitFileTimings,
  parseJunitPassedTests,
  readSuiteDefaultTimeoutMs,
  readTestLimitFromSource,
  sanitizeUnsteadyReport,
  shardFileTimings,
  sumBunTestRuns,
  tryCheckTestsNearLimit,
  tryReadJunitFailedTests,
  tryReadJunitPassedTests,
  tryReadJunitReport,
  parseDockerFreeMb,
  parseFailedTests,
  parseIdleOutput,
  parseInnerArgs,
  parseLaunchServicesCheckOutput,
  parsePreflightArgs,
  saveFailedShardLog,
  shardTestFiles,
  shortTmpRoot,
  topSlowestFiles,
  trySaveFailedShardLog,
  type OsPreflightResult,
  type PreflightReport,
} from "./lib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

describe("P2: scripts/preflight harness helpers and image parity", () => {
  test("parsePreflightArgs defaults to macos+linux, validates 3-OS seam and flags", () => {
    const def = parsePreflightArgs([], "1.5.0");
    expect(def.oses).toEqual([...DEFAULT_OSES]);
    expect(def.suiteJobs).toBe(2);
    expect(def.formatJobs).toBe(4);
    expect(def.image).toBe("atom-preflight:bun1.5.0");
    expect(def.vmName).toBe("Windows 11");
    expect(def.pg).toBe(false);
    expect(def.cluster).toBe(false);
    expect(def.noChangelog).toBe(false);

    const all = parsePreflightArgs(
      ["--os", "macos,linux,windows", "--suite-jobs", "3", "--format-jobs", "6", "--image", "atom-preflight:custom", "--build-image", "--vm", "Win11", "--pg", "--cluster", "--no-changelog", "--json"],
      "1.5.0",
    );
    expect(all.oses).toEqual([...ALL_OSES]);
    expect(all.suiteJobs).toBe(3);
    expect(all.formatJobs).toBe(6);
    expect(all.image).toBe("atom-preflight:custom");
    expect(all.buildImage).toBe(true);
    expect(all.vmName).toBe("Win11");
    expect(all.pg).toBe(true);
    expect(all.cluster).toBe(true);
    expect(all.noChangelog).toBe(true);
    expect(all.json).toBe(true);

    expect(() => parsePreflightArgs(["--os", "freebsd"], "1.5.0")).toThrow(/Unknown OS/);
    expect(() => parsePreflightArgs(["--suite-jobs", "0"], "1.5.0")).toThrow(/Invalid --suite-jobs/);
    expect(() => parsePreflightArgs(["--suite-jobs", "9"], "1.5.0")).toThrow(/Invalid --suite-jobs/);
    expect(() => parsePreflightArgs(["--format-jobs", "0"], "1.5.0")).toThrow(/Invalid --format-jobs/);
    expect(() => parsePreflightArgs(["--format-jobs", "99"], "1.5.0")).toThrow(/Invalid --format-jobs/);
    expect(() => parsePreflightArgs(["--unknown"], "1.5.0")).toThrow(/Unknown option/);
    expect(defaultImageTag("1.5.0\n")).toBe("atom-preflight:bun1.5.0");

    // parseInnerArgs strict validation & shortTmpRoot macOS sun_path guard
    const innerDef = parseInnerArgs([], "linux");
    expect(innerDef).toEqual({ os: "linux", suiteJobs: 2, formatJobs: 4, testsOnly: false, noTypecheck: false, retryUnsteady: false });
    const innerCi = parseInnerArgs(["--os", "macos", "--suite-jobs", "4", "--format-jobs", "6", "--tests-only", "--no-typecheck"], "linux");
    expect(innerCi).toEqual({ os: "macos", suiteJobs: 4, formatJobs: 6, testsOnly: true, noTypecheck: true, retryUnsteady: false });
    expect(() => parseInnerArgs(["--os"], "linux")).toThrow(/Missing value for --os/);
    expect(() => parseInnerArgs(["--os", "--tests-only"], "linux")).toThrow(/Missing value for --os/);
    expect(() => parseInnerArgs(["--os", "freebsd"], "linux")).toThrow(/Unknown OS/);
    expect(() => parseInnerArgs(["--test-only"], "linux")).toThrow(/Unknown option/);
    expect(() => parseInnerArgs(["--suite-jobs", "0"], "linux")).toThrow(/Invalid --suite-jobs/);
    expect(() => parseInnerArgs(["--format-jobs", "17"], "linux")).toThrow(/Invalid --format-jobs/);

    expect(shortTmpRoot("darwin", "/var/folders/xx/long/T")).toBe("/tmp");
    expect(shortTmpRoot("linux", "/tmp")).toBe("/tmp");
  });

  test("shardTestFiles balances heavy files across shards without dropping or duplicating any file", () => {
    const files = [
      "src/server/a.test.ts",
      "src/server/b.test.ts",
      "src/server/flows-run.test.ts",
      "src/kernel/store.test.ts",
      "src/server/vault.test.ts",
      "src/server/agents.test.ts",
    ];
    const shards = shardTestFiles(files, 2);
    expect(shards.length).toBe(2);
    // Every file appears exactly once.
    expect(shards.flat().sort()).toEqual([...files].sort());
    // Top two heaviest files land in different shards.
    expect(shards[0]!.includes("src/server/flows-run.test.ts")).toBe(true);
    expect(shards[1]!.includes("src/kernel/store.test.ts")).toBe(true);
    // Sharding with count > files.length clamps to files.length non-empty shards.
    expect(shardTestFiles(["a.test.ts", "b.test.ts"], 8)).toEqual([["a.test.ts"], ["b.test.ts"]]);
    expect(shardTestFiles([], 4)).toEqual([]);
  });

  test("PowerShell UTF-16LE encoding and transient prlctl error matching", () => {
    const b64 = encodePowerShellCommand("Write-Output 'ok'");
    expect(Buffer.from(b64, "base64").toString("utf16le")).toBe("Write-Output 'ok'");
    expect(isTransientPrlctlError("Failed to execute the operation: Unable to open new session")).toBe(true);
    expect(isTransientPrlctlError("PrlJob_GetResult failed")).toBe(true);
    expect(isTransientPrlctlError("GetRetCode: Invalid argument")).toBe(true);
    expect(isTransientPrlctlError("exit code 1: assertion failed")).toBe(false);
  });

  test("sumBunTestRuns adds the summaries of all runs, coloured or not", () => {
    const run = (pass: number, fail: number, skip: number) => `bun test v1.5.0 (abc)\n\n ${pass} pass\n ${skip} skip\n ${fail} fail\nRan ${pass + fail + skip} tests\n`;
    const plain = `$ bun run test a\n${run(82, 0, 1)}$ bun run test b\n${run(17, 2, 0)}`;
    expect(sumBunTestRuns(plain)).toEqual({ pass: 99, fail: 2, skip: 1 });
    expect(sumBunTestRuns(plain.replaceAll("bun test v", "\x1b[1mbun test \x1b[0mv"))).toEqual({ pass: 99, fail: 2, skip: 1 });
    expect(sumBunTestRuns("nothing ran")).toEqual({ pass: 0, fail: 0, skip: 0 });
  });

  test("parseBunTestOutput extracts counts and per-file timings from both TTY and CI formats", () => {
    const sample = [
      "src/server/a.test.ts:",
      "✓ suite > test 1 [120.50ms]",
      "✓ suite > test 2 [80.00ms]",
      "",
      "src/server/b.test.ts:",
      "(pass) suite > test 3 [500.25ms]",
      "(fail) suite > test 4 [15.00ms]",
      "",
      " 3 pass",
      " 1 fail",
      " 2 skip",
    ].join("\n");
    const parsed = parseBunTestOutput(sample);
    expect(parsed.pass).toBe(3);
    expect(parsed.fail).toBe(1);
    expect(parsed.skip).toBe(2);
    const top = topSlowestFiles(parsed.files, 2);
    expect(top).toEqual([
      { file: "src/server/b.test.ts", ms: 515.25, tests: 2 },
      { file: "src/server/a.test.ts", ms: 200.5, tests: 2 },
    ]);

    // FORCE_COLOR=1 ANSI SGR escape sequences must be stripped cleanly.
    const colored = [
      "\x1b[1msrc/server/c.test.ts:\x1b[0m",
      "\x1b[0m\x1b[32m✓\x1b[0m suite > colored test \x1b[2m[42.50ms\x1b[0m\x1b[2m]\x1b[0m",
      "\x1b[32m 1 pass\x1b[0m",
      "\x1b[31m 0 fail\x1b[0m",
    ].join("\n");
    const parsedColored = parseBunTestOutput(colored);
    expect(parsedColored.pass).toBe(1);
    expect(parsedColored.fail).toBe(0);
    expect(parsedColored.files).toEqual([{ file: "src/server/c.test.ts", ms: 42.5, tests: 1 }]);

    // GITHUB_ACTIONS=true wraps file headers in ::group::... and closes with ::endgroup::.
    const gha = [
      "::group::src/server/gh.test.ts:",
      "(pass) gha suite > ok [12.50ms]",
      "(fail) gha suite > bad [7.50ms]",
      "::endgroup::",
      " 1 pass",
      " 1 fail",
    ].join("\n");
    const parsedGha = parseBunTestOutput(gha);
    expect(parsedGha.pass).toBe(1);
    expect(parsedGha.fail).toBe(1);
    expect(parsedGha.files).toEqual([{ file: "src/server/gh.test.ts", ms: 20, tests: 2 }]);
  });

  test("parseIdleOutput, extractPreflightJson, parseDockerFreeMb, and summary formatting", () => {
    expect(parseIdleOutput('noise\n{"platform":"linux","cpuSeconds":0.01,"childrenStart":0,"childrenEnd":0}\n')).toEqual({
      cpuSeconds: 0.01,
      childrenStart: 0,
      childrenEnd: 0,
    });
    expect(parseIdleOutput("no json")).toBeNull();

    expect(
      parseDockerFreeMb("Filesystem     1048576-blocks      Used Available Capacity Mounted on\noverlay                 59998     12000     44900      22% /\n"),
    ).toBe(44900);
    expect(MIN_DOCKER_FREE_MB).toBe(2048);

    const mac: OsPreflightResult = {
      os: "macos",
      ok: true,
      ms: 372_000,
      suite: { ok: true, ms: 200_000, pass: 940, fail: 0, skip: 17 },
      kernelFresh: { ok: true, ms: 16_000, pass: 73, fail: 0, skip: 0 },
      formats: { ok: true, ms: 150_000, passed: 10, total: 10, pass: 690, fail: 0, failedFormats: [] },
      bench: { ok: true, ms: 25_000 },
      build: { ok: true, ms: 300 },
      idle: { ok: true, ms: 90_000, cpuSeconds: 0, childrenStart: 0, childrenEnd: 0 },
      slowestFiles: [],
    };
    const wrapped = `logs...\n${JSON_BEGIN}\n${JSON.stringify(mac)}\n${JSON_END}\n`;
    expect(extractPreflightJson(wrapped)).toEqual(mac);
    expect(extractPreflightJson(`${JSON_BEGIN}\n{"truncated":\n${JSON_END}\n`)).toBeNull();

    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(12_340)).toBe("12.3s");
    expect(formatDuration(372_000)).toBe("6m12s");
    expect(formatOsSummaryLine(mac)).toBe("macos:   PASS  tests=1703/1703 | formats=10/10 | bench=ok | idle=0.00s (6m12s)");
    expect(formatOsSummaryLine({ ...mac, notifySmoke: { ok: true, ms: 900, detail: "not_asked" } })).toBe(
      "macos:   PASS  tests=1703/1703 | formats=10/10 | bench=ok | idle=0.00s | notify=ok (6m12s)",
    );
    expect(formatOsSummaryLine({ ...mac, ok: false, error: "notify-smoke", notifySmoke: { ok: false, ms: 900 } })).toBe(
      "macos:   FAIL  tests=1703/1703 | formats=10/10 | bench=ok | idle=0.00s | notify=fail | err=notify-smoke (6m12s)",
    );

    const report: PreflightReport = {
      ok: true,
      bunVersion: "1.5.0",
      ms: 390_000,
      results: [mac, { ...mac, os: "linux", ms: 385_000, idle: { ok: true, ms: 90_000, cpuSeconds: 0.01 } }],
      dockerHygieneOk: true,
      dockerLeftovers: [],
    };
    expect(formatPrSummaryLine(report)).toBe(
      "Preflight PASS (Bun 1.5.0, 6m30s): macos PASS (1703/1703, 10/10 formats, idle 0.00s, 6m12s) | linux PASS (1703/1703, 10/10 formats, idle 0.01s, 6m25s)",
    );

    // #221: stale LaunchServices registrations fail preflight summary with `stale-ls=N`.
    expect(
      parseLaunchServicesCheckOutput(
        [
          "Found 3 LaunchServices registration(s) for com.avioos.avioos*; 1 stale.",
          "  stale [com.avioos.avioos.notify]: /private/tmp/av-rel-x/clean-apps/avioos.app/Contents/Helpers/avioos-notify.app",
          "",
          "Dry run only.",
        ].join("\n"),
      ),
    ).toEqual(["[com.avioos.avioos.notify] /private/tmp/av-rel-x/clean-apps/avioos.app/Contents/Helpers/avioos-notify.app"]);

    const staleLsReport: PreflightReport = {
      ...report,
      ok: false,
      launchServicesHygieneOk: false,
      launchServicesStale: ["[com.avioos.avioos.notify] /tmp/stale/avioos-notify.app"],
    };
    expect(formatPrSummaryLine(staleLsReport)).toContain("Preflight FAIL");
    expect(formatPrSummaryLine(staleLsReport)).toContain("stale-ls=1");
  });

  test("scripts/preflight/Dockerfile stays pinned to the same Bun version and base digest as root Dockerfile and .bun-version", () => {
    const bunVersion = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
    const rootDockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    const preflightDockerfile = readFileSync(join(REPO_ROOT, "scripts", "preflight", "Dockerfile"), "utf8");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };

    const rootDigestMatch = /^ARG\s+BUN_IMAGE_DIGEST=(sha256:[0-9a-f]{64})\s*$/m.exec(rootDockerfile);
    expect(rootDigestMatch).not.toBeNull();
    const expectedFrom = `FROM oven/bun:${bunVersion}-debian@${rootDigestMatch![1]!}`;
    expect(preflightDockerfile).toContain(expectedFrom);
    expect(preflightDockerfile).toContain("CHROME_BIN=/usr/bin/chromium");
    expect(pkg.scripts?.preflight).toBe("bun scripts/preflight/run.ts");

    // Ensure inner.ts single-binary build flags stay aligned with package.json "build".
    const innerSrc = readFileSync(join(REPO_ROOT, "scripts", "preflight", "inner.ts"), "utf8");
    const buildFlags = (pkg.scripts?.build ?? "").match(/--[a-z-]+/g) ?? [];
    for (const flag of buildFlags) {
      expect(innerSrc).toContain(`"${flag}"`);
    }
  });

  test("RT10: preflight stops immediately before suites when src/ changes without a changelog fragment, and honors --no-changelog", () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-preflight-rt10-"));
    try {
      const bunVersion = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
      };
      git("init", "-b", "main");
      writeFileSync(join(dir, ".bun-version"), `${bunVersion}\n`);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "example.ts"), "export const x = 1;\n");
      git("add", ".");
      git("commit", "-m", "init");

      // Modify src/ without any changes/<id>.md fragment -> preflight must fail fast with RT10 sentence.
      writeFileSync(join(dir, "src", "example.ts"), "export const x = 2;\n");
      const runScript = join(REPO_ROOT, "scripts", "preflight", "run.ts");
      const failed = Bun.spawnSync([process.execPath, runScript, "--os", "macos"], {
        cwd: dir,
        env: { ...process.env, ATOM_PREFLIGHT_REPO_ROOT: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(failed.exitCode).toBe(1);
      const errText = failed.stderr.toString("utf8");
      expect(errText).toContain("RT10: user-visible paths changed (src/example.ts) without a changelog fragment");
      expect(errText).toContain("--no-changelog");

      // With --no-changelog, RT10 gate passes (and does not fail on missing fragment; use --os windows or verify changelog step output).
      // Verify the opt-out path through scripts/ci/changelog.ts directly and via preflight stderr reaching past RT10.
      const opted = Bun.spawnSync([process.execPath, join(REPO_ROOT, "scripts", "ci", "changelog.ts"), "--local", "--repo-root", dir, "--label", "no-changelog"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(opted.exitCode).toBe(0);
      expect(opted.stdout.toString("utf8")).toContain("opted out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FL13, FL14: preflight stops immediately before suites when a built-in app pin already on main is removed or altered", () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-preflight-pins-"));
    try {
      const bunVersion = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
      };
      const shaA = `sha256-${"a".repeat(64)}`;
      const shaB = `sha256-${"b".repeat(64)}`;
      git("init", "-b", "main");
      writeFileSync(join(dir, ".bun-version"), `${bunVersion}\n`);
      mkdirSync(join(dir, "src", "server", "fixtures"), { recursive: true });
      writeFileSync(
        join(dir, "src", "server", "fixtures", "builtin-apps.json"),
        JSON.stringify({ "text@1.0.0": { archive: shaA, manifest: shaB } }, null, 2),
      );
      git("add", ".");
      git("commit", "-m", "init");

      // Branch off main, add a valid changelog fragment, and illegally remove `text@1.0.0` from builtin-apps.json.
      git("checkout", "-b", "feat/remove-pin");
      mkdirSync(join(dir, "changes"), { recursive: true });
      writeFileSync(join(dir, "changes", "999-test.md"), "- Removed a pin.\n");
      writeFileSync(join(dir, "src", "server", "fixtures", "builtin-apps.json"), JSON.stringify({}, null, 2));

      const runScript = join(REPO_ROOT, "scripts", "preflight", "run.ts");
      const failed = Bun.spawnSync([process.execPath, runScript, "--os", "macos"], {
        cwd: dir,
        env: { ...process.env, ATOM_PREFLIGHT_REPO_ROOT: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr.toString("utf8")).toContain("pin 'text@1.0.0' from main was removed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("failed shard lists file, full title, and first error line above Preflight FAIL and saves full log outside the repo", () => {
    const madeUpShard = [
      "bun test v1.5.0 (abc)",
      "",
      "src/server/ok.test.ts:",
      "✓ ok suite > passes cleanly [12.00ms]",
      "",
      "src/server/flaky.test.ts:",
      "18 | expect(seen).toBe(true);",
      "                   ^",
      "\x1b[31merror:\x1b[0m expect(received).toBe(expected)",
      "Expected: true",
      "Received: false",
      "error: second error line should not replace the first",
      "      at <anonymous> (/tmp/work/src/server/flaky.test.ts:18:20)",
      "(fail) flaky suite > keeps focus after reload [45.00ms]",
      "",
      "src/server/diff.test.ts:",
      "9 | expect(actual).toEqual(expected);",
      "                   ^",
      "\x1b[31merror:\x1b[0m expect(received).toEqual(expected)",
      "",
      "  - Expected  - 4",
      "  + Received  + 1",
      "",
      "      at <anonymous> (/tmp/work/src/server/diff.test.ts:9:20)",
      "(fail) diff suite > matches object shape [12.00ms]",
      "",
      "2 tests failed:",
      "(fail) flaky suite > keeps focus after reload [45.00ms]",
      "(fail) diff suite > matches object shape [12.00ms]",
      "",
      " 1 pass",
      " 2 fail",
    ].join("\n");

    const parsed = parseFailedTests(madeUpShard);
    expect(parsed).toEqual([
      {
        file: "src/server/flaky.test.ts",
        title: "flaky suite > keeps focus after reload",
        error: "error: expect(received).toBe(expected)",
      },
      {
        file: "src/server/diff.test.ts",
        title: "diff suite > matches object shape",
        error: "error: expect(received).toEqual(expected)",
      },
    ]);

    // Passing results produce no failure lines and no log files.
    const passRes: OsPreflightResult = { os: "linux", ok: true, ms: 1000, slowestFiles: [] };
    expect(formatFailedSummaryLines([passRes])).toEqual([]);

    const logPath = saveFailedShardLog(tmpdir(), "linux", "suite shard 1/2", madeUpShard);
    try {
      expect(logPath.startsWith(REPO_ROOT)).toBe(false);
      expect(readFileSync(logPath, "utf8")).toContain("second error line should not replace the first");

      const failRes: OsPreflightResult = {
        os: "linux",
        ok: false,
        ms: 1000,
        suite: { ok: false, ms: 1000, pass: 1, fail: 1, skip: 0 },
        slowestFiles: [],
        failedTests: parsed,
        failedLogs: [{ label: "suite shard 1/2", logPath }],
        error: "suite (1 fail)",
      };
      const report: PreflightReport = {
        ok: false,
        bunVersion: "1.5.0",
        ms: 1000,
        results: [failRes],
        dockerHygieneOk: true,
        dockerLeftovers: [],
      };
      const tail = [...formatFailedSummaryLines(report.results), formatPrSummaryLine(report)].join("\n");
      const failLineIdx = tail.indexOf("Preflight FAIL");
      expect(failLineIdx).toBeGreaterThan(0);
      expect(tail.indexOf("src/server/flaky.test.ts: flaky suite > keeps focus after reload")).toBeLessThan(failLineIdx);
      expect(tail.indexOf("error: expect(received).toBe(expected)")).toBeLessThan(failLineIdx);
      expect(tail.indexOf(logPath)).toBeLessThan(failLineIdx);
    } finally {
      rmSync(resolve(logPath, ".."), { recursive: true, force: true });
    }
  });

  test("parseFailedTests attaches post-fail timeout line to the test just listed, and trySaveFailedShardLog warns without throwing", () => {
    const out = [
      "src/server/slow.test.ts:",
      "(fail) slow suite > hangs past limit [5000.00ms]",
      "  ^ this test timed out after 5000ms.",
      "src/server/next.test.ts:",
      "(fail) next suite > fails normally [12.00ms]",
    ].join("\n");
    expect(parseFailedTests(out)).toEqual([
      {
        file: "src/server/slow.test.ts",
        title: "slow suite > hangs past limit",
        error: "^ this test timed out after 5000ms.",
      },
      {
        file: "src/server/next.test.ts",
        title: "next suite > fails normally",
        error: "(no error line captured)",
      },
    ]);

    // GITHUB_ACTIONS=true emits ::group::, ::error ..., and ::endgroup:: lines.
    const ghaOut = [
      "::group::src/server/gh-a.test.ts:",
      "error: alpha real boom",
      "::error file=src/server/gh-a.test.ts,line=1,col=1,title=error: alpha real boom::detail",
      "(fail) alpha test [1.00ms]",
      "::endgroup::",
      "::group::src/server/gh-b.test.ts:",
      "::error file=src/server/gh-b.test.ts,line=2,col=1,title=bare annotation::detail",
      "(fail) beta test [2.00ms]",
      "::endgroup::",
    ].join("\n");
    expect(parseFailedTests(ghaOut)).toEqual([
      { file: "src/server/gh-a.test.ts", title: "alpha test", error: "error: alpha real boom" },
      { file: "src/server/gh-b.test.ts", title: "beta test", error: "(no error line captured)" },
    ]);

    const warnings: string[] = [];
    const saved = trySaveFailedShardLog("/dev/null/not-a-dir", "linux", "suite shard 1/2", "boom", msg => warnings.push(msg));
    expect(saved).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("failed to save suite shard 1/2 log:");
  });

  test("near-limit guard flags passing tests over 30% of their limit, honors own limits, ignores non-passers, and reports unreadable limits", () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-near-limit-unit-"));
    try {
      expect(readSuiteDefaultTimeoutMs(REPO_ROOT)).toBe(15_000);
      expect(readSuiteDefaultTimeoutMs(dir)).toBe(5_000);
      expect(NEAR_LIMIT_ADVICE).toContain("usually 1.7 times, for some tests nearly 4 times");
      expect(NEAR_LIMIT_ADVICE).toContain("beforeEach and afterEach");

      const sampleFile = join(dir, "sample.test.ts");
      const helperFile = join(dir, "helper.ts");
      writeFileSync(
        helperFile,
        [
          "export function registerShared(testFn: (t: string, fn: () => void, ms?: number) => void) {",
          '  testFn("helper default", () => {',
          "    // ok",
          "  });",
          '  testFn("helper own limit", () => {',
          "    // ok",
          "  }, 20_000);",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        sampleFile,
        [
          'import { test } from "bun:test";',
          'import { registerShared } from "./helper";',
          "const DYN_LIMIT = 30_000;",
          'test("at default boundary", () => {',
          "  // 1500 / 5000 = 30% exactly -> allowed",
          "});",
          'test("over default boundary", () => {',
          "  // 1501 / 5000 > 30% -> flagged",
          "});",
          'test("own numeric limit ok", () => {',
          "  // 9000 / 30000 = 30% -> allowed",
          "}, 30_000);",
          'test("own numeric limit over", () => {',
          "  // 9001 / 30000 > 30% -> flagged",
          "}, 30_000);",
          'test("own object limit ok", () => {',
          "  // 7500 / 25000 = 30% -> allowed",
          "}, { timeout: 25_000 });",
          "test(",
          '  "multiline own limit over",',
          "  () => {",
          "    // 6001 / 20000 > 30% -> flagged",
          "  },",
          "  20_000,",
          ");",
          'test("dynamic unreadable limit", () => {',
          "  // variable limit -> must be reported, never skipped",
          "}, DYN_LIMIT);",
          'test("single line over", () => {}, 10_000);',
          "registerShared(test);",
          "",
        ].join("\n"),
      );

      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<testsuites name="bun test">',
        '  <testsuite name="sample.test.ts" file="sample.test.ts">',
        '    <testsuite name="outer" file="sample.test.ts" line="1">',
        '      <testsuite name="inner" file="sample.test.ts" line="1">',
        '        <testcase name="at default boundary" classname="inner &gt; outer" time="1.500" file="sample.test.ts" line="4" />',
        '        <testcase name="over default boundary" classname="inner &gt; outer" time="1.501" file="sample.test.ts" line="7" />',
        '        <testcase name="own numeric limit ok" classname="inner &gt; outer" time="9.000" file="sample.test.ts" line="10" />',
        '        <testcase name="own numeric limit over" classname="inner &gt; outer" time="9.001" file="sample.test.ts" line="13" />',
        '        <testcase name="own object limit ok" classname="inner &gt; outer" time="7.500" file="sample.test.ts" line="16" />',
        '        <testcase name="multiline own limit over" classname="inner &gt; outer" time="6.001" file="sample.test.ts" line="19" />',
        '        <testcase name="dynamic unreadable limit" classname="inner &gt; outer" time="0.100" file="sample.test.ts" line="26" />',
        '        <testcase name="single line over" classname="inner &gt; outer" time="3.500" file="sample.test.ts" line="29" />',
        '        <testcase name="helper default" classname="inner &gt; outer" time="1.600" file="sample.test.ts" line="2" />',
        '        <testcase name="helper own limit" classname="inner &gt; outer" time="5.000" file="sample.test.ts" line="5" />',
        '        <testcase name="missing line" classname="inner &gt; outer" time="0.010" file="sample.test.ts" />',
        '        <testcase name="non test line" classname="inner &gt; outer" time="0.010" file="sample.test.ts" line="3" />',
        '        <testcase name="skipped slow" classname="inner &gt; outer" time="9.000" file="sample.test.ts" line="7"><skipped /></testcase>',
        '        <testcase name="failed slow" classname="inner &gt; outer" time="9.000" file="sample.test.ts" line="7"><failure message="boom" /></testcase>',
        "      </testsuite>",
        "    </testsuite>",
        "  </testsuite>",
        "</testsuites>",
      ].join("\n");

      const passed = parseJunitPassedTests(xml);
      expect(passed.some(t => t.title.includes("skipped slow") || t.title.includes("failed slow"))).toBe(false);

      const { nearLimit, unreadable } = checkTestsNearLimit(passed, dir);
      expect(nearLimit.map(t => [t.title, t.line, t.ms, t.limitMs])).toEqual([
        ["outer > inner > single line over", 29, 3500, 10000],
        ["outer > inner > helper default", 2, 1600, 5000],
        ["outer > inner > over default boundary", 7, 1501, 5000],
        ["outer > inner > multiline own limit over", 19, 6001, 20000],
        ["outer > inner > own numeric limit over", 13, 9001, 30000],
      ]);
      expect(unreadable.map(u => [u.title, u.line])).toEqual([
        ["outer > inner > dynamic unreadable limit", 26],
        ["outer > inner > missing line", null],
        ["outer > inner > non test line", 3],
      ]);

      const warnRes: OsPreflightResult = {
        os: "linux",
        ok: true,
        ms: 1000,
        slowestFiles: [],
        nearLimitTests: nearLimit,
        unreadableLimits: unreadable,
        missingJunitReports: ["suite shard 1/2: could not read junit.xml: malformed JUnit XML report"],
      };
      const lines = formatNearLimitSummaryLines([warnRes]).join("\n");
      expect(lines).toContain("sample.test.ts:7: outer > inner > over default boundary (1.5s / 5.0s, 30%)");
      expect(lines).toContain(NEAR_LIMIT_ADVICE);
      expect(lines).toContain("sample.test.ts:26: outer > inner > dynamic unreadable limit");
      expect(lines).toContain("Missing JUnit reports (linux):");
      expect(lines).toContain("suite shard 1/2: could not read junit.xml: malformed JUnit XML report");
      const osLine = formatOsSummaryLine(warnRes);
      expect(osLine).toContain("PASS");
      expect(osLine).toContain("near-limit=5");
      expect(osLine).toContain("unreadable-limit=3");
      expect(osLine).toContain("missing-junit=1");
      const prLine = formatPrSummaryLine({ ok: true, bunVersion: "1.5.0", ms: 1000, results: [warnRes], dockerHygieneOk: true, dockerLeftovers: [] });
      expect(prLine).toContain("Preflight PASS");
      expect(prLine).toContain("near-limit=5");
      expect(prLine).toContain("unreadable-limit=3");
      expect(prLine).toContain("missing-junit=1");

      // Broken / truncated JUnit XML report yields a warning and never throws or fails the run.
      const brokenPath = join(dir, "broken.xml");
      writeFileSync(brokenPath, '<testsuites><testsuite name="cut" file="cut.ts"><testcase name="a" time="1.0" file="cut.ts"');
      const brokenRead = tryReadJunitPassedTests(brokenPath);
      expect(brokenRead.ok).toBe(false);
      if (!brokenRead.ok) {
        const brokenRes: OsPreflightResult = {
          os: "linux",
          ok: true,
          ms: 1000,
          slowestFiles: [],
          missingJunitReports: [`suite shard 1/1: ${brokenRead.reason}`],
        };
        expect(formatPrSummaryLine({ ok: true, bunVersion: "1.5.0", ms: 1000, results: [brokenRes], dockerHygieneOk: true, dockerLeftovers: [] })).toContain("Preflight PASS");
        expect(formatNearLimitSummaryLines([brokenRes]).join("\n")).toContain("malformed JUnit XML report");
      }

      // Unexpected error thrown inside checkTestsNearLimit is caught and turned into an unreadable-limit warning.
      const guardedErr = tryCheckTestsNearLimit([], dir, {}, () => {
        throw new Error("boom inside check");
      });
      expect(guardedErr.nearLimit).toEqual([]);
      expect(guardedErr.unreadable).toEqual([
        { file: "(near-limit check)", title: "check failed", line: null, reason: "boom inside check" },
      ]);

      // Template-literal test in shell-people.test.ts carries its own 60_000 ms limit.
      expect(readTestLimitFromSource(REPO_ROOT, "src/server/shell-people.test.ts", 136)).toEqual({ ok: true, limitMs: 60_000 });

      // Real Bun 1.5.0 nested describe JUnit XML preserves outer > inner > leaf order and literal " > " in describe titles.
      const nestFile = join(dir, "nest.test.ts");
      const nestXml = join(dir, "nest.xml");
      writeFileSync(
        nestFile,
        [
          'import { describe, test } from "bun:test";',
          'describe("outer", () => {',
          '  describe("inner", () => {',
          '    test("leaf", () => {});',
          "  });",
          "});",
          'describe("Activity > Agents", () => {',
          '  test("keeps arrow", () => {});',
          "});",
          "",
        ].join("\n"),
      );
      const nestRun = Bun.spawnSync(["bun", "test", "--reporter=junit", "--reporter-outfile", nestXml, nestFile], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(nestRun.exitCode).toBe(0);
      const nestPassed = tryReadJunitPassedTests(nestXml);
      expect(nestPassed.ok).toBe(true);
      if (nestPassed.ok) {
        expect(nestPassed.tests.map(t => t.title)).toEqual([
          "outer > inner > leaf",
          "Activity > Agents > keeps arrow",
        ]);
      }

      // Real Bun 1.5.0 JUnit output on a regular test file and a shared-helper test file parses with zero unreadable limits.
      for (const rel of ["scripts/ci/tier.test.ts", "src/kernel/find.test.ts"]) {
        const xmlPath = join(dir, `${rel.replaceAll("/", "_")}.xml`);
        const run = Bun.spawnSync(["bun", "test", "--reporter=junit", "--reporter-outfile", xmlPath, rel], {
          cwd: REPO_ROOT,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(run.exitCode).toBe(0);
        const realPassed = parseJunitPassedTests(readFileSync(xmlPath, "utf8"));
        expect(realPassed.length).toBeGreaterThan(0);
        expect(checkTestsNearLimit(realPassed, REPO_ROOT).unreadable).toEqual([]);
      }

      // Contract rule tests (registered via `contract/rule.ts`) resolve their own timeouts from `contract/rules/*.ts`,
      // and default-timeout tests use the repo's 15 s suite default from package.json.
      expect(
        checkTestsNearLimit(
          [
            { file: "src/kernel/kernel.test.ts", line: 66, title: "kernel: permissions > P14 listing as a user", ms: 40_000 },
            { file: "src/kernel/kernel.test.ts", line: 66, title: "kernel: record > R1 an atom has an id", ms: 4_501 },
            { file: "src/kernel/kernel.test.ts", line: 66, title: "kernel: record > R1 an atom has an id", ms: 4_500 },
          ],
          REPO_ROOT,
        ),
      ).toEqual({
        nearLimit: [{ file: "src/kernel/kernel.test.ts", line: 66, title: "kernel: record > R1 an atom has an id", ms: 4501, limitMs: 15000, ratio: 4501 / 15000 }],
        unreadable: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("slowestFiles reads per-file timings from JUnit even when CLAUDECODE/AGENT quiet stdout suppresses per-test lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "av-junit-files-"));
    try {
      const testFile = join(dir, "sample-quiet.test.ts");
      const xmlPath = join(dir, "junit.xml");
      writeFileSync(
        testFile,
        [
          'import { describe, expect, test } from "bun:test";',
          'describe("quiet mode", () => {',
          '  test("waits briefly", async () => { await Bun.sleep(25); expect(1).toBe(1); });',
          '  test("instant", () => { expect(true).toBe(true); });',
          "});",
          "",
        ].join("\n"),
      );
      const run = Bun.spawnSync(["bun", "test", "--reporter=junit", "--reporter-outfile", xmlPath, testFile], {
        cwd: dir,
        env: { ...process.env, CLAUDECODE: "1", AGENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(0);
      const combined = new TextDecoder().decode(run.stdout) + "\n" + new TextDecoder().decode(run.stderr);
      const parsed = parseBunTestOutput(combined);
      expect(parsed.files).toEqual([]);

      const report = tryReadJunitReport(xmlPath);
      expect(report.ok).toBe(true);
      if (report.ok) {
        const top = topSlowestFiles(shardFileTimings(report, parsed.files), 10);
        expect(top.length).toBe(1);
        expect(top[0]!.tests).toBe(2);
        expect(top[0]!.ms).toBeGreaterThanOrEqual(20);
      }

      // Multi-file XML sums passed and failed testcases per file and skips <skipped>.
      const multiXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<testsuites name="bun test" tests="4" failures="1" skipped="1">',
        '  <testsuite name="suite" tests="4">',
        '    <testcase name="a1" file="src/a.test.ts" time="0.125" />',
        '    <testcase name="a2" file="src/a.test.ts" time="0.25"><failure message="boom"/></testcase>',
        '    <testcase name="a3" file="src/a.test.ts" time="9.99"><skipped/></testcase>',
        '    <testcase name="b1" file="src/b.test.ts" time="0.5" />',
        "  </testsuite>",
        "</testsuites>",
      ].join("\n");
      expect(topSlowestFiles(parseJunitFileTimings(multiXml), 10)).toEqual([
        { file: "src/b.test.ts", ms: 500, tests: 1 },
        { file: "src/a.test.ts", ms: 375, tests: 2 },
      ]);

      // Fallback to stdout timings only when JUnit XML is missing/unreadable.
      const fallback = [{ file: "src/fallback.test.ts", ms: 42, tests: 1 }];
      expect(shardFileTimings({ ok: false, reason: "missing" }, fallback)).toEqual(fallback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("RT3: unsteady retry guard accepts normal test failures and rejects crashes, OOM, missing XML, unhandled errors, and mismatches", () => {
    const root = "/work";
    const okXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" failures="1">',
      '  <testsuite name="/work/src/a.test.ts" file="/work/src/a.test.ts" tests="2" failures="1">',
      '    <testcase name="passes" file="/work/src/a.test.ts" time="0.01" />',
      '    <testcase name="flakes" file="/work/src/a.test.ts" time="0.02"><failure message="boom"/></testcase>',
      "  </testsuite>",
      "</testsuites>",
    ].join("\n");
    const parsedOk = parseJunitFailedTests(okXml);
    expect(parsedOk.total).toBe(2);
    expect(parsedOk.failed).toEqual([{ file: "/work/src/a.test.ts", title: "flakes", kind: "failure", unhandled: false }]);

    const allowed = canRetryFailedUnit(1, { ok: true, ...parsedOk }, "1 pass\n1 fail", 1, root, new Set(["src/a.test.ts"]));
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.failed[0]!.file).toBe("src/a.test.ts");
    // Spoofed file not in the failed shard is refused.
    expect(canRetryFailedUnit(1, { ok: true, ...parsedOk }, "1 pass\n1 fail", 1, root, new Set(["src/b.test.ts"])).ok).toBe(false);

    // Skipped testcases do NOT count toward `total` (so an all-skipped retry cannot pass as recovered).
    const skippedXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="1" failures="0" skipped="1">',
      '  <testsuite name="/work/src/a.test.ts" file="/work/src/a.test.ts" tests="1" skipped="1">',
      '    <testcase name="skipped" file="/work/src/a.test.ts" time="0"><skipped/></testcase>',
      "  </testsuite>",
      "</testsuites>",
    ].join("\n");
    expect(parseJunitFailedTests(skippedXml)).toEqual({ total: 0, failed: [] });

    // Non-1 exit codes (crash, SIGKILL/OOM=137, signal=-9) are refused immediately.
    expect(canRetryFailedUnit(137, { ok: true, ...parsedOk }, "1 fail", 1, root).ok).toBe(false);
    expect(canRetryFailedUnit(-9, { ok: true, ...parsedOk }, "", 0, root).ok).toBe(false);
    expect(canRetryFailedUnit(2, { ok: true, ...parsedOk }, "1 fail", 1, root).ok).toBe(false);

    // Missing/empty/malformed XML is refused.
    expect(canRetryFailedUnit(1, { ok: false, reason: "did not produce junit.xml" }, "1 fail", 1, root).ok).toBe(false);
    expect(canRetryFailedUnit(1, { ok: true, total: 0, failed: [] }, "", 0, root).ok).toBe(false);
    expect(canRetryFailedUnit(1, { ok: true, total: 1, failed: [] }, "", 0, root).ok).toBe(false);
    expect(() => parseJunitFailedTests("<testsuite>")).toThrow();

    // Top-level/unhandled errors (singular & plural, even with ANSI escapes) are refused; unrelated log text is ignored.
    expect(hasUnhandledErrorSummary("0 pass\n1 fail\n1 error\n")).toBe(true);
    expect(hasUnhandledErrorSummary("0 pass\n3 fail\n2 errors\n")).toBe(true);
    expect(hasUnhandledErrorSummary("0 pass\n1 fail\n\x1b[31m2 errors\x1b[0m\n")).toBe(true);
    expect(hasUnhandledErrorSummary("1 error logged during test\n1 pass\n1 fail\n")).toBe(false);
    expect(canRetryFailedUnit(1, { ok: true, ...parsedOk }, "0 pass\n1 fail\n1 error\n", 1, root).ok).toBe(false);
    expect(canRetryFailedUnit(1, { ok: true, ...parsedOk }, "0 pass\n3 fail\n2 errors\n", 1, root).ok).toBe(false);
    const unhandledXml = okXml.replace('name="flakes"', 'name="(unhandled exception)"');
    expect(canRetryFailedUnit(1, { ok: true, ...parseJunitFailedTests(unhandledXml) }, "1 fail", 1, root).ok).toBe(false);

    // Stdout/JUnit count mismatch (including 0) and out-of-repo path traversal are refused.
    expect(canRetryFailedUnit(1, { ok: true, ...parsedOk }, "2 fail", 2, root).ok).toBe(false);
    expect(canRetryFailedUnit(1, { ok: true, ...parsedOk }, "", 0, root).ok).toBe(false);
    expect(normalizeRepoRelPath("/etc/passwd", root)).toBeNull();
    expect(normalizeRepoRelPath("../outside.test.ts", root)).toBeNull();
    expect(normalizeRepoRelPath("C:/evil.test.ts", root)).toBeNull();
    expect(normalizeRepoRelPath("--preload=x.ts", root)).toBeNull();
    expect(MAX_UNSTEADY_RETRY_FILES).toBe(3);

    // Real missing file wrapper fails closed.
    expect(tryReadJunitFailedTests(join(tmpdir(), "definitely-missing-junit-12345.xml")).ok).toBe(false);

    // Sanitizer strips control/bidi/zero-width chars, backticks, mentions, HTML brackets, caps by code point at 200 (never splitting surrogate pairs), and bounds entries.
    const longErr = `boom\`\n@team <x>\x07\u009b\u202e\u2066\u200b\ufeff${"a".repeat(250)}`;
    const emojiEdge = `${"a".repeat(198)}😀${"b".repeat(5)}`;
    const san = sanitizeUnsteadyReport({
      os: "linux",
      entries: [
        { file: "src/a.test.ts\n", tests: ["bad\x07`@<title>", "bad\x07`@<title>"], error: longErr },
        { file: "src/b.test.ts", tests: ["t2"], error: emojiEdge },
        { file: "src/c.test.ts", tests: ["t3"], error: "   \n\x07  " },
        { file: "src/d.test.ts", tests: ["t4"] },
      ],
    });
    expect(san.entries.length).toBe(3);
    expect(san.entries[0]!.file).toBe("src/a.test.ts");
    expect(san.entries[0]!.tests).toEqual(["bad title"]);
    expect(san.entries[0]!.error).toBeDefined();
    expect([...san.entries[0]!.error!].length).toBe(200);
    expect(san.entries[0]!.error).toMatch(/^boom team x a+…$/);
    expect(san.entries[0]!.error).not.toContain("`");
    expect(san.entries[0]!.error).not.toContain("@");
    expect(san.entries[0]!.error).not.toContain("<");
    expect(san.entries[0]!.error).not.toContain(">");
    expect(san.entries[0]!.error).not.toContain("\u009b");
    expect(san.entries[0]!.error).not.toContain("\u202e");
    expect(san.entries[0]!.error).not.toContain("\u200b");
    expect(san.entries[1]!.error).toBe(`${"a".repeat(198)}😀…`);
    expect(san.entries[1]!.error!.isWellFormed()).toBe(true);
    expect(san.entries[2]!.error).toBeUndefined();

    // Real Bun child runs (both plain and GITHUB_ACTIONS=true): normal failure -> retryable,
    // SIGKILL crash -> refused, top-level throw -> refused, multi-file parseFailedTests -> firstErrorOf.
    const dir = mkdtempSync(join(tmpdir(), "atom-unsteady-real-"));
    try {
      const twoFiles = ["a.test.ts", "b.test.ts"];
      writeFileSync(
        join(dir, "a.test.ts"),
        `import { test } from "bun:test";\ntest("alpha fails", () => { throw new Error("alpha boom"); });\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "b.test.ts"),
        `import { test } from "bun:test";\ntest("beta fails", () => { throw new Error("beta boom"); });\n`,
        "utf8",
      );
      for (const gha of [undefined, "true"] as const) {
        const childEnv = { ...process.env };
        if (gha === undefined) delete childEnv.GITHUB_ACTIONS;
        else childEnv.GITHUB_ACTIONS = gha;
        const runCase = (name: string, code: string) => {
          const file = join(dir, `${name}.test.ts`);
          const xml = join(dir, `${name}-${gha ?? "plain"}.xml`);
          writeFileSync(file, code, "utf8");
          const proc = Bun.spawnSync(["bun", "test", "--reporter=junit", "--reporter-outfile", xml, file], {
            cwd: dir,
            env: childEnv,
            stdout: "pipe",
            stderr: "pipe",
          });
          const combined = new TextDecoder().decode(proc.stdout) + "\n" + new TextDecoder().decode(proc.stderr);
          return canRetryFailedUnit(proc.exitCode, tryReadJunitFailedTests(xml), combined, parseBunTestOutput(combined).fail, dir);
        };
        const normal = runCase("normal", 'import { expect, test } from "bun:test"; test("bad", () => expect(1).toBe(2));\n');
        const multiProc = Bun.spawnSync(["bun", "test", ...twoFiles], {
          cwd: dir,
          env: childEnv,
          stdout: "pipe",
          stderr: "pipe",
        });
        const multiOut = `${new TextDecoder().decode(multiProc.stdout)}\n${new TextDecoder().decode(multiProc.stderr)}`;
        const multiParsed = parseFailedTests(multiOut);
        const aErr = firstErrorOf(multiParsed, "a.test.ts");
        const bErr = firstErrorOf(multiParsed, "b.test.ts");
        expect(aErr).toContain("alpha boom");
        expect(aErr).not.toContain("beta boom");
        expect(bErr).toContain("beta boom");
        expect(bErr).not.toContain("alpha boom");
        expect(firstErrorOf(multiParsed, "missing.test.ts")).toBeUndefined();

        expect(normal.ok).toBe(true);
        if (normal.ok) expect(normal.failed).toEqual([{ file: "normal.test.ts", title: "bad", kind: "failure", unhandled: false }]);
        expect(runCase("crash", 'process.kill(process.pid, "SIGKILL");\n').ok).toBe(false);
        expect(runCase("topthrow", 'throw new Error("boom");\n').ok).toBe(false);
      }
      expect(
        firstErrorOf(
          [
            { file: "a.test.ts", title: "no-err", error: "(no error line captured)" },
            { file: "b.test.ts", title: "other", error: "Expected: 9" },
          ],
          "a.test.ts",
        ),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("RT6: --full, --retry-unsteady, --unsteady-out, --only-files, and short PR summary line", () => {
    expect(parsePreflightArgs(["--full"], "1.5.0").full).toBe(true);
    expect(parsePreflightArgs([], "1.5.0").full).toBe(false);

    const inner = parseInnerArgs(["--retry-unsteady", "--unsteady-out", "/tmp/u.json", "--only-files", "src/b.test.ts, ./src/a.test.ts"], "linux");
    expect(inner.retryUnsteady).toBe(true);
    expect(inner.unsteadyOut).toBe("/tmp/u.json");
    expect(inner.onlyFiles).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(() => parseInnerArgs(["--only-files", "../evil.test.ts"], "linux")).toThrow();
    expect(() => parseInnerArgs(["--only-files", "/abs.test.ts"], "linux")).toThrow();
    expect(() => parseInnerArgs(["--only-files", "README.md"], "linux")).toThrow();
    expect(() => parseInnerArgs(["--only-files", "src/a.test.ts,--preload=./x.ts"], "linux")).toThrow();
    expect(() => parseInnerArgs(["--only-files", "C:/win.test.ts"], "linux")).toThrow();
    expect(() => parseInnerArgs(["--only-files", "src/server/testing/chrome.test.ts"], "linux")).toThrow();

    const shortReport: PreflightReport = {
      ok: true,
      bunVersion: "1.5.0",
      ms: 4200,
      shortFiles: ["src/a.test.ts"],
      results: [{ os: "macos", ok: true, ms: 4200, suite: { ok: true, ms: 4000, pass: 5, fail: 0, skip: 0 }, slowestFiles: [] }],
      dockerHygieneOk: true,
      dockerLeftovers: [],
    };
    const line = formatPrSummaryLine(shortReport);
    expect(line).toContain("short: test-only [src/a.test.ts]");
    expect(line).toContain("macos PASS (5/5, 4.2s)");
  });
});

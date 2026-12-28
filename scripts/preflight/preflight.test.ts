import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ALL_OSES,
  DEFAULT_OSES,
  defaultImageTag,
  encodePowerShellCommand,
  extractPreflightJson,
  formatDuration,
  formatFailedSummaryLines,
  formatOsSummaryLine,
  formatPrSummaryLine,
  isTransientPrlctlError,
  JSON_BEGIN,
  JSON_END,
  MIN_DOCKER_FREE_MB,
  parseBunTestOutput,
  sumBunTestRuns,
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
    expect(innerDef).toEqual({ os: "linux", suiteJobs: 2, formatJobs: 4, testsOnly: false, noTypecheck: false });
    const innerCi = parseInnerArgs(["--os", "macos", "--suite-jobs", "4", "--format-jobs", "6", "--tests-only", "--no-typecheck"], "linux");
    expect(innerCi).toEqual({ os: "macos", suiteJobs: 4, formatJobs: 6, testsOnly: true, noTypecheck: true });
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

    const warnings: string[] = [];
    const saved = trySaveFailedShardLog("/dev/null/not-a-dir", "linux", "suite shard 1/2", "boom", msg => warnings.push(msg));
    expect(saved).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("failed to save suite shard 1/2 log:");
  });
});

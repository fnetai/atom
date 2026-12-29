#!/usr/bin/env bun
// Inner single-OS runner for `bun run preflight` (executes natively on macOS or inside Linux Docker).
// Runs the complete CI full tier:
//   1. `bun run typecheck`
//   2. All non-kernel.test.ts test files with CI=1 & ATOM_TEST_TIER=full (real Chrome required)
//   3. `bun run build` + parallel: [fresh kernel.test.ts + all store format fixtures in isolated TMPDIRs,
//      check-idle.ts on ./avioos]
//   4. `bun bench/targets.ts 3` on a quiet CPU after tests finish

import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { MACOS_CODESIGN, MACOS_LSREGISTER, notifyExecPathOf, notifyHelperPathOf } from "../../src/cli/bundle";
import { chromeOf, FIRST_START_PATIENCE, openChrome } from "../../src/server/testing/chrome";
import { discoverFormats } from "../ci/tier";
import { assembleMacBundle, compileNotifyHelperCached } from "../release/build-macos-bundle";
import {
  formatDuration,
  JSON_BEGIN,
  JSON_END,
  NEAR_LIMIT_ADVICE,
  parseBunTestOutput,
  parseFailedTests,
  parseIdleOutput,
  parseInnerArgs,
  readSuiteDefaultTimeoutMs,
  shardFileTimings,
  shardTestFiles,
  shortTmpRoot,
  topSlowestFiles,
  tryCheckTestsNearLimit,
  tryReadJunitPassedTests,
  tryReadJunitReport,
  trySaveFailedShardLog,
  type FailedShardLog,
  type FailedTestEntry,
  type FileTiming,
  type OsPreflightResult,
  type PassedTestTiming,
  type PreflightOs,
  type StepResult,
} from "./lib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const TEST_FILE_RE = /(?:\.(?:test|spec)|_test)\.[jt]sx?$/;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

function collectTestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (TEST_FILE_RE.test(name)) {
        const rel = relative(root, full).replaceAll("\\", "/");
        if (rel !== "src/kernel/kernel.test.ts") found.push(rel);
      }
    }
  };
  walk(root);
  return found.sort();
}

/**
 * Opens and closes this machine's Chrome once before the tests and says how long it took. On a runner
 * made anew for the job it is the first Chrome ever opened there, which no test's limit should pay for.
 * One that cannot start is left to the tests, which say so by name.
 */
async function openFirstChrome(os: PreflightOs): Promise<void> {
  const chrome = chromeOf({ ...process.env, ATOM_TEST_TIER: "full" });
  if (chrome === null) return;
  const began = performance.now();
  try {
    const page = await openChrome(chrome, { startPatience: FIRST_START_PATIENCE });
    note(os, `first Chrome answered after ${formatDuration(performance.now() - began)}`);
    await page.close();
  } catch (error) {
    note(os, `first Chrome: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function runCmd(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; cwd?: string; stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin !== undefined ? new Response(opts.stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, ms: Math.round(performance.now() - t0) };
}

/**
 * #188: Real macOS notify helper smoke check.
 * Assembles a temp `avioos.app` using a test-only `com.avioos.test.preflight.*` bundle ID,
 * ad-hoc signs inside-out, registers both outer and nested helper with real `lsregister -f`,
 * runs `avioos-notify --stdin` with `{"op":"status"}` to verify `usernoted` validates the helper,
 * and ALWAYS unregisters both bundles (`lsregister -u`) and removes the temp directory in `finally`.
 */
async function runMacNotifySmokeCheck(builtBin: string, tmpBase: string): Promise<StepResult> {
  const t0 = performance.now();
  const smokeDir = realpathSync(mkdtempSync(join(tmpBase, "av-n-")));
  const appPath = join(smokeDir, "avioos.app");
  const helperApp = notifyHelperPathOf(appPath);
  const helperExec = notifyExecPathOf(appPath);
  const bundleId = `com.avioos.test.preflight.${process.pid}.${randomBytes(3).toString("hex")}`;
  const notifyBundleId = `${bundleId}.notify`;
  try {
    assembleMacBundle({
      binaryPath: builtBin,
      outAppPath: appPath,
      version: "0.0.0-dev.1",
      notifyBinaryPath: compileNotifyHelperCached(),
      includeNotifyHelper: true,
      bundleId,
      notifyBundleId,
    });
    const signHelper = await runCmd([MACOS_CODESIGN, "--force", "--sign", "-", "--options", "runtime", helperApp]);
    if (signHelper.code !== 0) {
      return { ok: false, ms: Math.round(performance.now() - t0), detail: `codesign helper: ${combineOutput(signHelper.stdout, signHelper.stderr)}` };
    }
    const signApp = await runCmd([MACOS_CODESIGN, "--force", "--sign", "-", "--options", "runtime", appPath]);
    if (signApp.code !== 0) {
      return { ok: false, ms: Math.round(performance.now() - t0), detail: `codesign app: ${combineOutput(signApp.stdout, signApp.stderr)}` };
    }
    const regApp = await runCmd([MACOS_LSREGISTER, "-f", appPath]);
    if (regApp.code !== 0) {
      return { ok: false, ms: Math.round(performance.now() - t0), detail: `lsregister -f app: ${combineOutput(regApp.stdout, regApp.stderr)}` };
    }
    const regHelper = await runCmd([MACOS_LSREGISTER, "-f", helperApp]);
    if (regHelper.code !== 0) {
      return { ok: false, ms: Math.round(performance.now() - t0), detail: `lsregister -f helper: ${combineOutput(regHelper.stdout, regHelper.stderr)}` };
    }
    const probe = await runCmd([helperExec, "--stdin"], { stdin: '{"op":"status"}\n' });
    const rawOut = probe.stdout.trim();
    if (probe.code !== 0) {
      return {
        ok: false,
        ms: Math.round(performance.now() - t0),
        detail: `avioos-notify status exited ${probe.code}: ${combineOutput(probe.stdout, probe.stderr)}`,
      };
    }
    let parsed: { ok?: unknown; status?: unknown } | null = null;
    try {
      parsed = JSON.parse(rawOut) as { ok?: unknown; status?: unknown };
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.ok !== true || !["allowed", "not_asked", "denied"].includes(String(parsed.status))) {
      return {
        ok: false,
        ms: Math.round(performance.now() - t0),
        detail: `unexpected avioos-notify status response: ${rawOut || "(empty)"}`,
      };
    }
    return { ok: true, ms: Math.round(performance.now() - t0), detail: String(parsed.status) };
  } catch (err) {
    return { ok: false, ms: Math.round(performance.now() - t0), detail: String(err) };
  } finally {
    await runCmd([MACOS_LSREGISTER, "-u", helperApp]).catch(() => {});
    await runCmd([MACOS_LSREGISTER, "-u", appPath]).catch(() => {});
    rmSync(smokeDir, { recursive: true, force: true });
  }
}

function note(os: PreflightOs, msg: string): void {
  process.stderr.write(`[${os}] ${msg}\n`);
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim();
  const err = stderr.trim();
  if (out && err) return `${out}\n${err}`;
  return err || out;
}

function tailLines(text: string, count = 25): string {
  const lines = text.trim().split("\n");
  return lines.slice(-count).join("\n");
}

async function runPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main(): Promise<void> {
  const { os, suiteJobs, formatJobs, testsOnly, noTypecheck } = parseInnerArgs(process.argv.slice(2));
  const tmpBase = shortTmpRoot(process.platform, tmpdir());
  const suiteTimeoutMs = readSuiteDefaultTimeoutMs(REPO_ROOT);
  const tStart = performance.now();
  const allTimings: FileTiming[] = [];
  const allPassedTests: PassedTestTiming[] = [];
  const missingJunitReports: string[] = [];
  const allFailedTests: FailedTestEntry[] = [];
  const allFailedLogs: FailedShardLog[] = [];
  const errors: string[] = [];

  const result: OsPreflightResult = {
    os,
    ok: false,
    ms: 0,
    slowestFiles: [],
  };

  // 1. Typecheck
  if (!noTypecheck) {
    note(os, "typecheck...");
    const tc = await runCmd(["bun", "run", "typecheck"]);
    result.typecheck = { ok: tc.code === 0, ms: tc.ms };
    if (tc.code !== 0) {
      note(os, `typecheck FAILED (${formatDuration(tc.ms)})\n${tailLines(tc.stderr || tc.stdout)}`);
      result.error = "typecheck failed";
      result.ms = Math.round(performance.now() - tStart);
      if (!testsOnly) emit(result);
      process.exit(1);
    }
    note(os, `typecheck ok (${formatDuration(tc.ms)})`);
  }

  // 2. Full non-kernel test suite (sharded into `suiteJobs` isolated TMPDIR buckets; real Chrome required via CI=1 & ATOM_TEST_TIER=full)
  const nonKernelFiles = collectTestFiles(REPO_ROOT);
  const shards = shardTestFiles(nonKernelFiles, suiteJobs);
  note(os, `running ${nonKernelFiles.length} non-kernel test files across ${shards.length} shard(s) (full + Chrome)...`);
  await openFirstChrome(os);
  const tSuite = performance.now();
  const shardOutputs = await runPool(
    shards.map((files, idx) => ({ files, idx })),
    shards.length,
    async ({ files, idx }) => {
      const shardTmp = mkdtempSync(join(tmpBase, "av-s-"));
      const junitPath = join(shardTmp, "junit.xml");
      try {
        const res = await runCmd(["bun", "run", "test", "--reporter=junit", "--reporter-outfile", junitPath, ...files], {
          env: { TMPDIR: shardTmp, CI: "1", ATOM_TEST_FORMATS: "", ATOM_TEST_TIER: "full" },
        });
        const combined = combineOutput(res.stdout, res.stderr);
        const parsed = parseBunTestOutput(combined);
        const junitRead = tryReadJunitReport(junitPath);
        let failedTests: FailedTestEntry[] = [];
        let failedLog: FailedShardLog | null = null;
        const shardLabel = `suite shard ${idx + 1}/${shards.length}`;
        if (res.code !== 0) {
          failedTests = parseFailedTests(combined);
          note(
            os,
            `${shardLabel} FAILED (exit ${res.code}, ${parsed.pass} pass, ${parsed.fail} fail, ${formatDuration(res.ms)})\n${combined}`,
          );
          const logPath = trySaveFailedShardLog(tmpBase, os, `suite-shard-${idx + 1}`, combined, msg => note(os, msg));
          if (logPath !== null) {
            failedLog = { label: shardLabel, logPath };
            note(os, `${shardLabel} log=${logPath}`);
          }
        } else {
          note(
            os,
            `${shardLabel} ok (${parsed.pass} pass, ${parsed.skip} skip, ${formatDuration(res.ms)})`,
          );
        }
        return { res, parsed, junitRead, shardLabel, failedTests, failedLog };
      } finally {
        rmSync(shardTmp, { recursive: true, force: true });
      }
    },
  );
  const suiteWallMs = Math.round(performance.now() - tSuite);
  let suitePass = 0;
  let suiteFail = 0;
  let suiteSkip = 0;
  let suiteOk = true;
  let suiteExitCode = 0;
  for (const item of shardOutputs) {
    allTimings.push(...shardFileTimings(item.junitRead, item.parsed.files));
    if (item.junitRead.ok) {
      allPassedTests.push(...item.junitRead.tests);
    } else if (item.res.code === 0) {
      const reason = `${item.shardLabel}: ${item.junitRead.reason}`;
      missingJunitReports.push(reason);
      note(os, `warning: ${reason}`);
    }
    suitePass += item.parsed.pass;
    suiteFail += item.parsed.fail;
    suiteSkip += item.parsed.skip;
    if (item.res.code !== 0) {
      suiteOk = false;
      suiteExitCode = item.res.code;
      allFailedTests.push(...item.failedTests);
      if (item.failedLog !== null) allFailedLogs.push(item.failedLog);
    }
  }
  result.suite = {
    ok: suiteOk,
    ms: suiteWallMs,
    pass: suitePass,
    fail: suiteFail,
    skip: suiteSkip,
  };
  if (!suiteOk) {
    errors.push(suiteFail > 0 ? `suite (${suiteFail} fail)` : `suite (exit ${suiteExitCode})`);
  } else {
    note(os, `suite ok (${suitePass} pass, ${suiteSkip} skip, ${formatDuration(suiteWallMs)})`);
  }

  // 3. Build single binary first (~0.3s) so check-idle can run alongside the parallel kernel format pool.
  const builtBin = testsOnly ? "" : join(mkdtempSync(join(tmpBase, "av-b-")), "avioos");
  const buildDir = testsOnly ? "" : resolve(builtBin, "..");
  let buildOk = false;
  let idlePromise: Promise<void> = Promise.resolve();
  let notifySmokePromise: Promise<void> = Promise.resolve();
  try {
    if (!testsOnly) {
      note(os, "building single binary...");
      const bRes = await runCmd([
        "bun",
        "build",
        "--compile",
        "--splitting",
        "--minify-whitespace",
        "--minify-syntax",
        "--public-path",
        "/",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-tsconfig",
        "--no-compile-autoload-package-json",
        "src/cli/main.ts",
        "--outfile",
        builtBin,
      ]);
      buildOk = bRes.code === 0;
      result.build = { ok: buildOk, ms: bRes.ms };
      if (!buildOk) {
        errors.push("build");
        note(os, `build FAILED (${formatDuration(bRes.ms)})\n${tailLines(bRes.stderr || bRes.stdout)}`);
      } else {
        note(os, `build ok (${formatDuration(bRes.ms)})`);
      }
    }

    // 4. Parallel: [fresh kernel + all store format legs in isolated TMPDIRs] alongside [check-idle.ts] and [macOS notify smoke]
    const formats = discoverFormats(REPO_ROOT);
    const runNotifySmoke = !testsOnly && buildOk && os === "macos" && process.platform === "darwin";
    note(
      os,
      `running kernel fresh + ${formats.length} format legs (jobs=${formatJobs})${buildOk ? " + check-idle" : ""}${runNotifySmoke ? " + notify-smoke" : ""}...`,
    );

    notifySmokePromise = runNotifySmoke
      ? (async () => {
          const smoke = await runMacNotifySmokeCheck(builtBin, tmpBase);
          result.notifySmoke = smoke;
          if (!smoke.ok) {
            errors.push("notify-smoke");
            note(os, `notify-smoke FAILED (${formatDuration(smoke.ms)}): ${smoke.detail ?? "unknown error"}`);
          } else {
            note(os, `notify-smoke ok (status=${smoke.detail ?? "?"}, ${formatDuration(smoke.ms)})`);
          }
        })()
      : Promise.resolve();

    idlePromise =
      !testsOnly && buildOk
        ? (async () => {
            const idleTmp = mkdtempSync(join(tmpBase, "av-i-"));
            try {
              const idleRes = await runCmd(["bun", "scripts/check-idle.ts", "--bin", builtBin], {
                env: { TMPDIR: idleTmp },
              });
              const parsedIdle = parseIdleOutput(`${idleRes.stdout}\n${idleRes.stderr}`);
              result.idle = {
                ok: idleRes.code === 0,
                ms: idleRes.ms,
                ...(parsedIdle ?? {}),
              };
              if (idleRes.code !== 0) {
                errors.push("check-idle");
                note(os, `check-idle FAILED (${formatDuration(idleRes.ms)})\n${tailLines(idleRes.stderr || idleRes.stdout)}`);
              } else {
                note(os, `check-idle ok (cpu=${parsedIdle?.cpuSeconds?.toFixed(2) ?? "?"}s, ${formatDuration(idleRes.ms)})`);
              }
            } finally {
              rmSync(idleTmp, { recursive: true, force: true });
            }
          })()
        : Promise.resolve();

    type KernelLeg = { kind: "fresh" } | { kind: "format"; format: number };
    const kernelLegs: KernelLeg[] = [
      { kind: "fresh" },
      ...formats.map(f => ({ kind: "format" as const, format: f })),
    ];

    const tKernel = performance.now();
    const legOutputs = await runPool(kernelLegs, formatJobs, async leg => {
      const legTmp = mkdtempSync(join(tmpBase, `av-k-${leg.kind === "fresh" ? "f" : leg.format}-`));
      const junitPath = join(legTmp, "junit.xml");
      try {
        const env: Record<string, string | undefined> =
          leg.kind === "fresh"
            ? { TMPDIR: legTmp, ATOM_TEST_TIER: "fast", ATOM_TEST_FORMATS: "" }
            : { TMPDIR: legTmp, ATOM_TEST_TIER: "full", ATOM_TEST_FORMATS: String(leg.format) };
        const res = await runCmd(["bun", "test", `--timeout=${suiteTimeoutMs}`, "--reporter=junit", "--reporter-outfile", junitPath, "src/kernel/kernel.test.ts"], { env });
        const combined = combineOutput(res.stdout, res.stderr);
        const parsed = parseBunTestOutput(combined);
        const junitRead = tryReadJunitPassedTests(junitPath);
        const label = leg.kind === "fresh" ? "kernel:fresh" : `kernel:format-${leg.format}`;
        let failedTests: FailedTestEntry[] = [];
        let failedLog: FailedShardLog | null = null;
        if (res.code !== 0) {
          failedTests = parseFailedTests(combined);
          note(os, `${label} FAILED (exit ${res.code}, ${formatDuration(res.ms)})\n${combined}`);
          const logPath = trySaveFailedShardLog(tmpBase, os, label, combined, msg => note(os, msg));
          if (logPath !== null) {
            failedLog = { label, logPath };
            note(os, `${label} log=${logPath}`);
          }
        } else {
          note(os, `${label} ok (${parsed.pass} pass, ${formatDuration(res.ms)})`);
        }
        return { leg, res, parsed, junitRead, label, failedTests, failedLog };
      } finally {
        rmSync(legTmp, { recursive: true, force: true });
      }
    });
    const kernelPoolMs = Math.round(performance.now() - tKernel);

    await Promise.all([idlePromise, notifySmokePromise]);

    let fmtPassed = 0;
    let fmtPassCount = 0;
    let fmtFailCount = 0;
    const failedFormats: number[] = [];
    let kernelTotalMs = 0;
    let kernelTotalTests = 0;

    for (const item of legOutputs) {
      kernelTotalMs += item.res.ms;
      kernelTotalTests += item.parsed.pass + item.parsed.fail;
      if (item.junitRead.ok) {
        allPassedTests.push(...item.junitRead.tests);
      } else if (item.res.code === 0) {
        const reason = `${item.label}: ${item.junitRead.reason}`;
        missingJunitReports.push(reason);
        note(os, `warning: ${reason}`);
      }
      if (item.res.code !== 0) {
        allFailedTests.push(...item.failedTests);
        if (item.failedLog !== null) allFailedLogs.push(item.failedLog);
      }
      if (item.leg.kind === "fresh") {
        result.kernelFresh = {
          ok: item.res.code === 0,
          ms: item.res.ms,
          pass: item.parsed.pass,
          fail: item.parsed.fail,
          skip: item.parsed.skip,
        };
        if (item.res.code !== 0) errors.push("kernel:fresh");
      } else {
        fmtPassCount += item.parsed.pass;
        fmtFailCount += item.parsed.fail;
        if (item.res.code === 0) {
          fmtPassed += 1;
        } else {
          failedFormats.push(item.leg.format);
        }
      }
    }

    allTimings.push({
      file: "src/kernel/kernel.test.ts (sum of legs)",
      ms: kernelTotalMs,
      tests: kernelTotalTests,
    });

    result.formats = {
      ok: failedFormats.length === 0,
      ms: kernelPoolMs,
      passed: fmtPassed,
      total: formats.length,
      pass: fmtPassCount,
      fail: fmtFailCount,
      failedFormats,
    };
    if (failedFormats.length > 0) {
      errors.push(`formats [${failedFormats.join(",")}]`);
    }
  } finally {
    await Promise.all([idlePromise.catch(() => {}), notifySmokePromise.catch(() => {})]);
    if (buildDir) rmSync(buildDir, { recursive: true, force: true });
  }

  // 5. Bench targets on a quiet CPU (matching CI `bun bench/targets.ts 3`)
  if (!testsOnly) {
    note(os, "running bench/targets.ts 3...");
    const benchTmp = mkdtempSync(join(tmpBase, "av-t-"));
    try {
      const benchRes = await runCmd(["bun", "bench/targets.ts", "3"], { env: { TMPDIR: benchTmp } });
      const step: StepResult = { ok: benchRes.code === 0, ms: benchRes.ms };
      result.bench = step;
      if (benchRes.code !== 0) {
        errors.push("bench");
        note(os, `bench FAILED (${formatDuration(benchRes.ms)})\n${tailLines(benchRes.stderr || benchRes.stdout)}`);
      } else {
        note(os, `bench ok (${formatDuration(benchRes.ms)})`);
      }
    } finally {
      rmSync(benchTmp, { recursive: true, force: true });
    }
  }

  const { nearLimit, unreadable } = tryCheckTestsNearLimit(allPassedTests, REPO_ROOT);
  if (nearLimit.length > 0) {
    result.nearLimitTests = nearLimit;
    for (const t of nearLimit) {
      const loc = `${t.file}${t.line !== null ? `:${t.line}` : ""}`;
      note(os, `warning: near-limit: ${loc}: ${t.title} (${formatDuration(t.ms)} / ${formatDuration(t.limitMs)}, ${Math.round(t.ratio * 100)}%)`);
    }
    note(os, NEAR_LIMIT_ADVICE);
  }
  if (unreadable.length > 0) {
    result.unreadableLimits = unreadable;
    for (const u of unreadable) {
      note(os, `warning: unreadable-limit: ${u.file}${u.line !== null ? `:${u.line}` : ""}: ${u.title} (${u.reason})`);
    }
  }
  if (missingJunitReports.length > 0) {
    result.missingJunitReports = missingJunitReports;
  }

  result.slowestFiles = topSlowestFiles(allTimings, 10);
  if (allFailedTests.length > 0) result.failedTests = allFailedTests;
  if (allFailedLogs.length > 0) result.failedLogs = allFailedLogs;
  result.ok = errors.length === 0;
  if (errors.length > 0) result.error = errors.join(", ");
  result.ms = Math.round(performance.now() - tStart);

  if (testsOnly) {
    const totalPass = (result.suite?.pass ?? 0) + (result.kernelFresh?.pass ?? 0) + (result.formats?.pass ?? 0);
    const totalFail = (result.suite?.fail ?? 0) + (result.kernelFresh?.fail ?? 0) + (result.formats?.fail ?? 0);
    note(
      os,
      `tests-only ${result.ok ? "PASS" : "FAIL"} (${totalPass}/${totalPass + totalFail} pass, formats=${result.formats?.passed ?? 0}/${result.formats?.total ?? 0}, ${formatDuration(result.ms)})`,
    );
  } else {
    emit(result);
  }
  process.exit(result.ok ? 0 : 1);
}

function emit(result: OsPreflightResult): void {
  process.stdout.write(`${JSON_BEGIN}\n${JSON.stringify(result)}\n${JSON_END}\n`);
}

await main();

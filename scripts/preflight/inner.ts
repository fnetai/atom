#!/usr/bin/env bun
// Inner single-OS runner for `bun run preflight` (executes natively on macOS or inside Linux Docker).
// Runs the complete CI full tier:
//   1. `bun run typecheck`
//   2. All non-kernel.test.ts test files with CI=1 & ATOM_TEST_TIER=full (real Chrome required)
//   3. `bun run build` + parallel: [fresh kernel.test.ts + all store format fixtures in isolated TMPDIRs,
//      check-idle.ts on ./avioos]
//   4. `bun bench/targets.ts 3` on a quiet CPU after tests finish

import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { discoverFormats } from "../ci/tier";
import {
  formatDuration,
  JSON_BEGIN,
  JSON_END,
  parseBunTestOutput,
  parseIdleOutput,
  topSlowestFiles,
  type FileTiming,
  type OsPreflightResult,
  type PreflightOs,
  type StepResult,
} from "./lib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function parseInnerArgs(argv: readonly string[]): { os: PreflightOs; formatJobs: number } {
  let os: PreflightOs = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  let formatJobs = 4;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--os") {
      os = argv[++i] as PreflightOs;
    } else if (arg === "--format-jobs") {
      const raw = argv[++i] ?? "";
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      const n = Number(raw);
      if (n < 1 || n > 16) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      formatJobs = n;
    }
  }
  return { os, formatJobs };
}

function collectTestFiles(root: string): string[] {
  const dirs = ["contract", "oracle", "scripts", "src"];
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === "node_modules" || name === ".git") continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) {
        const rel = relative(root, full).replaceAll("\\", "/");
        if (rel !== "src/kernel/kernel.test.ts") found.push(rel);
      }
    }
  };
  for (const d of dirs) walk(join(root, d));
  return found.sort();
}

async function runCmd(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...opts.env },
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

function note(os: PreflightOs, msg: string): void {
  process.stderr.write(`[${os}] ${msg}\n`);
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
  const { os, formatJobs } = parseInnerArgs(process.argv.slice(2));
  const tStart = performance.now();
  const allTimings: FileTiming[] = [];
  const errors: string[] = [];

  const result: OsPreflightResult = {
    os,
    ok: false,
    ms: 0,
    slowestFiles: [],
  };

  // 1. Typecheck
  note(os, "typecheck...");
  const tc = await runCmd(["bun", "run", "typecheck"]);
  result.typecheck = { ok: tc.code === 0, ms: tc.ms };
  if (tc.code !== 0) {
    note(os, `typecheck FAILED (${formatDuration(tc.ms)})\n${tailLines(tc.stderr || tc.stdout)}`);
    result.error = "typecheck failed";
    result.ms = Math.round(performance.now() - tStart);
    emit(result);
    process.exit(1);
  }
  note(os, `typecheck ok (${formatDuration(tc.ms)})`);

  // 2. Full non-kernel test suite (with real Chrome required via CI=1 & ATOM_TEST_TIER=full)
  const nonKernelFiles = collectTestFiles(REPO_ROOT);
  note(os, `running ${nonKernelFiles.length} non-kernel test files (full + Chrome)...`);
  const suiteRes = await runCmd(["bun", "test", ...nonKernelFiles], {
    env: { CI: "1", ATOM_TEST_TIER: "full", ATOM_TEST_FORMATS: "" },
  });
  const suiteParsed = parseBunTestOutput(`${suiteRes.stdout}\n${suiteRes.stderr}`);
  allTimings.push(...suiteParsed.files);
  result.suite = {
    ok: suiteRes.code === 0,
    ms: suiteRes.ms,
    pass: suiteParsed.pass,
    fail: suiteParsed.fail,
    skip: suiteParsed.skip,
  };
  if (suiteRes.code !== 0) {
    errors.push(`suite (${suiteParsed.fail} fail)`);
    note(os, `suite FAILED (${suiteParsed.pass} pass, ${suiteParsed.fail} fail, ${formatDuration(suiteRes.ms)})\n${tailLines(suiteRes.stderr || suiteRes.stdout, 40)}`);
  } else {
    note(os, `suite ok (${suiteParsed.pass} pass, ${suiteParsed.skip} skip, ${formatDuration(suiteRes.ms)})`);
  }

  // 3. Build single binary first (~0.3s) so check-idle can run alongside the parallel kernel format pool.
  const builtBin = join(mkdtempSync(join(tmpdir(), "atom-preflight-bin-")), "avioos");
  const buildDir = resolve(builtBin, "..");
  let buildOk = false;
  let idlePromise: Promise<void> = Promise.resolve();
  try {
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

    // 4. Parallel: [fresh kernel + all store format legs in isolated TMPDIRs] alongside [check-idle.ts]
    const formats = discoverFormats(REPO_ROOT);
    note(os, `running kernel fresh + ${formats.length} format legs (jobs=${formatJobs})${buildOk ? " + check-idle" : ""}...`);

    idlePromise = buildOk
      ? (async () => {
          const idleTmp = mkdtempSync(join(tmpdir(), "atom-preflight-idle-"));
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
      const legTmp = mkdtempSync(join(tmpdir(), `atom-preflight-k-${leg.kind === "fresh" ? "fresh" : leg.format}-`));
      try {
        const env: Record<string, string | undefined> =
          leg.kind === "fresh"
            ? { TMPDIR: legTmp, ATOM_TEST_TIER: "fast", ATOM_TEST_FORMATS: "" }
            : { TMPDIR: legTmp, ATOM_TEST_TIER: "full", ATOM_TEST_FORMATS: String(leg.format) };
        const res = await runCmd(["bun", "test", "src/kernel/kernel.test.ts"], { env });
        const parsed = parseBunTestOutput(`${res.stdout}\n${res.stderr}`);
        const label = leg.kind === "fresh" ? "kernel:fresh" : `kernel:format-${leg.format}`;
        if (res.code !== 0) {
          note(os, `${label} FAILED (${formatDuration(res.ms)})\n${tailLines(res.stderr || res.stdout, 25)}`);
        } else {
          note(os, `${label} ok (${parsed.pass} pass, ${formatDuration(res.ms)})`);
        }
        return { leg, res, parsed };
      } finally {
        rmSync(legTmp, { recursive: true, force: true });
      }
    });
    const kernelPoolMs = Math.round(performance.now() - tKernel);

    await idlePromise;

    let fmtPassed = 0;
    let fmtPassCount = 0;
    let fmtFailCount = 0;
    const failedFormats: number[] = [];
    let kernelTotalMs = 0;
    let kernelTotalTests = 0;

    for (const item of legOutputs) {
      kernelTotalMs += item.res.ms;
      kernelTotalTests += item.parsed.pass + item.parsed.fail;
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
    await idlePromise.catch(() => {});
    rmSync(buildDir, { recursive: true, force: true });
  }

  // 5. Bench targets on a quiet CPU (matching CI `bun bench/targets.ts 3`)
  note(os, "running bench/targets.ts 3...");
  const benchTmp = mkdtempSync(join(tmpdir(), "atom-preflight-bench-"));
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

  result.slowestFiles = topSlowestFiles(allTimings, 10);
  result.ok = errors.length === 0;
  if (errors.length > 0) result.error = errors.join(", ");
  result.ms = Math.round(performance.now() - tStart);

  emit(result);
  process.exit(result.ok ? 0 : 1);
}

function emit(result: OsPreflightResult): void {
  process.stdout.write(`${JSON_BEGIN}\n${JSON.stringify(result)}\n${JSON_END}\n`);
}

await main();

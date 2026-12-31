#!/usr/bin/env bun
// `bun run preflight`: local multi-OS preflight harness (macOS native + Linux Docker in parallel,
// plus Windows 11 Parallels VM seam ready for the Windows 11 chapter, and opt-in --pg / --cluster).
// Goal: the merge queue confirms; it never discovers.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { changedFilesLocally, isTestOnlyPath } from "../ci/tier";
import {
  ALL_OSES,
  DEFAULT_OSES,
  DOCKER_TEST_LABEL,
  encodePowerShellCommand,
  extractPreflightJson,
  formatDuration,
  formatFailedSummaryLines,
  formatNearLimitSummaryLines,
  formatOsSummaryLine,
  formatPrSummaryLine,
  isTransientPrlctlError,
  MIN_DOCKER_FREE_MB,
  parseDockerFreeMb,
  parseLaunchServicesCheckOutput,
  parsePreflightArgs,
  shortTmpRoot,
  trySaveFailedShardLog,
  type GatedLegResult,
  type OsPreflightResult,
  type PreflightOptions,
  type PreflightOs,
  type PreflightReport,
  sumBunTestRuns,
} from "./lib";

const REPO_ROOT = process.env.ATOM_PREFLIGHT_REPO_ROOT ? resolve(process.env.ATOM_PREFLIGHT_REPO_ROOT) : resolve(import.meta.dir, "..", "..");
const CHANGELOG_SCRIPT = resolve(import.meta.dir, "..", "ci", "changelog.ts");
const BUILTIN_PINS_SCRIPT = resolve(import.meta.dir, "..", "ci", "builtin-pins.ts");
const PREFLIGHT_DOCKERFILE = join(REPO_ROOT, "scripts", "preflight", "Dockerfile");

function printHelp(bunVersion: string): void {
  console.log(`Usage: bun run preflight [options]

Runs the full verification suite locally across OS legs in parallel so every PR is
sent to GitHub knowing it will pass.

Options:
  --os <list>           Comma-separated OSes from ${ALL_OSES.join(",")} (default: ${DEFAULT_OSES.join(",")})
  --suite-jobs <n>      Parallel non-kernel test suite shards per OS, 1..8 (default: 2)
  --format-jobs <n>     Parallel kernel format workers per OS, 1..16 (default: 4)
  --image <tag>         Linux Docker image tag (default: atom-preflight:bun${bunVersion})
  --build-image         Rebuild the Linux preflight image from scripts/preflight/Dockerfile
  --vm <name>           Parallels Windows VM name for the windows seam (default: Windows 11)
  --pg                  Also run gated PostgreSQL tests (postgres.test.ts + bin-copy.test.ts)
  --cluster             Also run full gated PostgreSQL + multi-replica cluster suite
  --full                Force the full suite even when only *.test.ts(x) files changed
  --no-changelog        Opt out of RT10 changelog check for internal-only PRs ('Changelog: none' / 'no-changelog' label)
  --json                Print the full JSON report after the summary
  -h, --help            Show this help
`);
}

const activeChildren = new Set<ReturnType<typeof Bun.spawn>>();

async function runSimple(
  cmd: string[],
  opts: { cwd?: string; streamStderr?: boolean; trackChild?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (opts.trackChild) activeChildren.add(proc);
  try {
    let stderr = "";
    const stderrPromise = (async () => {
      const reader = proc.stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value, { stream: true });
        stderr += chunk;
        if (opts.streamStderr) process.stderr.write(chunk);
      }
      stderr += dec.decode();
    })();
    const [stdout, , code] = await Promise.all([new Response(proc.stdout).text(), stderrPromise, proc.exited]);
    return { code, stdout, stderr, ms: Math.round(performance.now() - t0) };
  } finally {
    activeChildren.delete(proc);
  }
}

async function ensureDockerReady(opts: PreflightOptions): Promise<void> {
  const info = await runSimple(["docker", "info", "--format", "{{.ServerVersion}}"]);
  if (info.code !== 0) {
    throw new Error(`Docker daemon is not reachable (start Docker/Colima first): ${info.stderr.trim()}`);
  }

  let needBuild = opts.buildImage;
  if (!needBuild) {
    const inspect = await runSimple(["docker", "image", "inspect", opts.image]);
    if (inspect.code !== 0) needBuild = true;
  }

  if (needBuild) {
    process.stderr.write(`[linux] building ${opts.image} from scripts/preflight/Dockerfile...\n`);
    const build = await runSimple(
      ["docker", "build", "-f", PREFLIGHT_DOCKERFILE, "-t", opts.image, join(REPO_ROOT, "scripts", "preflight")],
      { streamStderr: false },
    );
    if (build.code !== 0) {
      throw new Error(`Failed to build ${opts.image}:\n${build.stderr || build.stdout}`);
    }
    process.stderr.write(`[linux] built ${opts.image} (${formatDuration(build.ms)})\n`);
  }

  // Up-front Docker VM free-space check (fails fast before launching full suite).
  const df = await runSimple(["docker", "run", "--rm", "--label", DOCKER_TEST_LABEL, opts.image, "df", "-Pm", "/"]);
  if (df.code !== 0) {
    throw new Error(`Docker free-space check failed: ${df.stderr.trim() || df.stdout.trim()}`);
  }
  const freeMb = parseDockerFreeMb(df.stdout);
  if (freeMb === null) {
    throw new Error(`Could not parse Docker free space from df output: ${df.stdout.trim()}`);
  }
  if (freeMb < MIN_DOCKER_FREE_MB) {
    throw new Error(
      `Docker VM has only ${freeMb} MiB free (minimum ${MIN_DOCKER_FREE_MB} MiB required). Prune unused images/volumes before running preflight.`,
    );
  }
  process.stderr.write(`[linux] docker ready (${opts.image}, ${freeMb} MiB free)\n`);
}

async function listLeftoverTestContainers(): Promise<string[]> {
  const [containers, volumes] = await Promise.all([
    runSimple(["docker", "ps", "-a", "--filter", `label=${DOCKER_TEST_LABEL}`, "--format", "{{.ID}} {{.Names}}"]),
    runSimple(["docker", "volume", "ls", "--filter", `label=${DOCKER_TEST_LABEL}`, "--format", "volume:{{.Name}}"]),
  ]);
  const out: string[] = [];
  if (containers.code !== 0) {
    out.push(`docker-ps-failed(code=${containers.code})`);
  } else {
    out.push(...containers.stdout.split("\n").map(l => l.trim()).filter(Boolean));
  }
  if (volumes.code !== 0) {
    out.push(`docker-volume-ls-failed(code=${volumes.code})`);
  } else {
    out.push(...volumes.stdout.split("\n").map(l => l.trim()).filter(Boolean));
  }
  return out;
}

async function checkMacLaunchServicesHygiene(): Promise<{ ok: boolean; stale: string[] }> {
  const res = await runSimple(["bun", join(REPO_ROOT, "scripts", "macos", "clean-launchservices.ts"), "--check"]);
  const stale = parseLaunchServicesCheckOutput(res.stdout);
  if (res.code === 0 && stale.length === 0) {
    return { ok: true, stale: [] };
  }
  if (stale.length > 0) {
    return { ok: false, stale };
  }
  const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
  return { ok: false, stale: [`clean-launchservices-failed(${detail})`] };
}

async function runPrlctlWithRetry(args: string[], attempts = 3): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  let last = { code: 1, stdout: "", stderr: "", ms: 0 };
  for (let i = 0; i < attempts; i++) {
    last = await runSimple(["prlctl", ...args]);
    if (last.code === 0) return last;
    if (!isTransientPrlctlError(`${last.stdout}\n${last.stderr}`)) return last;
    await Bun.sleep(1000 * (i + 1));
  }
  return last;
}

async function runMacOsLeg(opts: PreflightOptions, onlyFiles?: readonly string[]): Promise<OsPreflightResult> {
  const t0 = performance.now();
  if (process.platform !== "darwin") {
    return {
      os: "macos",
      ok: false,
      ms: Math.round(performance.now() - t0),
      slowestFiles: [],
      error: `macos leg requires darwin host (running on ${process.platform})`,
    };
  }
  const innerArgs = ["bun", "scripts/preflight/inner.ts", "--os", "macos", "--suite-jobs", String(opts.suiteJobs), "--format-jobs", String(opts.formatJobs)];
  if (onlyFiles && onlyFiles.length > 0) innerArgs.push("--only-files", onlyFiles.join(","));
  const res = await runSimple(
    innerArgs,
    { streamStderr: true, trackChild: true },
  );
  const parsed = extractPreflightJson(res.stdout);
  const saveHostLog = (os: "macos" | "linux", content: string) =>
    trySaveFailedShardLog(shortTmpRoot(process.platform, tmpdir()), os, "leg", content, msg => process.stderr.write(`[${os}] ${msg}\n`));
  if (parsed !== null) {
    if (res.code !== 0) parsed.ok = false;
    if (!parsed.ok && (parsed.failedLogs?.some(l => !existsSync(l.logPath)) || !parsed.failedLogs?.length)) {
      const hostLog = saveHostLog("macos", res.stderr || res.stdout);
      const kept = (parsed.failedLogs ?? []).filter(l => existsSync(l.logPath));
      parsed.failedLogs = hostLog !== null ? [...kept, { label: "macos leg", logPath: hostLog }] : kept;
    }
    return parsed;
  }
  const hostLog = saveHostLog("macos", res.stderr || res.stdout);
  return {
    os: "macos",
    ok: false,
    ms: res.ms,
    slowestFiles: [],
    failedLogs: hostLog !== null ? [{ label: "macos leg", logPath: hostLog }] : [],
    error: `inner runner exited ${res.code} without JSON report`,
  };
}

async function runLinuxLeg(opts: PreflightOptions, activeContainers: Set<string>, onlyFiles?: readonly string[]): Promise<OsPreflightResult> {
  const name = `atom-preflight-${randomBytes(5).toString("hex")}`;
  activeContainers.add(name);
  try {
    const onlyCsv = onlyFiles && onlyFiles.length > 0 ? onlyFiles.join(",") : "";
    const res = await runSimple(
      [
        "docker",
        "run",
        "--rm",
        "--init",
        "--shm-size=1g",
        "--name",
        name,
        "--label",
        DOCKER_TEST_LABEL,
        "-v",
        `${REPO_ROOT}:/src:ro`,
        opts.image,
        "bash",
        "-euo",
        "pipefail",
        "-c",
        'mkdir -p /work && tar -C /src --exclude=.git --exclude=./avioos -cf - . | tar -C /work -xf - && cd /work && if [ -n "$3" ]; then bun scripts/preflight/inner.ts --os linux --suite-jobs "$1" --format-jobs "$2" --only-files "$3"; else bun scripts/preflight/inner.ts --os linux --suite-jobs "$1" --format-jobs "$2"; fi',
        "_",
        String(opts.suiteJobs),
        String(opts.formatJobs),
        onlyCsv,
      ],
      { streamStderr: true, trackChild: true },
    );
    const parsed = extractPreflightJson(res.stdout);
    const saveLinuxHostLog = (content: string) =>
      trySaveFailedShardLog(shortTmpRoot(process.platform, tmpdir()), "linux", "leg", content, msg => process.stderr.write(`[linux] ${msg}\n`));
    if (parsed !== null) {
      if (res.code !== 0) parsed.ok = false;
      if (!parsed.ok) {
        // Docker runs with `--rm`, so container temp paths vanish when the leg ends: persist full output on the host.
        const hostLog = saveLinuxHostLog(res.stderr || res.stdout);
        parsed.failedLogs = hostLog !== null ? [{ label: "linux leg", logPath: hostLog }] : [];
      }
      return parsed;
    }
    const hostLog = saveLinuxHostLog(res.stderr || res.stdout);
    return {
      os: "linux",
      ok: false,
      ms: res.ms,
      slowestFiles: [],
      failedLogs: hostLog !== null ? [{ label: "linux leg", logPath: hostLog }] : [],
      error: `docker leg exited ${res.code} without JSON report`,
    };
  } finally {
    await runSimple(["docker", "rm", "-fv", name]).catch(() => {});
    activeContainers.delete(name);
  }
}

/**
 * 3-OS seam for Windows 11 (Parallels VM): acquires the shared `C:\preflight\lock.ps1 -Owner atom`
 * lock with retry and detached stdin (`</dev/null`), verifies `C:\preflight\atom` and Bun inside
 * the VM, always releases the lock in `finally` (and on SIGINT/SIGTERM), and reports seam readiness
 * until the Windows 11 chapter enables running the full suite there.
 */
async function runWindowsSeam(opts: PreflightOptions, cleanupHooks: Set<() => Promise<void>>): Promise<OsPreflightResult> {
  const t0 = performance.now();
  const list = await runSimple(["prlctl", "list", "-a", "-o", "name", "--no-header"]);
  const vmNames = list.stdout
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  if (list.code !== 0 || !vmNames.includes(opts.vmName)) {
    return {
      os: "windows",
      ok: false,
      seamOnly: true,
      ms: Math.round(performance.now() - t0),
      slowestFiles: [],
      error: `Parallels VM "${opts.vmName}" not found or prlctl unavailable`,
    };
  }

  let lockHeld = false;
  const releaseLock = async (): Promise<void> => {
    if (!lockHeld) return;
    lockHeld = false;
    await runPrlctlWithRetry([
      "exec",
      opts.vmName,
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\preflight\\lock.ps1",
      "release",
      "-Owner",
      "atom",
    ]).catch(() => {});
  };

  try {
    const acq = await runPrlctlWithRetry([
      "exec",
      opts.vmName,
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\preflight\\lock.ps1",
      "acquire",
      "-Owner",
      "atom",
    ]);
    if (acq.code !== 0 || !/acquired/i.test(`${acq.stdout}\n${acq.stderr}`)) {
      return {
        os: "windows",
        ok: false,
        seamOnly: true,
        ms: Math.round(performance.now() - t0),
        slowestFiles: [],
        error: `failed to acquire C:\\preflight\\lock.ps1 (${acq.stderr.trim() || acq.stdout.trim()})`,
      };
    }
    lockHeld = true;
    cleanupHooks.add(releaseLock);

    const probePs = [
      `$ErrorActionPreference = 'Stop'`,
      `if (-not (Test-Path 'C:\\preflight\\atom')) { New-Item -ItemType Directory -Path 'C:\\preflight\\atom' -Force | Out-Null }`,
      `$bunExe = 'C:\\WINDOWS\\system32\\config\\systemprofile\\.bun\\bin\\bun.exe'`,
      `if (-not (Test-Path $bunExe)) { $bunExe = (Get-Command bun).Source }`,
      `$ver = & $bunExe --version`,
      `Write-Output ("BUN=" + $ver.Trim())`,
    ].join("\n");

    const probe = await runPrlctlWithRetry([
      "exec",
      opts.vmName,
      "powershell.exe",
      "-NoProfile",
      "-EncodedCommand",
      encodePowerShellCommand(probePs),
    ]);
    if (probe.code !== 0) {
      return {
        os: "windows",
        ok: false,
        seamOnly: true,
        ms: Math.round(performance.now() - t0),
        slowestFiles: [],
        error: `Windows seam probe failed: ${probe.stderr.trim() || probe.stdout.trim()}`,
      };
    }
    const verMatch = /BUN=([^\r\n]+)/.exec(probe.stdout);
    const guestBun = verMatch?.[1]?.trim() ?? "unknown";
    return {
      os: "windows",
      ok: true,
      seamOnly: true,
      ms: Math.round(performance.now() - t0),
      slowestFiles: [],
      error: `seam ok (lock + C:\\preflight\\atom + Bun ${guestBun}; full suite turns on in Windows 11 chapter)`,
    };
  } finally {
    await releaseLock();
    cleanupHooks.delete(releaseLock);
  }
}

async function runGatedClusterLeg(mode: "pg" | "cluster"): Promise<GatedLegResult> {
  const args =
    mode === "pg"
      ? ["run", "test:cluster", "src/kernel/postgres.test.ts", "src/server/bin-copy.test.ts", "src/server/opened.test.ts", "src/server/part6a-server.test.ts", "src/server/part6b-home.test.ts"]
      : ["run", "test:cluster"];
  process.stderr.write(`[${mode}] running bun ${args.join(" ")}...\n`);
  const res = await runSimple(["bun", ...args], { streamStderr: true, trackChild: true });
  // Each file runs in a process of its own (`scripts/cluster/run-each.ts`), so there is one summary per file.
  const parsed = sumBunTestRuns(`${res.stdout}\n${res.stderr}`);
  return {
    name: mode,
    ok: res.code === 0,
    ms: res.ms,
    pass: parsed.pass,
    fail: parsed.fail,
    skip: parsed.skip,
    ...(res.code !== 0 ? { error: `exit ${res.code}` } : {}),
  };
}

async function main(): Promise<void> {
  const bunVersion = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
  let opts: PreflightOptions;
  try {
    opts = parsePreflightArgs(process.argv.slice(2), bunVersion);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp(bunVersion);
    process.exit(0);
  }

  // Enforce local Bun parity with `.bun-version` when running native macOS leg.
  if (opts.oses.includes("macos") && Bun.version !== bunVersion) {
    console.error(`Bun version mismatch: local Bun is ${Bun.version}, but .bun-version pins ${bunVersion}.`);
    process.exit(1);
  }

  // RT10: fail fast before Docker or suites start when user-visible files lack a changelog fragment.
  const changelogArgs = [process.execPath, CHANGELOG_SCRIPT, "--local", "--repo-root", REPO_ROOT];
  if (opts.noChangelog) changelogArgs.push("--label", "no-changelog");
  const changelogRes = await runSimple(changelogArgs, { cwd: REPO_ROOT });
  if (changelogRes.code !== 0) {
    const detail = changelogRes.stderr.trim() || changelogRes.stdout.trim();
    if (detail) console.error(detail);
    console.error("Pass --no-changelog if this PR is internal-only and opted out via 'Changelog: none' or the 'no-changelog' label.");
    process.exit(1);
  }
  const changelogLine = changelogRes.stdout.trim();
  if (changelogLine) process.stderr.write(`${changelogLine}\n`);

  // FL13, FL14: fail fast before Docker or suites start if built-in app pins already on main were edited or removed.
  let pinBaseRef: string | null = null;
  for (const candidate of ["origin/main", "main"]) {
    const mb = await runSimple(["git", "merge-base", candidate, "HEAD"], { cwd: REPO_ROOT });
    if (mb.code === 0 && mb.stdout.trim()) {
      pinBaseRef = mb.stdout.trim();
      break;
    }
  }
  if (pinBaseRef === null) {
    const parent = await runSimple(["git", "rev-parse", "--verify", "HEAD^1^{commit}"], { cwd: REPO_ROOT });
    if (parent.code === 0 && parent.stdout.trim()) pinBaseRef = parent.stdout.trim();
  }
  if (pinBaseRef !== null) {
    const pinsRes = await runSimple([process.execPath, BUILTIN_PINS_SCRIPT, "--repo-root", REPO_ROOT, "--base-ref", pinBaseRef], {
      cwd: REPO_ROOT,
    });
    if (pinsRes.code !== 0) {
      const detail = pinsRes.stderr.trim() || pinsRes.stdout.trim();
      if (detail) console.error(detail);
      process.exit(1);
    }
    const pinsLine = pinsRes.stdout.trim();
    if (pinsLine) process.stderr.write(`${pinsLine}\n`);
  }

  const t0 = performance.now();
  const activeContainers = new Set<string>();
  const cleanupHooks = new Set<() => Promise<void>>();
  let signalHandled = false;
  const cleanupAll = async (exitCode: number) => {
    if (signalHandled) return;
    signalHandled = true;
    for (const child of [...activeChildren]) {
      try {
        child.kill();
      } catch {
        // Child may have already exited.
      }
    }
    for (const hook of [...cleanupHooks]) {
      await hook().catch(() => {});
    }
    for (const name of [...activeContainers]) {
      await runSimple(["docker", "rm", "-fv", name]).catch(() => {});
      activeContainers.delete(name);
    }
    process.exit(exitCode);
  };
  process.on("SIGINT", () => void cleanupAll(130));
  process.on("SIGTERM", () => void cleanupAll(143));

  const usesDocker = opts.oses.includes("linux") || opts.pg || opts.cluster;
  if (opts.oses.includes("linux")) {
    try {
      await ensureDockerReady(opts);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  let shortFiles: string[] | undefined;
  const hasTestOs = opts.oses.some(os => os !== "windows");
  if (!opts.full && !opts.pg && !opts.cluster && hasTestOs && pinBaseRef !== null) {
    let changed: string[] | null = null;
    try {
      changed = changedFilesLocally(REPO_ROOT, pinBaseRef);
    } catch (err) {
      process.stderr.write(`[preflight] could not list changed files (${err instanceof Error ? err.message : String(err)}); running full suite\n`);
    }
    const realRoot = realpathSync(REPO_ROOT);
    const isSafeExistingTest = (f: string): boolean => {
      if (!isTestOnlyPath(f) || f.includes(",")) return false;
      const full = join(REPO_ROOT, f);
      if (!existsSync(full)) return false;
      try {
        if (!statSync(full).isFile()) return false;
        const relReal = relative(realRoot, realpathSync(full)).replaceAll("\\", "/");
        return relReal !== "" && !relReal.startsWith("../") && relReal !== "..";
      } catch {
        return false;
      }
    };
    if (changed !== null && changed.length > 0 && changed.every(isSafeExistingTest)) {
      shortFiles = [...new Set(changed)].sort();
      process.stderr.write(`[preflight] short form (test-only): ${shortFiles.join(", ")} (+ scripts/ci/hygiene.test.ts, typecheck; pass --full for full suite)\n`);
    }
  }

  const legRunners: Record<PreflightOs, () => Promise<OsPreflightResult>> = {
    macos: () => runMacOsLeg(opts, shortFiles),
    linux: () => runLinuxLeg(opts, activeContainers, shortFiles),
    windows: () => runWindowsSeam(opts, cleanupHooks),
  };

  const results = await Promise.all(opts.oses.map(os => legRunners[os]()));

  let gated: GatedLegResult | undefined;
  if (opts.cluster) {
    gated = await runGatedClusterLeg("cluster");
  } else if (opts.pg) {
    gated = await runGatedClusterLeg("pg");
  }

  const dockerLeftovers = usesDocker ? await listLeftoverTestContainers() : [];
  const dockerHygieneOk = dockerLeftovers.length === 0;
  const checksMacLs = opts.oses.includes("macos") && process.platform === "darwin";
  const lsCheck = checksMacLs ? await checkMacLaunchServicesHygiene() : undefined;

  const report: PreflightReport = {
    ok:
      results.every(r => r.ok) &&
      (gated === undefined || gated.ok) &&
      dockerHygieneOk &&
      (lsCheck === undefined || lsCheck.ok),
    bunVersion,
    ms: Math.round(performance.now() - t0),
    results,
    ...(gated ? { gated } : {}),
    dockerHygieneOk,
    dockerLeftovers,
    ...(shortFiles ? { shortFiles } : {}),
    ...(lsCheck ? { launchServicesHygieneOk: lsCheck.ok, launchServicesStale: lsCheck.stale } : {}),
  };

  console.log("\n=== Preflight Summary ===");
  for (const res of report.results) {
    console.log(formatOsSummaryLine(res));
  }
  if (report.gated) {
    const g = report.gated;
    console.log(`${`${g.name}:`.padEnd(9)}${g.ok ? "PASS" : "FAIL"}  tests=${g.pass}/${g.pass + g.fail} (${formatDuration(g.ms)})`);
  }
  if (!report.dockerHygieneOk) {
    console.log(`docker:  FAIL  leftover ${DOCKER_TEST_LABEL} resources: ${report.dockerLeftovers.join(", ")}`);
  }
  if (report.launchServicesHygieneOk === false) {
    console.log(`macos-ls:FAIL  stale LaunchServices registrations: ${report.launchServicesStale?.join(", ")}`);
    console.log("         Run: bun scripts/macos/clean-launchservices.ts --apply");
  }
  for (const line of formatNearLimitSummaryLines(report.results)) {
    console.log(line);
  }

  for (const res of report.results) {
    if (res.slowestFiles.length === 0) continue;
    console.log(`\nTop ${res.slowestFiles.length} slowest files (${res.os}):`);
    for (const [i, f] of res.slowestFiles.entries()) {
      console.log(`  ${String(i + 1).padStart(2)}. ${f.file.padEnd(44)} ${formatDuration(f.ms).padStart(7)} (${f.tests} tests)`);
    }
  }

  for (const line of formatFailedSummaryLines(report.results)) {
    console.log(line);
  }
  console.log(`\n${formatPrSummaryLine(report)}`);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  }

  process.exit(report.ok ? 0 : 1);
}

await main();

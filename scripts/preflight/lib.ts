// Pure helpers for `bun run preflight`: CLI flag parsing, output parsers, formatting,
// Docker free-space validation, and PowerShell/prlctl seam helpers.

import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ALL_OSES = ["macos", "linux", "windows"] as const;
export type PreflightOs = (typeof ALL_OSES)[number];

/** Default OS legs run by `bun run preflight` (Windows turns on in its own chapter). */
export const DEFAULT_OSES: readonly PreflightOs[] = ["macos", "linux"];

export const DOCKER_TEST_LABEL = "com.avioos.test=1";
export const MIN_DOCKER_FREE_MB = 2048;

export const JSON_BEGIN = "__ATOM_PREFLIGHT_JSON_BEGIN__";
export const JSON_END = "__ATOM_PREFLIGHT_JSON_END__";

export interface PreflightOptions {
  oses: PreflightOs[];
  suiteJobs: number;
  formatJobs: number;
  image: string;
  buildImage: boolean;
  vmName: string;
  pg: boolean;
  cluster: boolean;
  noChangelog: boolean;
  json: boolean;
  help: boolean;
}

export interface FileTiming {
  file: string;
  ms: number;
  tests: number;
}

export interface FailedTestEntry {
  file: string;
  title: string;
  error: string;
}

export interface FailedShardLog {
  label: string;
  logPath: string;
}

export interface StepResult {
  ok: boolean;
  ms: number;
  pass?: number;
  fail?: number;
  skip?: number;
  detail?: string;
}

export interface OsPreflightResult {
  os: PreflightOs;
  ok: boolean;
  seamOnly?: boolean;
  ms: number;
  typecheck?: StepResult;
  suite?: StepResult;
  kernelFresh?: StepResult;
  formats?: {
    ok: boolean;
    ms: number;
    passed: number;
    total: number;
    pass: number;
    fail: number;
    failedFormats: number[];
  };
  bench?: StepResult;
  build?: StepResult;
  idle?: StepResult & { cpuSeconds?: number; childrenStart?: number; childrenEnd?: number };
  notifySmoke?: StepResult;
  slowestFiles: FileTiming[];
  failedTests?: FailedTestEntry[];
  failedLogs?: FailedShardLog[];
  error?: string;
}

export interface GatedLegResult {
  name: "pg" | "cluster";
  ok: boolean;
  ms: number;
  pass: number;
  fail: number;
  skip: number;
  error?: string;
}

export interface PreflightReport {
  ok: boolean;
  bunVersion: string;
  ms: number;
  results: OsPreflightResult[];
  gated?: GatedLegResult;
  dockerHygieneOk: boolean;
  dockerLeftovers: string[];
  launchServicesHygieneOk?: boolean;
  launchServicesStale?: string[];
}

export function defaultImageTag(bunVersion: string): string {
  return `atom-preflight:bun${bunVersion.trim()}`;
}

export function parsePreflightArgs(argv: readonly string[], bunVersion: string): PreflightOptions {
  const opts: PreflightOptions = {
    oses: [...DEFAULT_OSES],
    suiteJobs: 2,
    formatJobs: 4,
    image: defaultImageTag(bunVersion),
    buildImage: false,
    vmName: "Windows 11",
    pg: false,
    cluster: false,
    noChangelog: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--build-image") {
      opts.buildImage = true;
      continue;
    }
    if (arg === "--pg") {
      opts.pg = true;
      continue;
    }
    if (arg === "--cluster") {
      opts.cluster = true;
      continue;
    }
    if (arg === "--no-changelog") {
      opts.noChangelog = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    const nextValue = (flag: string): string => {
      const val = argv[++i];
      if (val === undefined || val.startsWith("-")) {
        throw new Error(`Missing value for ${flag}`);
      }
      return val;
    };
    if (arg === "--os") {
      const raw = nextValue("--os");
      const parsed: PreflightOs[] = [];
      for (const part of raw.split(",")) {
        const osName = part.trim().toLowerCase();
        if (!osName) continue;
        if (!(ALL_OSES as readonly string[]).includes(osName)) {
          throw new Error(`Unknown OS '${part}' (expected subset of ${ALL_OSES.join(",")})`);
        }
        const typed = osName as PreflightOs;
        if (!parsed.includes(typed)) parsed.push(typed);
      }
      if (parsed.length === 0) {
        throw new Error("--os must name at least one OS");
      }
      opts.oses = parsed;
      continue;
    }
    if (arg === "--suite-jobs") {
      const raw = nextValue("--suite-jobs");
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --suite-jobs '${raw}' (expected integer 1..8)`);
      const n = Number(raw);
      if (n < 1 || n > 8) throw new Error(`Invalid --suite-jobs '${raw}' (expected integer 1..8)`);
      opts.suiteJobs = n;
      continue;
    }
    if (arg === "--format-jobs") {
      const raw = nextValue("--format-jobs");
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      const n = Number(raw);
      if (n < 1 || n > 16) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      opts.formatJobs = n;
      continue;
    }
    if (arg === "--image") {
      opts.image = nextValue("--image").trim();
      if (!opts.image) throw new Error("--image cannot be empty");
      continue;
    }
    if (arg === "--vm") {
      opts.vmName = nextValue("--vm").trim();
      if (!opts.vmName) throw new Error("--vm cannot be empty");
      continue;
    }
    throw new Error(`Unknown option '${arg}' (run with --help for usage)`);
  }

  return opts;
}

export interface InnerPreflightOptions {
  os: PreflightOs;
  suiteJobs: number;
  formatJobs: number;
  testsOnly: boolean;
  noTypecheck: boolean;
}

export function defaultPreflightOs(platform: NodeJS.Platform = process.platform): PreflightOs {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

/**
 * Returns a short temporary-directory base safe for nested Unix domain sockets.
 * macOS's `tmpdir()` (`/var/folders/xx/<30-char>/T`, 56 bytes realpath) leaves too little headroom
 * under macOS's 103-byte `sun_path` cap once a shard subdirectory is appended; `/tmp` keeps nested
 * socket paths well under the cap.
 */
export function shortTmpRoot(platform: NodeJS.Platform, fallback: string): string {
  return platform === "darwin" ? "/tmp" : fallback;
}

export function parseInnerArgs(
  argv: readonly string[],
  defaultOs: PreflightOs = defaultPreflightOs(),
): InnerPreflightOptions {
  const opts: InnerPreflightOptions = {
    os: defaultOs,
    suiteJobs: 2,
    formatJobs: 4,
    testsOnly: false,
    noTypecheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--tests-only") {
      opts.testsOnly = true;
      continue;
    }
    if (arg === "--no-typecheck") {
      opts.noTypecheck = true;
      continue;
    }
    const nextValue = (flag: string): string => {
      const val = argv[++i];
      if (val === undefined || val.startsWith("-")) {
        throw new Error(`Missing value for ${flag}`);
      }
      return val;
    };
    if (arg === "--os") {
      const raw = nextValue("--os").trim().toLowerCase();
      if (!(ALL_OSES as readonly string[]).includes(raw)) {
        throw new Error(`Unknown OS '${raw}' (expected one of ${ALL_OSES.join(",")})`);
      }
      opts.os = raw as PreflightOs;
      continue;
    }
    if (arg === "--suite-jobs") {
      const raw = nextValue("--suite-jobs");
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --suite-jobs '${raw}' (expected integer 1..8)`);
      const n = Number(raw);
      if (n < 1 || n > 8) throw new Error(`Invalid --suite-jobs '${raw}' (expected integer 1..8)`);
      opts.suiteJobs = n;
      continue;
    }
    if (arg === "--format-jobs") {
      const raw = nextValue("--format-jobs");
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      const n = Number(raw);
      if (n < 1 || n > 16) throw new Error(`Invalid --format-jobs '${raw}' (expected integer 1..16)`);
      opts.formatJobs = n;
      continue;
    }
    throw new Error(`Unknown option '${arg}'`);
  }
  return opts;
}

/** Known slowest non-kernel test files (ordering hint only — never filters or requires presence). */
const SLOW_SUITE_HINTS: readonly string[] = [
  "src/server/flows-run.test.ts",
  "src/kernel/store.test.ts",
  "src/server/vault.test.ts",
  "src/server/agents.test.ts",
  "src/server/triggers.test.ts",
  "src/server/shell-live.test.ts",
  "src/server/shell-reading.test.ts",
  "src/server/shell-people.test.ts",
  "src/server/shell-parts-page.test.ts",
  "src/server/runs.test.ts",
  "src/server/activity.test.ts",
];

/**
 * Distributes `files` into at most `shardCount` non-empty buckets using snake-order assignment,
 * placing known heaviest files first so parallel `bun test` shards finish at similar wall times.
 */
export function shardTestFiles(files: readonly string[], shardCount: number): string[][] {
  const count = Math.max(1, Math.min(Math.floor(shardCount) || 1, files.length));
  if (files.length === 0) return [];
  if (count === 1) return [[...files]];

  const rank = new Map<string, number>();
  SLOW_SUITE_HINTS.forEach((f, idx) => rank.set(f, idx));
  const ordered = [...files].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const shards: string[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < ordered.length; i++) {
    const round = Math.floor(i / count);
    const pos = i % count;
    const bucket = round % 2 === 0 ? pos : count - 1 - pos;
    shards[bucket]!.push(ordered[i]!);
  }
  return shards.filter(s => s.length > 0);
}

/** Encodes a PowerShell script as UTF-16LE base64 for `powershell.exe -EncodedCommand`. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Matches transient Parallels `prlctl exec` SYSTEM session errors safe to retry. */
export function isTransientPrlctlError(text: string): boolean {
  return /Unable to open new session|PrlJob_GetResult|GetRetCode:\s*Invalid argument/i.test(text);
}

/** Formats milliseconds into compact human-readable durations (`420ms`, `12.4s`, `6m05s`). */
export function formatDuration(ms: number): string {
  const n = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  const totalSec = n / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (secs === 60) return `${mins + 1}m00s`;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

/** Parses `bun test` output for pass/fail/skip totals and per-file summed test times. */
export function parseBunTestOutput(output: string): {
  pass: number;
  fail: number;
  skip: number;
  files: FileTiming[];
} {
  const clean = Bun.stripANSI(output);
  let pass = 0;
  let fail = 0;
  let skip = 0;
  const passMatches = [...clean.matchAll(/^\s*(\d+)\s+pass\s*$/gm)];
  const failMatches = [...clean.matchAll(/^\s*(\d+)\s+fail\s*$/gm)];
  const skipMatches = [...clean.matchAll(/^\s*(\d+)\s+skip\s*$/gm)];
  if (passMatches.length > 0) pass = Number(passMatches[passMatches.length - 1]![1]);
  if (failMatches.length > 0) fail = Number(failMatches[failMatches.length - 1]![1]);
  if (skipMatches.length > 0) skip = Number(skipMatches[skipMatches.length - 1]![1]);

  const byFile = new Map<string, { ms: number; tests: number }>();
  let currentFile: string | null = null;
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    const header = /^([^\s:]+(?:\.(?:test|spec)|_test)\.[jt]sx?):$/.exec(line);
    if (header) {
      currentFile = header[1]!;
      if (!byFile.has(currentFile)) byFile.set(currentFile, { ms: 0, tests: 0 });
      continue;
    }
    if (currentFile === null) continue;
    const resultLine = /^(?:\((?:pass|fail)\)|[✓✗])\s+.*\[(\d+(?:\.\d+)?)ms\]$/.exec(line);
    if (resultLine) {
      const entry = byFile.get(currentFile)!;
      entry.ms += Number(resultLine[1]);
      entry.tests += 1;
    }
  }

  const files: FileTiming[] = [...byFile.entries()].map(([file, stat]) => ({
    file,
    ms: Math.round(stat.ms * 100) / 100,
    tests: stat.tests,
  }));
  return { pass, fail, skip, files };
}

/** The totals of an output that holds several runs of `bun test`, each with a summary of its own. */
export function sumBunTestRuns(output: string): { pass: number; fail: number; skip: number } {
  const all = { pass: 0, fail: 0, skip: 0 };
  for (const run of Bun.stripANSI(output).split(/^bun test v/m)) {
    const one = parseBunTestOutput(run);
    all.pass += one.pass;
    all.fail += one.fail;
    all.skip += one.skip;
  }
  return all;
}

/** Extracts each failed test's file, full title, and first error line from `bun test` output. */
export function parseFailedTests(output: string): FailedTestEntry[] {
  const clean = Bun.stripANSI(output);
  const failed: FailedTestEntry[] = [];
  let currentFile = "(unknown)";
  let pendingError: string | null = null;
  let fallbackLine: string | null = null;
  let lastFailed: FailedTestEntry | null = null;
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // Bun repeats failing tests at the end under `N tests failed:`; stop before that summary section.
    if (/^\d+\s+tests?\s+failed:$/.test(line)) break;
    const header = /^([^\s:]+(?:\.(?:test|spec)|_test)\.[jt]sx?):$/.exec(line);
    if (header) {
      currentFile = header[1]!;
      pendingError = null;
      fallbackLine = null;
      lastFailed = null;
      continue;
    }
    const passLine = /^(?:\(pass\)|✓)\s+.*\[(\d+(?:\.\d+)?)ms\]$/.exec(line);
    if (passLine || /^\(skip\)\s+/.test(line)) {
      pendingError = null;
      fallbackLine = null;
      lastFailed = null;
      continue;
    }
    // Bun prints `^ this test timed out after ...` right after the `(fail)` line: attach it there.
    if (lastFailed !== null && /^\^\s+.*timed out/i.test(line)) {
      lastFailed.error = lastFailed.error === "(no error line captured)" ? line : `${lastFailed.error} (${line})`;
      lastFailed = null;
      continue;
    }
    const failLine = /^(?:\(fail\)|✗)\s+(.+?)(?:\s+\[\d+(?:\.\d+)?ms\])?$/.exec(line);
    if (failLine) {
      lastFailed = {
        file: currentFile,
        title: failLine[1]!.trim(),
        error: pendingError ?? fallbackLine ?? "(no error line captured)",
      };
      failed.push(lastFailed);
      pendingError = null;
      fallbackLine = null;
      continue;
    }
    if (/^\d+\s+pass$|\d+\s+fail$|\d+\s+skip$|^Ran\s+\d+\s+test|^bun test\s+v/.test(line)) {
      pendingError = null;
      fallbackLine = null;
      lastFailed = null;
      continue;
    }
    lastFailed = null;
    if (pendingError === null && /^(?:error:|(?:[A-Za-z]*Error):|Timed out|Killed)/i.test(line)) {
      pendingError = line;
    } else if (fallbackLine === null && !/^\^+$|^at\s+/.test(line)) {
      fallbackLine = line;
    }
  }
  return failed;
}

/** Writes a failed shard's full output to a temp file outside the repository. */
export function saveFailedShardLog(tmpBase: string, os: PreflightOs, label: string, content: string): string {
  const safeLabel = label.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "shard";
  const dir = mkdtempSync(join(tmpBase, "atom-preflight-fail-"));
  const logPath = join(dir, `${os}-${safeLabel}.log`);
  writeFileSync(logPath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
  return logPath;
}

/** Best-effort wrapper around `saveFailedShardLog`: reports write failures in one line instead of throwing. */
export function trySaveFailedShardLog(
  tmpBase: string,
  os: PreflightOs,
  label: string,
  content: string,
  onWarn: (message: string) => void,
): string | null {
  try {
    return saveFailedShardLog(tmpBase, os, label, content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onWarn(`failed to save ${label} log: ${msg}`);
    return null;
  }
}

/** Formats per-OS failed test details and temp log paths to print right above `Preflight FAIL`. */
export function formatFailedSummaryLines(results: readonly OsPreflightResult[]): string[] {
  const lines: string[] = [];
  for (const res of results) {
    const tests = res.failedTests ?? [];
    const logs = res.failedLogs ?? [];
    if (tests.length === 0 && logs.length === 0) continue;
    lines.push(`\nFailed tests (${res.os}):`);
    for (const t of tests) {
      lines.push(`  - ${t.file}: ${t.title}`);
      lines.push(`    ${t.error}`);
    }
    for (const log of logs) {
      lines.push(`  log (${log.label}): ${log.logPath}`);
    }
  }
  return lines;
}

/** Parses `scripts/check-idle.ts` JSON summary output. */
export function parseIdleOutput(output: string): {
  cpuSeconds: number;
  childrenStart: number;
  childrenEnd: number;
} | null {
  for (const rawLine of output.split("\n").reverse()) {
    const line = rawLine.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof parsed.cpuSeconds === "number" &&
        typeof parsed.childrenStart === "number" &&
        typeof parsed.childrenEnd === "number"
      ) {
        return {
          cpuSeconds: parsed.cpuSeconds,
          childrenStart: parsed.childrenStart,
          childrenEnd: parsed.childrenEnd,
        };
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return null;
}

/** Extracts the JSON report printed by `scripts/preflight/inner.ts`. */
export function extractPreflightJson(stdout: string): OsPreflightResult | null {
  const start = stdout.lastIndexOf(JSON_BEGIN);
  if (start === -1) return null;
  const bodyStart = start + JSON_BEGIN.length;
  const end = stdout.indexOf(JSON_END, bodyStart);
  if (end === -1) return null;
  try {
    return JSON.parse(stdout.slice(bodyStart, end).trim()) as OsPreflightResult;
  } catch {
    return null;
  }
}

/** #221: parses `stale [<bundleId>]: <path>` lines emitted by `scripts/macos/clean-launchservices.ts --check`. */
export function parseLaunchServicesCheckOutput(output: string): string[] {
  const out: string[] = [];
  for (const rawLine of output.split("\n")) {
    const m = /^\s*stale\s+\[([^\]]+)\]:\s*(.+?)\s*$/.exec(rawLine);
    if (m) out.push(`[${m[1]!}] ${m[2]!}`);
  }
  return out;
}

/** Parses `df -Pm /` output and returns available MiB (or null if unparseable). */
export function parseDockerFreeMb(dfOutput: string): number | null {
  const lines = dfOutput
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const cols = lines[lines.length - 1]!.split(/\s+/);
  if (cols.length < 4) return null;
  const avail = Number(cols[3]);
  return Number.isFinite(avail) ? avail : null;
}

export function topSlowestFiles(files: readonly FileTiming[], limit = 10): FileTiming[] {
  return [...files].sort((a, b) => b.ms - a.ms).slice(0, limit);
}

function testTotalsOf(res: OsPreflightResult): { pass: number; fail: number } {
  const pass = (res.suite?.pass ?? 0) + (res.kernelFresh?.pass ?? 0) + (res.formats?.pass ?? 0);
  const fail = (res.suite?.fail ?? 0) + (res.kernelFresh?.fail ?? 0) + (res.formats?.fail ?? 0);
  return { pass, fail };
}

/** One concise per-OS summary line for terminal display. */
export function formatOsSummaryLine(res: OsPreflightResult): string {
  const label = `${res.os}:`.padEnd(9);
  if (res.seamOnly) {
    const status = res.ok ? "SEAM_OK" : "FAIL";
    const note = res.error ?? "Windows 11 chapter pending";
    return `${label}${status}  ${note} (${formatDuration(res.ms)})`;
  }
  const status = res.ok ? "PASS" : "FAIL";
  const { pass, fail } = testTotalsOf(res);
  const parts: string[] = [`tests=${pass}/${pass + fail}`];
  if (res.formats) {
    parts.push(`formats=${res.formats.passed}/${res.formats.total}`);
  }
  if (res.bench) {
    parts.push(`bench=${res.bench.ok ? "ok" : "fail"}`);
  }
  if (res.idle) {
    const cpu = res.idle.cpuSeconds !== undefined ? `${res.idle.cpuSeconds.toFixed(2)}s` : res.idle.ok ? "ok" : "fail";
    parts.push(`idle=${res.idle.ok ? cpu : "fail"}`);
  }
  if (res.notifySmoke) {
    parts.push(`notify=${res.notifySmoke.ok ? "ok" : "fail"}`);
  }
  if (!res.ok && res.error) {
    parts.push(`err=${res.error}`);
  }
  return `${label}${status}  ${parts.join(" | ")} (${formatDuration(res.ms)})`;
}

/** Single pasteable PR-body preflight summary line. */
export function formatPrSummaryLine(report: PreflightReport): string {
  const overall = report.ok ? "PASS" : "FAIL";
  const segments = report.results.map(res => {
    if (res.seamOnly) {
      return `${res.os} ${res.ok ? "SEAM_OK" : "FAIL"} (${formatDuration(res.ms)})`;
    }
    const { pass, fail } = testTotalsOf(res);
    const fmt = res.formats ? `, ${res.formats.passed}/${res.formats.total} formats` : "";
    const idle =
      res.idle?.ok && res.idle.cpuSeconds !== undefined
        ? `, idle ${res.idle.cpuSeconds.toFixed(2)}s`
        : res.idle && !res.idle.ok
          ? ", idle FAIL"
          : "";
    const notify = res.notifySmoke && !res.notifySmoke.ok ? ", notify FAIL" : "";
    return `${res.os} ${res.ok ? "PASS" : "FAIL"} (${pass}/${pass + fail}${fmt}${idle}${notify}, ${formatDuration(res.ms)})`;
  });
  if (report.gated) {
    const g = report.gated;
    segments.push(`${g.name} ${g.ok ? "PASS" : "FAIL"} (${g.pass}/${g.pass + g.fail}, ${formatDuration(g.ms)})`);
  }
  if (!report.dockerHygieneOk) {
    segments.push(`docker-leftovers=${report.dockerLeftovers.length}`);
  }
  if (report.launchServicesHygieneOk === false) {
    segments.push(`stale-ls=${report.launchServicesStale?.length ?? 0}`);
  }
  return `Preflight ${overall} (Bun ${report.bunVersion}, ${formatDuration(report.ms)}): ${segments.join(" | ")}`;
}

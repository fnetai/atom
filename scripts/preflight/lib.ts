// Pure helpers for `bun run preflight`: CLI flag parsing, output parsers, formatting,
// Docker free-space validation, and PowerShell/prlctl seam helpers.

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isTestOnlyPath } from "../ci/tier";

export const ALL_OSES = ["macos", "linux", "windows"] as const;
export type PreflightOs = (typeof ALL_OSES)[number];

/** Default OS legs run by `bun run preflight` (Windows turns on in its own chapter). */
export const DEFAULT_OSES: readonly PreflightOs[] = ["macos", "linux"];

export const DOCKER_TEST_LABEL = "com.avioos.test=1";
export const MIN_DOCKER_FREE_MB = 2048;

export const BUN_DEFAULT_TIMEOUT_MS = 5_000;
// Measured GitHub Ubuntu vs local Linux across 249 tests over 300 ms: median 1.7x slower, p90 2.8x, worst 3.8x.
export const NEAR_LIMIT_RATIO = 0.3;
export const NEAR_LIMIT_ADVICE =
  "GitHub's Linux is slower: usually 1.7 times, for some tests nearly 4 times. Such a test needs a limit of its own or less work. (Bun's reported time includes beforeEach and afterEach hooks; the limit does not.)";

/** Reads the suite default `--timeout=<ms>` from `package.json` `scripts.test`, falling back to Bun's 5 s default. */
export function readSuiteDefaultTimeoutMs(repoRoot: string): number {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return BUN_DEFAULT_TIMEOUT_MS;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { test?: unknown } };
    const testScript = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
    const m = /--timeout(?:=|\s+)(\d+)/.exec(testScript);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    return BUN_DEFAULT_TIMEOUT_MS;
  }
  return BUN_DEFAULT_TIMEOUT_MS;
}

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
  full: boolean;
  noChangelog: boolean;
  json: boolean;
  help: boolean;
}

export const MAX_UNSTEADY_RETRY_FILES = 3;

export interface JunitFailureEntry {
  file: string;
  title: string;
  kind: "failure" | "error";
  unhandled: boolean;
}

export interface UnsteadyTestEntry {
  file: string;
  tests: string[];
  error?: string;
  format?: number;
}

export interface UnsteadyReport {
  os: PreflightOs;
  entries: UnsteadyTestEntry[];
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

export interface PassedTestTiming {
  file: string;
  line: number | null;
  title: string;
  ms: number;
}

export interface NearLimitEntry {
  file: string;
  line: number | null;
  title: string;
  ms: number;
  limitMs: number;
  ratio: number;
}

export interface UnreadableLimitEntry {
  file: string;
  title: string;
  line: number | null;
  reason: string;
}

export type TestLimitResult = { ok: true; limitMs: number } | { ok: false; reason: string };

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
  nearLimitTests?: NearLimitEntry[];
  unreadableLimits?: UnreadableLimitEntry[];
  missingJunitReports?: string[];
  unsteadyTests?: UnsteadyTestEntry[];
  shortFiles?: string[];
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
  shortFiles?: string[];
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
    full: false,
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
    if (arg === "--full") {
      opts.full = true;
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
  retryUnsteady: boolean;
  unsteadyOut?: string;
  onlyFiles?: string[];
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
    retryUnsteady: false,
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
    if (arg === "--retry-unsteady") {
      opts.retryUnsteady = true;
      continue;
    }
    const nextValue = (flag: string): string => {
      const val = argv[++i];
      if (val === undefined || val.startsWith("-")) {
        throw new Error(`Missing value for ${flag}`);
      }
      return val;
    };
    if (arg === "--unsteady-out") {
      const val = nextValue("--unsteady-out").trim();
      if (!val) throw new Error("--unsteady-out cannot be empty");
      opts.unsteadyOut = val;
      continue;
    }
    if (arg === "--only-files") {
      const raw = nextValue("--only-files");
      const files = raw
        .split(",")
        .map(s => s.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
        .filter(Boolean);
      if (files.length === 0) throw new Error("--only-files must name at least one file");
      for (const f of files) {
        if (
          f.startsWith("/") ||
          f.startsWith("-") ||
          /^[A-Za-z]:/.test(f) ||
          f.split("/").includes("..") ||
          /[\r\n\0]/.test(f) ||
          !isTestOnlyPath(f)
        ) {
          throw new Error(`Invalid test file path in --only-files: '${f}'`);
        }
      }
      opts.onlyFiles = [...new Set(files)].sort();
      continue;
    }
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
    const header = /^(?:::group::)?([^\s:]+(?:\.(?:test|spec)|_test)\.[jt]sx?):$/.exec(line);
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
    const header = /^(?:::group::)?([^\s:]+(?:\.(?:test|spec)|_test)\.[jt]sx?):$/.exec(line);
    if (header) {
      currentFile = header[1]!;
      pendingError = null;
      fallbackLine = null;
      lastFailed = null;
      continue;
    }
    if (/^::(?:endgroup::|group::|error(?:\s|::)|warning(?:\s|::)|notice(?:\s|::))/.test(line)) continue;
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

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(Number.parseInt(ent.slice(1), 10));
    return _m;
  });
}

function readXmlAttr(attrs: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? decodeXmlEntities(m[1]!) : null;
}

/**
 * Parses Bun's `--reporter=junit` XML output and returns timings for passed testcases only.
 * Throws on malformed or truncated XML so callers can turn parse errors into non-fatal warnings.
 */
export function parseJunitPassedTests(xml: string): PassedTestTiming[] {
  if (!xml.includes("<testsuite")) {
    throw new Error("malformed JUnit XML report (missing <testsuite>)");
  }
  const passed: PassedTestTiming[] = [];
  const stack: Array<{ name: string; isDescribe: boolean }> = [];
  let sawSuite = false;
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)|<testsuite\b([^>]*?)(\/?)>|<\/testsuite>/g;
  for (const match of xml.matchAll(re)) {
    if (match[0] === "</testsuite>") {
      if (stack.length === 0) {
        throw new Error("malformed JUnit XML report (unexpected </testsuite>)");
      }
      stack.pop();
      continue;
    }
    if (match[3] !== undefined) {
      sawSuite = true;
      const attrs = match[3];
      const selfClosing = match[4] === "/";
      if (!selfClosing) {
        const name = readXmlAttr(attrs, "name") ?? "";
        const file = readXmlAttr(attrs, "file");
        const hasLine = readXmlAttr(attrs, "line") !== null;
        const isDescribe = name !== "" && (hasLine || name !== file);
        stack.push({ name, isDescribe });
      }
      continue;
    }
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/<(?:failure|error|skipped)\b/.test(body)) continue;
    const file = readXmlAttr(attrs, "file");
    const name = readXmlAttr(attrs, "name");
    const rawTime = readXmlAttr(attrs, "time");
    if (!file || name === null || rawTime === null) continue;
    const sec = Number(rawTime);
    if (!Number.isFinite(sec)) continue;
    const classname = readXmlAttr(attrs, "classname");
    const rawLine = readXmlAttr(attrs, "line");
    const line = rawLine !== null && /^\d+$/.test(rawLine) ? Number(rawLine) : null;
    const describes = stack.filter(s => s.isDescribe).map(s => s.name);
    const title =
      describes.length > 0
        ? [...describes, name].join(" > ")
        : classname
          ? [...classname.split(" > ").reverse(), name].join(" > ")
          : name;
    passed.push({
      file,
      line,
      title,
      ms: Math.round(sec * 1000 * 100) / 100,
    });
  }
  if (!sawSuite || stack.length !== 0) {
    throw new Error("malformed JUnit XML report (unclosed <testsuite>)");
  }
  return passed;
}

/**
 * Parses Bun's `--reporter=junit` XML output and aggregates per-file timings for executed
 * (passed or failed, non-skipped) testcases so both macOS and Linux report the same source
 * regardless of Bun's quiet/agent stdout mode (`CLAUDECODE` / `AGENT`).
 * Throws on malformed or truncated XML so callers can turn parse errors into non-fatal warnings.
 */
export function parseJunitFileTimings(xml: string): FileTiming[] {
  if (!xml.includes("<testsuite")) {
    throw new Error("malformed JUnit XML report (missing <testsuite>)");
  }
  const byFile = new Map<string, { ms: number; tests: number }>();
  let sawSuite = false;
  let depth = 0;
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)|<testsuite\b([^>]*?)(\/?)>|<\/testsuite>/g;
  for (const match of xml.matchAll(re)) {
    if (match[0] === "</testsuite>") {
      if (depth === 0) {
        throw new Error("malformed JUnit XML report (unexpected </testsuite>)");
      }
      depth -= 1;
      continue;
    }
    if (match[3] !== undefined) {
      sawSuite = true;
      if (match[4] !== "/") depth += 1;
      continue;
    }
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/<skipped\b/.test(body)) continue;
    const file = readXmlAttr(attrs, "file");
    const rawTime = readXmlAttr(attrs, "time");
    if (!file || rawTime === null) continue;
    const sec = Number(rawTime);
    if (!Number.isFinite(sec)) continue;
    const entry = byFile.get(file) ?? { ms: 0, tests: 0 };
    entry.ms += sec * 1000;
    entry.tests += 1;
    byFile.set(file, entry);
  }
  if (!sawSuite || depth !== 0) {
    throw new Error("malformed JUnit XML report (unclosed <testsuite>)");
  }
  return [...byFile.entries()].map(([file, stat]) => ({
    file,
    ms: Math.round(stat.ms * 100) / 100,
    tests: stat.tests,
  }));
}

/** Never-red wrapper for reading passed testcases and per-file timings from a JUnit XML report. */
export function tryReadJunitReport(
  junitPath: string,
): { ok: true; tests: PassedTestTiming[]; files: FileTiming[] } | { ok: false; reason: string } {
  try {
    if (!existsSync(junitPath)) return { ok: false, reason: "did not produce junit.xml" };
    const xml = readFileSync(junitPath, "utf8");
    if (xml.trim() === "") return { ok: false, reason: "empty junit.xml report" };
    return {
      ok: true,
      tests: parseJunitPassedTests(xml),
      files: parseJunitFileTimings(xml),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `could not read junit.xml: ${msg}` };
  }
}

/** Never-red wrapper for reading and parsing a JUnit XML report from disk. */
export function tryReadJunitPassedTests(
  junitPath: string,
): { ok: true; tests: PassedTestTiming[] } | { ok: false; reason: string } {
  const report = tryReadJunitReport(junitPath);
  if (!report.ok) return report;
  return { ok: true, tests: report.tests };
}

/** Picks per-file timings from the JUnit report when available, falling back to stdout timings only if unreadable. */
export function shardFileTimings(
  junit: { ok: true; files: FileTiming[] } | { ok: false; reason: string },
  parsedFiles: readonly FileTiming[],
): FileTiming[] {
  return junit.ok ? junit.files : [...parsedFiles];
}

/**
 * Parses Bun's `--reporter=junit` XML output and returns total executed testcases plus every
 * `<failure>` / `<error>` testcase entry. Throws on malformed, empty, or truncated XML.
 */
export function parseJunitFailedTests(xml: string): { total: number; failed: JunitFailureEntry[] } {
  if (!xml.includes("<testsuite")) {
    throw new Error("malformed JUnit XML report (missing <testsuite>)");
  }
  const failed: JunitFailureEntry[] = [];
  const stack: Array<{ name: string; isDescribe: boolean; file: string | null }> = [];
  let sawSuite = false;
  let total = 0;
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)|<testsuite\b([^>]*?)(\/?)>|<\/testsuite>/g;
  for (const match of xml.matchAll(re)) {
    if (match[0] === "</testsuite>") {
      if (stack.length === 0) {
        throw new Error("malformed JUnit XML report (unexpected </testsuite>)");
      }
      stack.pop();
      continue;
    }
    if (match[3] !== undefined) {
      sawSuite = true;
      const attrs = match[3];
      const selfClosing = match[4] === "/";
      if (!selfClosing) {
        const name = readXmlAttr(attrs, "name") ?? "";
        const file = readXmlAttr(attrs, "file");
        const hasLine = readXmlAttr(attrs, "line") !== null;
        const isDescribe = name !== "" && (hasLine || name !== file);
        stack.push({ name, isDescribe, file });
      }
      continue;
    }
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/<skipped\b/.test(body)) continue;
    total += 1;
    const hasFailure = /<failure\b/.test(body);
    const hasError = /<error\b/.test(body);
    if (!hasFailure && !hasError) continue;
    const suiteFile = [...stack].reverse().find(s => s.file)?.file ?? "";
    const file = (readXmlAttr(attrs, "file") ?? suiteFile).trim();
    const name = readXmlAttr(attrs, "name") ?? "";
    const classname = readXmlAttr(attrs, "classname");
    const describes = stack.filter(s => s.isDescribe).map(s => s.name);
    const title =
      describes.length > 0
        ? [...describes, name].join(" > ")
        : classname
          ? [...classname.split(" > ").reverse(), name].join(" > ")
          : name;
    failed.push({
      file,
      title,
      kind: hasError && !hasFailure ? "error" : "failure",
      unhandled: /^\(unhandled\b/i.test(name),
    });
  }
  if (!sawSuite || stack.length !== 0) {
    throw new Error("malformed JUnit XML report (unclosed <testsuite>)");
  }
  return { total, failed };
}

/** Never-red wrapper for reading failed testcases and totals from a JUnit XML report on disk. */
export function tryReadJunitFailedTests(
  junitPath: string,
): { ok: true; total: number; failed: JunitFailureEntry[] } | { ok: false; reason: string } {
  try {
    if (!existsSync(junitPath)) return { ok: false, reason: "did not produce junit.xml" };
    const xml = readFileSync(junitPath, "utf8");
    if (xml.trim() === "") return { ok: false, reason: "empty junit.xml report" };
    return { ok: true, ...parseJunitFailedTests(xml) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `could not read junit.xml: ${msg}` };
  }
}

/** Detects Bun's top-level/unhandled error summary line (e.g. `1 error`, `2 errors`), which is not a normal failed test. */
export function hasUnhandledErrorSummary(combinedOutput: string): boolean {
  return /^\s*[1-9]\d*\s+errors?\s*$/m.test(Bun.stripANSI(combinedOutput));
}

/**
 * Normalizes a JUnit `file` attribute into a repo-relative POSIX path, or `null` when it lies
 * outside `repoRoot`, is flag-like, or escapes via symlink.
 */
export function normalizeRepoRelPath(filePath: string, repoRoot: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith("-") || /^[A-Za-z]:/.test(trimmed) || /[\r\n\0]/.test(trimmed)) return null;
  const resolvedRoot = resolve(repoRoot);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(resolvedRoot, trimmed);
  const rel = relative(resolvedRoot, abs).replaceAll("\\", "/");
  if (!rel || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return null;
  if (existsSync(abs) && existsSync(resolvedRoot)) {
    try {
      const realRoot = realpathSync(resolvedRoot);
      const realAbs = realpathSync(abs);
      const realRel = relative(realRoot, realAbs).replaceAll("\\", "/");
      if (!realRel || realRel.startsWith("../") || realRel === ".." || isAbsolute(realRel)) return null;
    } catch {
      return null;
    }
  }
  return rel;
}

/**
 * RT3: decides whether a single failed test shard/leg is eligible for one isolated retry.
 * Refuses crashes, signals/OOM (`exitCode !== 1`), missing/malformed/empty JUnit reports,
 * top-level/unhandled errors, stdout/JUnit count mismatches, and files outside `allowedFiles`.
 */
export function canRetryFailedUnit(
  exitCode: number,
  junit: { ok: true; total: number; failed: JunitFailureEntry[] } | { ok: false; reason: string },
  combinedOutput: string,
  parsedFailCount: number,
  repoRoot: string,
  allowedFiles?: ReadonlySet<string>,
): { ok: true; failed: JunitFailureEntry[] } | { ok: false; reason: string } {
  if (exitCode !== 1) {
    return { ok: false, reason: `exit code ${exitCode} (crash, signal, or OOM)` };
  }
  if (!junit.ok) {
    return { ok: false, reason: junit.reason };
  }
  if (junit.total === 0) {
    return { ok: false, reason: "no test results recorded" };
  }
  if (junit.failed.length === 0) {
    return { ok: false, reason: "no failed testcase recorded in junit.xml" };
  }
  if (hasUnhandledErrorSummary(combinedOutput)) {
    return { ok: false, reason: "unhandled error outside test assertions" };
  }
  const normalized: JunitFailureEntry[] = [];
  for (const f of junit.failed) {
    if (f.unhandled || f.kind === "error") {
      return { ok: false, reason: `unhandled/error testcase (${f.title})` };
    }
    const rel = normalizeRepoRelPath(f.file, repoRoot);
    if (rel === null) {
      return { ok: false, reason: `unresolvable test file '${f.file}'` };
    }
    if (allowedFiles !== undefined && !allowedFiles.has(rel)) {
      return { ok: false, reason: `failed test file '${rel}' was not part of this shard` };
    }
    normalized.push({ ...f, file: rel });
  }
  if (parsedFailCount !== normalized.length) {
    return { ok: false, reason: `stdout fail count (${parsedFailCount}) != junit fail count (${normalized.length})` };
  }
  return { ok: true, failed: normalized };
}

function sanitizeLabel(text: string, maxLen: number): string {
  const cleaned = text
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff`@<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  return chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join("")}…` : cleaned;
}

/**
 * Picks the first real error line for a failing file from `parseFailedTests` output (skipping empty
 * entries and `"(no error line captured)"`). Note that `parseFailedTests` may fall back to a plain
 * output line before `(fail)` when no explicit error line matched.
 */
export function firstErrorOf(failedTests: readonly FailedTestEntry[], relFile?: string): string | undefined {
  const hit = failedTests.find(t => {
    if (!t.error || t.error === "(no error line captured)") return false;
    if (relFile === undefined) return true;
    return t.file.replaceAll("\\", "/") === relFile;
  });
  return hit?.error;
}

/** Keeps an unsteady-test report bounded and free of control characters before writing to JSON/issues. */
export function sanitizeUnsteadyReport(report: UnsteadyReport): UnsteadyReport {
  return {
    os: report.os,
    entries: report.entries.slice(0, MAX_UNSTEADY_RETRY_FILES).map(entry => {
      const error = typeof entry.error === "string" ? sanitizeLabel(entry.error, 200) : "";
      return {
        file: sanitizeLabel(entry.file, 200),
        tests: [...new Set(entry.tests.map(t => sanitizeLabel(t, 200)).filter(Boolean))].slice(0, 20),
        ...(error ? { error } : {}),
        ...(entry.format !== undefined ? { format: entry.format } : {}),
      };
    }),
  };
}

function parseTimeoutArg(raw: string | null, defaultLimitMs: number): TestLimitResult {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return { ok: true, limitMs: defaultLimitMs };
  if (/^[\d_]+$/.test(trimmed)) {
    const n = Number(trimmed.replaceAll("_", ""));
    if (Number.isFinite(n) && n > 0) return { ok: true, limitMs: n };
    return { ok: false, reason: `unreadable timeout argument: ${trimmed}` };
  }
  const obj = /^\{\s*timeout\s*:\s*([\d_]+)\s*,?\s*\}$/.exec(trimmed);
  if (obj) {
    const n = Number(obj[1]!.replaceAll("_", ""));
    if (Number.isFinite(n) && n > 0) return { ok: true, limitMs: n };
    return { ok: false, reason: `unreadable timeout argument: ${trimmed}` };
  }
  return { ok: false, reason: `unreadable timeout argument: ${trimmed}` };
}

function readSingleLineTimeoutArg(line: string): { found: true; raw: string | null } | { found: false } {
  const stripped = line.replace(/\s*\/\/.*$/, "").trimEnd();
  if (!/\);?$/.test(stripped)) return { found: false };
  const openIdx = stripped.indexOf("(");
  const closeIdx = stripped.lastIndexOf(")");
  if (openIdx === -1 || closeIdx <= openIdx) return { found: false };
  const argsText = stripped.slice(openIdx + 1, closeIdx);
  // Split top-level comma-separated arguments (respecting quotes and nested brackets).
  const args: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push(argsText.slice(start, i));
      start = i + 1;
    }
  }
  args.push(argsText.slice(start));
  if (args.length < 2) return { found: false };
  return { found: true, raw: args.length >= 3 ? args[2]!.trim() : null };
}

function tryReadLimitAtLine(
  absPath: string,
  lineNum: number,
  cache: Map<string, string[]>,
  defaultLimitMs: number,
): { found: false } | { found: true; result: TestLimitResult } {
  let lines = cache.get(absPath);
  if (lines === undefined) {
    if (!existsSync(absPath)) return { found: false };
    try {
      if (!statSync(absPath).isFile()) return { found: false };
    } catch {
      return { found: false };
    }
    lines = readFileSync(absPath, "utf8").split("\n");
    cache.set(absPath, lines);
  }
  if (lineNum < 1 || lineNum > lines.length) return { found: false };
  const startLine = lines[lineNum - 1]!;
  let effectiveLine = lineNum;
  let m = /^(\s*)(?:test|it|testFn|pgTest)(?:\.(?:skipIf|if|skip|only)\s*\([^)]*\))?\s*\(/.exec(startLine);
  // Bun's JUnit reporter points `line` at the title string when `test(\n  "title", ...)` wraps onto two lines.
  if (!m && lineNum >= 2 && /\(\s*$/.test(lines[lineNum - 2]!)) {
    const prev = /^(\s*)(?:test|it|testFn|pgTest)(?:\.(?:skipIf|if|skip|only)\s*\([^)]*\))?\s*\(/.exec(lines[lineNum - 2]!);
    if (prev) {
      effectiveLine = lineNum - 1;
      m = prev;
    }
  }
  if (!m) return { found: false };
  const effectiveStart = lines[effectiveLine - 1]!;
  const indent = m[1]!.length;

  // Form C: single-line test call ending on the same line.
  const single = readSingleLineTimeoutArg(effectiveStart);
  if (single.found) {
    return { found: true, result: parseTimeoutArg(single.raw, defaultLimitMs) };
  }

  // Form B: multi-line opening `test(\n  "...",\n  async () => {\n  },\n  30_000,\n);`
  if (/\(\s*$/.test(effectiveStart)) {
    const closeParen = new RegExp(`^ {${indent}}\\);?\\s*(?://.*)?$`);
    const bodyClose = new RegExp(`^ {${indent + 2}}\\}(?:,\\s*(.*))?$`);
    for (let j = effectiveLine; j < lines.length; j++) {
      if (!closeParen.test(lines[j]!)) continue;
      for (let k = j - 1; k >= effectiveLine; k--) {
        const bm = bodyClose.exec(lines[k]!);
        if (!bm) continue;
        const inlineTail = (bm[1] ?? "").replace(/\/\/.*$/, "").trim();
        const extraLines = lines
          .slice(k + 1, j)
          .map(l => l.replace(/\/\/.*$/, "").trim())
          .filter(Boolean);
        const combined = [inlineTail, ...extraLines].filter(Boolean).join(" ").replace(/,\s*$/, "").trim();
        return { found: true, result: parseTimeoutArg(combined || null, defaultLimitMs) };
      }
      return { found: true, result: { ok: false, reason: `could not find callback end for multi-line test at line ${effectiveLine}` } };
    }
    return { found: true, result: { ok: false, reason: `could not find closing paren for multi-line test at line ${effectiveLine}` } };
  }

  // Form A: standard closing `  });` or `  }, 30_000);` at the test call's indentation.
  const closeA = new RegExp(`^ {${indent}}\\}(?:,\\s*(.+?))?\\s*\\);?\\s*(?://.*)?$`);
  for (let j = effectiveLine - 1; j < lines.length; j++) {
    const cm = closeA.exec(lines[j]!);
    if (cm) {
      return { found: true, result: parseTimeoutArg(cm[1] ?? null, defaultLimitMs) };
    }
  }

  return { found: true, result: { ok: false, reason: `could not find closing line for test at line ${effectiveLine}` } };
}

function tryReadContractRuleLimit(
  repoRoot: string,
  title: string,
  cache: Map<string, string[]>,
  defaultLimitMs: number,
): { found: false } | { found: true; result: TestLimitResult } {
  const leaf = title.includes(" > ") ? title.slice(title.lastIndexOf(" > ") + 3) : title;
  const idMatch = /^([A-Z]+\d+)\s+/.exec(leaf);
  if (!idMatch) return { found: false };
  const ruleId = idMatch[1]!;
  const rulesDir = join(repoRoot, "contract", "rules");
  if (!existsSync(rulesDir)) return { found: false };
  let files: string[];
  try {
    files = readdirSync(rulesDir).filter(f => f.endsWith(".ts")).sort();
  } catch {
    return { found: false };
  }
  const hits: TestLimitResult[] = [];
  for (const name of files) {
    const absPath = join(rulesDir, name);
    let lines = cache.get(absPath);
    if (lines === undefined) {
      lines = readFileSync(absPath, "utf8").split("\n");
      cache.set(absPath, lines);
    }
    const openRe = new RegExp(`^(\\s*)c\\.rule\\(\\s*${JSON.stringify(ruleId)}\\s*,`);
    for (let i = 0; i < lines.length; i++) {
      const m = openRe.exec(lines[i]!);
      if (!m) continue;
      const indent = m[1]!.length;
      const closeRe = new RegExp(`^ {${indent}}\\}(?:,\\s*(.+?))?\\s*\\);?\\s*(?://.*)?$`);
      let foundClose = false;
      for (let j = i; j < lines.length; j++) {
        const cm = closeRe.exec(lines[j]!);
        if (cm) {
          hits.push(parseTimeoutArg(cm[1] ?? null, defaultLimitMs));
          foundClose = true;
          break;
        }
      }
      if (!foundClose) {
        hits.push({ ok: false, reason: `could not find closing line for contract rule ${ruleId} in contract/rules/${name}:${i + 1}` });
      }
    }
  }
  if (hits.length === 1) return { found: true, result: hits[0]! };
  if (hits.length > 1) return { found: true, result: { ok: false, reason: `multiple contract rules matched ${ruleId}` } };
  return { found: false };
}

/** Reads a test's timeout limit from source (falling back to relative imports for shared test helpers and contract rules). */
export function readTestLimitFromSource(
  repoRoot: string,
  file: string,
  line: number | null,
  cache: Map<string, string[]> = new Map(),
  defaultLimitMs: number = readSuiteDefaultTimeoutMs(repoRoot),
  title?: string,
): TestLimitResult {
  if (line === null || line < 1) {
    return { ok: false, reason: "missing line number in JUnit report" };
  }
  const absPath = join(repoRoot, file);
  const direct = tryReadLimitAtLine(absPath, line, cache, defaultLimitMs);
  if (direct.found) return direct.result;

  // Bun reports the importing test file alongside the helper's line number for shared test helpers.
  const lines = cache.get(absPath);
  if (lines !== undefined) {
    const dir = dirname(absPath);
    const hits: TestLimitResult[] = [];
    const seen = new Set<string>();
    for (const ln of lines) {
      const imp = /\bfrom\s+["'](\.[^"']+)["']/.exec(ln);
      if (!imp) continue;
      const base = imp[1]!;
      for (const cand of [join(dir, base), join(dir, `${base}.ts`), join(dir, `${base}.tsx`)]) {
        if (seen.has(cand)) continue;
        seen.add(cand);
        const hit = tryReadLimitAtLine(cand, line, cache, defaultLimitMs);
        if (hit.found) hits.push(hit.result);
      }
    }
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) {
      return { ok: false, reason: `ambiguous helper test call at line ${line} referenced from ${file}` };
    }
    // Contract suites register rules via `c.rule(id, text, kind, body, timeout?)` inside `contract/rules/*.ts`.
    if (title && lines.some(ln => /\bfrom\s+["'](?:\.\.\/)+contract["']/.test(ln))) {
      const ruleHit = tryReadContractRuleLimit(repoRoot, title, cache, defaultLimitMs);
      if (ruleHit.found) return ruleHit.result;
    }
  }

  return { ok: false, reason: `could not locate test call at ${file}:${line}` };
}

/** Compares passed test timings against their source timeout limits (> 30% is flagged). */
export function checkTestsNearLimit(
  tests: readonly PassedTestTiming[],
  repoRoot: string,
  opts: { ratio?: number; defaultLimitMs?: number } = {},
): { nearLimit: NearLimitEntry[]; unreadable: UnreadableLimitEntry[] } {
  const ratioThreshold = opts.ratio ?? NEAR_LIMIT_RATIO;
  const defaultLimitMs = opts.defaultLimitMs ?? readSuiteDefaultTimeoutMs(repoRoot);
  const deduped = new Map<string, PassedTestTiming>();
  for (const t of tests) {
    const key = `${t.file}\0${t.line ?? ""}\0${t.title}`;
    const prev = deduped.get(key);
    if (prev === undefined || t.ms > prev.ms) deduped.set(key, t);
  }
  const cache = new Map<string, string[]>();
  const nearLimit: NearLimitEntry[] = [];
  const unreadable: UnreadableLimitEntry[] = [];
  for (const t of deduped.values()) {
    const limitRes = readTestLimitFromSource(repoRoot, t.file, t.line, cache, defaultLimitMs, t.title);
    if (!limitRes.ok) {
      unreadable.push({ file: t.file, title: t.title, line: t.line, reason: limitRes.reason });
      continue;
    }
    const ratio = t.ms / limitRes.limitMs;
    if (t.ms > limitRes.limitMs * ratioThreshold) {
      nearLimit.push({ file: t.file, line: t.line, title: t.title, ms: t.ms, limitMs: limitRes.limitMs, ratio });
    }
  }
  nearLimit.sort((a, b) => b.ratio - a.ratio || b.ms - a.ms);
  return { nearLimit, unreadable };
}

/** Never-red wrapper around `checkTestsNearLimit`: turns any unexpected error into a warning. */
export function tryCheckTestsNearLimit(
  tests: readonly PassedTestTiming[],
  repoRoot: string,
  opts: { ratio?: number; defaultLimitMs?: number } = {},
  checker: typeof checkTestsNearLimit = checkTestsNearLimit,
): { nearLimit: NearLimitEntry[]; unreadable: UnreadableLimitEntry[] } {
  try {
    return checker(tests, repoRoot, opts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      nearLimit: [],
      unreadable: [{ file: "(near-limit check)", title: "check failed", line: null, reason: msg }],
    };
  }
}

/** Formats per-OS near-limit and unreadable-limit test diagnostics under the summary. */
export function formatNearLimitSummaryLines(results: readonly OsPreflightResult[]): string[] {
  const lines: string[] = [];
  for (const res of results) {
    const near = res.nearLimitTests ?? [];
    const unreadable = res.unreadableLimits ?? [];
    if (near.length > 0) {
      lines.push(`\nNear-limit tests (${res.os}):`);
      for (const t of near) {
        const loc = `${t.file}${t.line !== null ? `:${t.line}` : ""}`;
        lines.push(`  - ${loc}: ${t.title} (${formatDuration(t.ms)} / ${formatDuration(t.limitMs)}, ${Math.round(t.ratio * 100)}%)`);
      }
      lines.push(`  ${NEAR_LIMIT_ADVICE}`);
    }
    if (unreadable.length > 0) {
      lines.push(`\nUnreadable test limits (${res.os}):`);
      for (const u of unreadable) {
        lines.push(`  - ${u.file}${u.line !== null ? `:${u.line}` : ""}: ${u.title} (${u.reason})`);
      }
    }
    const missingJunit = res.missingJunitReports ?? [];
    if (missingJunit.length > 0) {
      lines.push(`\nMissing JUnit reports (${res.os}):`);
      for (const entry of missingJunit) {
        lines.push(entry.includes(":") || entry.includes("(") ? `  - ${entry}` : `  - ${entry} did not produce junit.xml`);
      }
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
  if ((res.nearLimitTests?.length ?? 0) > 0) {
    parts.push(`near-limit=${res.nearLimitTests!.length}`);
  }
  if ((res.unreadableLimits?.length ?? 0) > 0) {
    parts.push(`unreadable-limit=${res.unreadableLimits!.length}`);
  }
  if ((res.missingJunitReports?.length ?? 0) > 0) {
    parts.push(`missing-junit=${res.missingJunitReports!.length}`);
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
    const nearLimit = (res.nearLimitTests?.length ?? 0) > 0 ? `, near-limit=${res.nearLimitTests!.length}` : "";
    const unreadableLimit = (res.unreadableLimits?.length ?? 0) > 0 ? `, unreadable-limit=${res.unreadableLimits!.length}` : "";
    const missingJunit = (res.missingJunitReports?.length ?? 0) > 0 ? `, missing-junit=${res.missingJunitReports!.length}` : "";
    return `${res.os} ${res.ok ? "PASS" : "FAIL"} (${pass}/${pass + fail}${fmt}${idle}${notify}${nearLimit}${unreadableLimit}${missingJunit}, ${formatDuration(res.ms)})`;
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
  const mode =
    report.shortFiles && report.shortFiles.length > 0
      ? `short: test-only [${report.shortFiles.join(", ")}], `
      : "";
  return `Preflight ${overall} (${mode}Bun ${report.bunVersion}, ${formatDuration(report.ms)}): ${segments.join(" | ")}`;
}

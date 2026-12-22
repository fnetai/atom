// PT13: one door for starting a process in Atom, and its static guard.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  bindLinuxPidfd,
  endProcessTree,
  MAX_STRAY_LOGS_PER_TREE,
  safeSignalTarget,
  TREE_END_MS,
  type LinuxPidfd,
  type SignalName,
} from "../process/end";
import { attributeLinuxAdoptedChild, readLinuxAncestors } from "../process/linux-proc";
import {
  bindLinuxLibc,
  MAX_PROCESS_NAME_BYTES,
  MAX_SEEN_ORPHANS,
  openLinuxReaper,
  ORPHAN_LOG_MAX_PER_WINDOW,
  ORPHAN_LOG_WINDOW_MS,
  parseProcStat,
  parseProcStatus,
  sanitizeProcessName,
  type LinuxLibc,
  type LinuxProcFs,
} from "../process/linux-reaper";
import { readMacAncestors } from "../process/macos-proc";
import {
  assertArchiveRelativeFile,
  MAX_ENDED_RECORDS,
  MAX_RECORD_NAMES,
  openProcessLedger,
  sanitizeDescendantNames,
  sanitizeProgramBasename,
} from "../process/records";
import { directChildPids, isDirectChild, isValidPid, MAX_PID, spawn, spawnSync } from "../process/spawn";
import {
  MAX_TREE_EXITED_UNIQUE_IDS,
  MAX_TREE_LIVE_DESCENDANTS,
  openTreeFollower,
  type ProcessSnapshotRow,
  type TreeOsAdapter,
} from "../process/tree";
import { openFlows, RUNS_AT_ONCE } from "./flows/pool";
import type { Unpacked } from "./gateway/unpacked";
import type { Log } from "./serve";

const REPO_ROOT = join(import.meta.dir, "../..");
const SRC_ROOT = join(REPO_ROOT, "src");

/** PT13: files permitted to call every raw spawn/worker API (only the spawn door itself). */
const FULL_ALLOWLIST = new Set<string>(["src/process/spawn.ts"]);

/**
 * PT13: compile-time macros (never executed inside `avioos` at runtime) that may call ONLY
 * `Bun.spawnSync` — still forbidden from async `Bun.spawn`, `Bun.$`, `Worker`, or `child_process`.
 */
const SPAWN_SYNC_ONLY_ALLOWLIST = new Set<string>(["src/server/apps/builtin-macro.ts"]);

const FORBIDDEN_MODULES = new Set([
  "child_process",
  "node:child_process",
  "worker_threads",
  "node:worker_threads",
]);

function loaderFor(file: string): "ts" | "tsx" | "js" | "jsx" {
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".jsx")) return "jsx";
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) return "ts";
  return "js";
}

/**
 * Strips comments and TypeScript types using Bun's real JS/TS parser so regex literals
 * (`/[/*]/`, `/https:\/\//`, `/"/g`) and nested template literals never desynchronize scanning.
 * Macro import attributes are stripped first so `transformSync` parses macro-calling files without
 * executing macros.
 */
function stripCommentsWithParser(relPath: string, source: string): string {
  const withoutMacroAttr = source.replace(/\b(?:with|assert)\s*\{\s*type\s*:\s*["']macro["']\s*\}/g, "");
  const transpiler = new Bun.Transpiler({
    loader: loaderFor(relPath),
    trimUnusedImports: false,
    deadCodeElimination: false,
    minifyWhitespace: false,
  });
  return transpiler.transformSync(withoutMacroAttr);
}

const BUN_FORBIDDEN_EXPORT_RE = /(?:^|[^$\w])(?:spawn|spawnSync|\$)(?![$\w])/;

/** PT13: scans a source string for forbidden raw process-spawn or worker APIs. */
function findForbiddenCalls(relPath: string, source: string, opts?: { allowSpawnSync?: boolean }): string[] {
  const allowSpawnSync = opts?.allowSpawnSync ?? false;
  const hits: string[] = [];
  const transpiler = new Bun.Transpiler({ loader: loaderFor(relPath) });
  let importsBun = false;
  for (const imp of transpiler.scanImports(source)) {
    if (FORBIDDEN_MODULES.has(imp.path)) {
      hits.push(`${relPath}: forbidden import "${imp.path}"`);
    }
    if (imp.path === "bun") {
      if (imp.kind === "require-call" || imp.kind === "dynamic-import") {
        hits.push(`${relPath}: forbidden dynamic/require import of "bun"`);
      } else {
        importsBun = true;
      }
    }
  }

  const code = stripCommentsWithParser(relPath, source);

  if (importsBun) {
    // Reject namespace/default imports from "bun" (`import * as b from "bun"`, `import b from "bun"`),
    // and reject named imports of `spawn`, `spawnSync`, or `$` from "bun".
    if (
      /\bimport\s+\*\s+as\s+[$\w]+\s+from\s+["']bun["']/.test(code) ||
      /\bimport\s+[$\w]+\s*(?:,\s*(?:\{[^}]*\}|\*\s+as\s+[$\w]+)\s*)?from\s+["']bun["']/.test(code) ||
      /\bexport\s+\*\s+(?:as\s+[$\w]+\s+)?from\s+["']bun["']/.test(code)
    ) {
      hits.push(`${relPath}: forbidden namespace/default import or re-export from "bun"`);
    }
    for (const match of code.matchAll(/\b(?:import|export)\s*\{([^}]*)\}\s*from\s+["']bun["']/g)) {
      const specifiers = match[1] ?? "";
      if (BUN_FORBIDDEN_EXPORT_RE.test(specifiers)) {
        hits.push(`${relPath}: forbidden named spawn/$ import or re-export from "bun"`);
      }
    }
  }

  const patterns: Array<[string, RegExp]> = [
    ["Bun.spawn", /\bBun\s*\??\.\s*spawn\b/],
    ...(allowSpawnSync ? [] : ([["Bun.spawnSync", /\bBun\s*\??\.\s*spawnSync\b/]] as Array<[string, RegExp]>)),
    ["Bun.$", /\bBun\s*\??\.\s*\$(?![$\w])/],
    [
      'Bun["spawn"]',
      allowSpawnSync
        ? /\bBun\s*\??\.\s*\[\s*["'`](spawn|\$)["'`]\s*\]|\bBun\s*\[\s*["'`](spawn|\$)["'`]\s*\]/
        : /\bBun\s*\??\.\s*\[\s*["'`](spawn|spawnSync|\$)["'`]\s*\]|\bBun\s*\[\s*["'`](spawn|spawnSync|\$)["'`]\s*\]/,
    ],
    [
      "Bun destructuring",
      allowSpawnSync
        ? /\{[^}]*(?:^|[^$\w])(?:spawn|\$)(?![$\w])[^}]*\}\s*=\s*(?:globalThis\s*\??\.\s*)?Bun\b/
        : /\{[^}]*(?:^|[^$\w])(?:spawn|spawnSync|\$)(?![$\w])[^}]*\}\s*=\s*(?:globalThis\s*\??\.\s*)?Bun\b/,
    ],
    ['globalThis["Bun"]', /\b(?:globalThis|self|window)\s*\[\s*["'`]Bun["'`]\s*\]/],
    ["new Worker", /\bnew\s+(?:(?:globalThis|self|window)\s*\??\.\s*)?Worker\b/],
    ['new globalThis["Worker"]', /\bnew\s+(?:globalThis|self|window)\s*\[\s*["'`]Worker["'`]\s*\]/],
    ["Reflect.construct(Worker)", /\bReflect\s*\.\s*construct\s*\(\s*(?:(?:globalThis|self|window)\s*\??\.\s*)?Worker\b/],
    [
      "child_process/worker_threads require/import",
      /\b(?:require|import)\s*\(\s*["'`](?:node:)?(?:child_process|worker_threads)["'`]\s*\)/,
    ],
    [
      "process.getBuiltinModule",
      /\bprocess\s*\??\.\s*getBuiltinModule\s*\(\s*["'`](?:node:)?(?:child_process|worker_threads|bun)["'`]\s*\)/,
    ],
    ["process.binding", /\bprocess\s*\??\.\s*binding\s*\(/],
    ["createRequire", /\bcreateRequire\b/],
  ];
  for (const [label, re] of patterns) {
    if (re.test(code)) hits.push(`${relPath}: forbidden ${label}`);
  }
  return hits;
}

function walkProductionSrc(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "testing") continue;
      walkProductionSrc(full, out);
      continue;
    }
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)) continue;
    if (/\.d\.(ts|mts|cts)$/.test(entry.name)) continue;
    if (/\.test\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

describe("PT13: one door for starting a process and its static guard", () => {
  test("PT13: production src/ has zero raw spawns or workers outside the allowlist", () => {
    const files = walkProductionSrc(SRC_ROOT);
    expect(files.length).toBeGreaterThan(20);
    const violations: string[] = [];
    for (const full of files) {
      const rel = relative(REPO_ROOT, full).replaceAll("\\", "/");
      if (FULL_ALLOWLIST.has(rel)) continue;
      const source = readFileSync(full, "utf8");
      violations.push(
        ...findForbiddenCalls(rel, source, { allowSpawnSync: SPAWN_SYNC_ONLY_ALLOWLIST.has(rel) }),
      );
    }
    expect(violations).toEqual([]);
  });

  test("PT13: static guard detects every forbidden spawn, bun import, worker, and regex-preceded form while ignoring comments", () => {
    const forbiddenSamples: Array<[string, string]> = [
      ["Bun.spawn", 'const p = Bun.spawn(["true"]);'],
      ["Bun?.spawn", 'const p = Bun?.spawn(["true"]);'],
      ["Bun.spawnSync", 'const p = Bun.spawnSync(["true"]);'],
      ["Bun.$", "await Bun.$`echo hi`;"],
      ['Bun["spawn"]', 'Bun["spawn"](["true"]);'],
      ["Bun destructuring spawn", "const { spawn } = Bun;"],
      ["Bun destructuring $", "const { $ } = Bun;"],
      ["Bun destructuring $ alias", "const { $: sh } = Bun;"],
      ['globalThis["Bun"]', 'globalThis["Bun"].spawn(["true"]);'],
      ['import { spawn } from "bun"', 'import { spawn } from "bun"; spawn(["true"]);'],
      ['import { spawnSync } from "bun"', 'import { spawnSync } from "bun"; spawnSync(["true"]);'],
      ['import { $ } from "bun"', 'import { $ } from "bun"; await $`true`;'],
      ['import * as b from "bun"', 'import * as b from "bun"; b.spawn(["true"]);'],
      ['export { spawn } from "bun"', 'export { spawn } from "bun";'],
      ['export * from "bun"', 'export * from "bun";'],
      ['require("bun")', 'const b = require("bun"); b.spawn(["true"]);'],
      ['await import("bun")', 'const b = await import("bun"); b.spawn(["true"]);'],
      ["child_process import", 'import { spawn } from "child_process";'],
      ["node:child_process import", 'import { execFile } from "node:child_process";'],
      ["dynamic require child_process", 'const cp = require("child_process");'],
      ["process.getBuiltinModule child_process", 'const cp = process.getBuiltinModule("node:child_process");'],
      ["process.getBuiltinModule worker_threads", 'const wt = process.getBuiltinModule("worker_threads");'],
      ["createRequire", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url);'],
      ["new Worker", 'const w = new Worker(new URL("./w.ts", import.meta.url));'],
      ["new self.Worker", 'const w = new self.Worker("./w.ts");'],
      ['new globalThis["Worker"]', 'const w = new globalThis["Worker"]("./w.ts");'],
      ["Reflect.construct(Worker)", 'Reflect.construct(Worker, ["./w.ts"]);'],
      ["worker_threads import", 'import { Worker } from "worker_threads";'],
      ["node:worker_threads import", 'import { Worker } from "node:worker_threads";'],
      ["regex literal /* before Bun.spawn", 'const clean = "a/".replace(/\\/*$/, "");\nBun.spawn(["true"]);'],
      ["regex char-class [/*] before Bun.spawn", 'const re = /[/*]/;\nBun.spawn(["true"]);'],
      ["regex URL // before Bun.spawn", 'const re = /https:\\/\\//; Bun.spawn(["true"]);'],
      ["nested template literal before Bun.spawn", "const s = `${`/*`}`;\nBun.spawn([\"true\"]);"],
    ];
    for (const [label, sample] of forbiddenSamples) {
      expect(findForbiddenCalls("src/example.ts", sample).length, label).toBeGreaterThan(0);
    }

    const benign = [
      "// Bun.spawn and Bun.spawnSync and Bun.$ and new Worker in line comment",
      '/* import { spawn } from "node:child_process"; import { Worker } from "worker_threads"; */',
      'import { SQL, S3Client } from "bun";',
      'import otherDefault, { otherNamed } from "./other";',
      'import { spawn, spawnSync } from "../process/spawn";',
      'export const note = "safe";',
      "export const keep = [SQL, S3Client, otherDefault, otherNamed, spawn, spawnSync];",
    ].join("\n");
    expect(findForbiddenCalls("src/example.ts", benign)).toEqual([]);
  });

  test("PT13: spawn registers child PID synchronously in directPids and removes it on exit", async () => {
    const child = spawn([process.execPath, "-e", "await Bun.sleep(40);"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const pid = child.pid;
    // Synchronous check BEFORE any await: PID must already be protected from PT14's reaper.
    expect(isValidPid(pid)).toBe(true);
    expect(isDirectChild(pid)).toBe(true);
    expect(directChildPids()).toContain(pid);

    const code = await child.exited;
    expect(code).toBe(0);
    await Promise.resolve();
    expect(isDirectChild(pid)).toBe(false);
    expect(directChildPids()).not.toContain(pid);
  });

  test("PT13: .unref() async spawn (detached and non-detached) unregisters on exit and does not keep the event loop alive", async () => {
    // 1. In-process verification: parent stays alive without awaiting `child.exited`; both detached
    //    and non-detached `.unref()`'d children must still unregister from `directPids` once they exit.
    const unrefDetached = spawn([process.execPath, "-e", "await Bun.sleep(30);"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    unrefDetached.unref();
    const unrefAttached = spawn([process.execPath, "-e", "await Bun.sleep(30);"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    unrefAttached.unref();
    expect(isDirectChild(unrefDetached.pid)).toBe(true);
    expect(isDirectChild(unrefAttached.pid)).toBe(true);

    const deadline = performance.now() + 3_000;
    while ((isDirectChild(unrefDetached.pid) || isDirectChild(unrefAttached.pid)) && performance.now() < deadline) {
      await Bun.sleep(15);
    }
    expect(isDirectChild(unrefDetached.pid)).toBe(false);
    expect(isDirectChild(unrefAttached.pid)).toBe(false);

    // 2. Subprocess verification: attaching `.exited.then(cleanup, cleanup)` inside `spawn()` must not
    //    re-ref a `.unref()`'d detached child — the parent process must exit promptly.
    const tmp = mkdtempSync(join(tmpdir(), "pt13-unref-"));
    const pidFile = join(tmp, "sleep.pid");
    let sleepPid = -1;
    const readSleepPid = () => {
      if (isValidPid(sleepPid)) return;
      if (statSync(pidFile, { throwIfNoEntry: false }) !== undefined) {
        const parsed = Number(readFileSync(pidFile, "utf8").trim());
        if (isValidPid(parsed)) sleepPid = parsed;
      }
    };
    try {
      const spawnModule = join(SRC_ROOT, "process/spawn.ts");
      const helper = [
        `import { spawn } from ${JSON.stringify(spawnModule)};`,
        `const c = spawn([process.execPath, "-e", "await Bun.sleep(10000);"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });`,
        `await Bun.write(${JSON.stringify(pidFile)}, String(c.pid));`,
        `c.unref();`,
      ].join("\n");

      const t0 = performance.now();
      const runner = spawn([process.execPath, "-e", helper], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const exitCode = await runner.exited;
      const elapsedMs = performance.now() - t0;

      readSleepPid();
      expect(exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(3_000);
      expect(isValidPid(sleepPid)).toBe(true);
    } finally {
      readSleepPid();
      if (isValidPid(sleepPid)) {
        try {
          process.kill(sleepPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("PT13: spawnSync routes cleanly through the one door", () => {
    const res = spawnSync([process.execPath, "-e", "process.stdout.write('pt13-ok')"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toBe("pt13-ok");
  });

  test("PT13: isValidPid enforces 2..INT32_MAX to block 32-bit pid_t truncation", () => {
    expect(isValidPid(2)).toBe(true);
    expect(isValidPid(process.pid)).toBe(true);
    expect(isValidPid(MAX_PID)).toBe(true);

    for (const bad of [
      -1,
      0,
      1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_PID + 1,
      0xffffffff,
      0x100000000,
      0x100000000 + process.pid,
      "123",
      null,
      undefined,
    ]) {
      expect(isValidPid(bad), String(bad)).toBe(false);
    }
  });
});

function memoryLog(): { log: Log; infos: string[]; errors: string[] } {
  const infos: string[] = [];
  const errors: string[] = [];
  return {
    infos,
    errors,
    log: {
      info(msg) {
        infos.push(msg);
      },
      error(msg) {
        errors.push(msg);
      },
    },
  };
}

function makeFakeStat(pid: number, comm: string, state: string, ppid: number, startTicks = "12345"): string {
  // Fields 3..22 after `(comm)`: state, ppid, pgrp, session, tty, tpgid, flags, minflt, cminflt,
  // majflt, cmajflt, utime, stime, cutime, cstime, priority, nice, num_threads, itrealvalue, starttime
  return `${pid} (${comm}) ${state} ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTicks} 0 0\n`;
}

describe("PT14: Linux subreaper and targeted main-thread zombie reaper (#272)", () => {
  test("PT14: parseProcStat uses lastIndexOf(')') so comm with spaces, parens, or newlines cannot spoof fields", () => {
    const weird = makeFakeStat(4321, "my ) (evil)\nname", "Z", 99, "9876543210");
    const parsed = parseProcStat(weird);
    expect(parsed).toEqual({
      pid: 4321,
      comm: "my ) (evil)\nname",
      state: "Z",
      ppid: 99,
      startTimeTicks: "9876543210",
    });

    // Spoof attempt inside comm trying to forge `Z 1` state/ppid while real process is sleeping under ppid 500:
    const spoofed = makeFakeStat(777, "x) Z 1 0", "S", 500, "42");
    const parsedSpoof = parseProcStat(spoofed);
    expect(parsedSpoof).not.toBeNull();
    expect(parsedSpoof!.state).toBe("S");
    expect(parsedSpoof!.ppid).toBe(500);
    expect(parsedSpoof!.startTimeTicks).toBe("42");

    expect(parseProcStat("not valid")).toBeNull();
    expect(parseProcStatus("Name:\tsleep\nState:\tZ (zombie)\nPPid:\t1\n")).toEqual({
      name: "sleep",
      state: "Z",
      ppid: 1,
    });
  });

  test("PT14: sanitizeProcessName strips C0/C1/CSI/BiDi/line-separator chars and caps at 64 UTF-8 bytes", () => {
    expect(sanitizeProcessName("bad\n2026 INFO forged\r\t\u001b[31m\u009b31m\u2028\u2029\u202eevil")).toBe(
      "bad2026 INFO forged[31m31mevil",
    );
    expect(sanitizeProcessName("\n\r\u0000\u009b\u2028\u202e")).toBe("unknown");
    const longMultiByte = "ğ".repeat(40); // 80 UTF-8 bytes (2 bytes per char)
    const sanitized = sanitizeProcessName(longMultiByte);
    expect(Buffer.byteLength(sanitized, "utf8")).toBeLessThanOrEqual(MAX_PROCESS_NAME_BYTES);
    expect(sanitized).toBe("ğ".repeat(32));
  });

  test("PT14: waitpid FFI binding failure degrades cleanly even when process.pid === 1", () => {
    const ml = memoryLog();
    const reaper = openLinuxReaper({
      platform: "linux",
      selfPid: 1,
      libc: null,
      log: ml.log,
      listenSigchld: false,
    });
    expect(reaper.active).toBe(false);
    expect(reaper.mode).toBe("linux.pid_starttime");
    expect(reaper.degraded).toBe(true);
    expect(reaper.detail).toBe("waitpid_unavailable");
    expect(ml.errors.length).toBe(1);
    expect(reaper.hasOrphanTimer()).toBe(false);
    reaper.stop();
  });

  test("PT14: prctl(PR_SET_CHILD_SUBREAPER) failure degrades cleanly when non-PID-1", () => {
    const ml = memoryLog();
    const fakeLibc: LinuxLibc = {
      waitpidNoHang: () => 0,
      setChildSubreaper: () => -1,
      getChildSubreaper: () => 0,
    };
    const reaper = openLinuxReaper({
      platform: "linux",
      selfPid: 42,
      libc: fakeLibc,
      log: ml.log,
      listenSigchld: false,
    });
    expect(reaper.active).toBe(false);
    expect(reaper.mode).toBe("linux.pid_starttime");
    expect(reaper.degraded).toBe(true);
    expect(reaper.detail).toBe("subreaper_unavailable");
    expect(ml.errors.length).toBe(1);
    reaper.stop();
  });

  test("PT14: targeted reaper never calls waitpid(-1) or reaps directPids, falls back when CONFIG_PROC_CHILDREN is absent, logs live orphans once, and clears its 10 s timer on empty (DI14)", () => {
    const ml = memoryLog();
    let clockMs = 1_000;
    const waitpidCalls: number[] = [];
    const directSet = new Set<number>([100]);
    const trackedSet = new Set<number>([150]);
    let statusFallbackUsed = false;

    const procState = new Map<number, { comm: string; state: string; ppid: number; ticks: string }>([
      [100, { comm: "direct-bun-child", state: "Z", ppid: 1, ticks: "10" }],
      [150, { comm: "tracked-flow-desc", state: "S", ppid: 1, ticks: "15" }],
      [200, { comm: "orphan-zombie", state: "Z", ppid: 1, ticks: "20" }],
      [201, { comm: "live\nhelper\u202e", state: "S", ppid: 1, ticks: "21" }],
      [202, { comm: "other-parent-zombie", state: "Z", ppid: 999, ticks: "22" }],
    ]);

    const fakeLibc: LinuxLibc = {
      waitpidNoHang(pid) {
        waitpidCalls.push(pid);
        if (procState.get(pid)?.state === "Z") {
          procState.delete(pid);
          return pid;
        }
        return 0;
      },
      setChildSubreaper: () => 0,
      getChildSubreaper: () => 1,
    };

    const fakeProcFs: LinuxProcFs = {
      listDirectChildren: () => null, // Simulate kernel without CONFIG_PROC_CHILDREN
      scanChildrenByStatus(selfPid) {
        statusFallbackUsed = true;
        return [...procState.entries()].filter(([, v]) => v.ppid === selfPid).map(([k]) => k);
      },
      readStat(pid) {
        const s = procState.get(pid);
        return s ? { pid, comm: s.comm, state: s.state, ppid: s.ppid, startTimeTicks: s.ticks } : null;
      },
      readStatus(pid) {
        const s = procState.get(pid);
        return s ? { name: s.comm, state: s.state, ppid: s.ppid } : null;
      },
    };

    const reaper = openLinuxReaper({
      platform: "linux",
      selfPid: 1,
      libc: fakeLibc,
      procFs: fakeProcFs,
      log: ml.log,
      now: () => clockMs,
      throttleMs: 100,
      fallbackThrottleMs: 100,
      orphanSweepMs: 10_000,
      isDirect: pid => directSet.has(pid),
      isTrackedDescendant: pid => trackedSet.has(pid),
      listenSigchld: false,
    });

    try {
      expect(reaper.active).toBe(true);
      expect(reaper.mode).toBe("linux.pid1");
      expect(reaper.degraded).toBe(false);
      // Zero timers before any live orphan is observed (DI14).
      expect(reaper.hasOrphanTimer()).toBe(false);

      // First sweep: reaps 200 (orphan zombie), skips 100 (directPid), skips 202 (other parent),
      // ignores 150 (tracked tree descendant), logs 201 (live unattributed orphan) once, arms 10 s timer.
      const first = reaper.sweep();
      expect(statusFallbackUsed).toBe(true);
      expect(first).toEqual({ reaped: 1, liveOrphans: 1, throttled: false });
      expect(waitpidCalls).toEqual([200]);
      expect(waitpidCalls).not.toContain(-1);
      expect(waitpidCalls).not.toContain(100);
      expect(ml.infos).toEqual(["adopted orphan process observed: livehelper"]);
      expect(reaper.hasOrphanTimer()).toBe(true);

      // Inside 100 ms throttle window: sweep() is throttled; trigger() arms trailing timer.
      clockMs += 50;
      expect(reaper.sweep().throttled).toBe(true);
      reaper.trigger();
      expect(reaper.hasThrottleTimer()).toBe(true);

      // After throttle window: 201 still alive -> not re-logged, timer stays armed.
      clockMs += 60;
      const second = reaper.sweep();
      expect(second).toEqual({ reaped: 0, liveOrphans: 1, throttled: false });
      expect(ml.infos.length).toBe(1);
      expect(reaper.hasOrphanTimer()).toBe(true);

      // Live orphan 201 exits into Z -> reaped, and 10 s timer clears immediately (DI14: 0 timers at idle).
      procState.get(201)!.state = "Z";
      clockMs += 150;
      const third = reaper.sweep();
      expect(third).toEqual({ reaped: 1, liveOrphans: 0, throttled: false });
      expect(waitpidCalls).toEqual([200, 201]);
      expect(reaper.hasOrphanTimer()).toBe(false);
    } finally {
      reaper.stop();
      expect(reaper.hasOrphanTimer()).toBe(false);
      expect(reaper.hasThrottleTimer()).toBe(false);
    }
  });

  test("PT14: live orphan logging enforces 256-entry FIFO seen-set, rate-limits to POOL_LOG_MAX_PER_WINDOW, caps per-pass candidates, and survives backward wall-clock jumps", () => {
    const ml = memoryLog();
    let clockMs = 1_000_000;
    const procs = new Map<number, { comm: string; state: string; ppid: number; ticks: string }>();
    for (let i = 0; i < MAX_SEEN_ORPHANS + 20; i++) {
      procs.set(500 + i, { comm: `orph-${i}`, state: "S", ppid: 1, ticks: String(i) });
    }
    const reapedPids: number[] = [];
    const reaper = openLinuxReaper({
      platform: "linux",
      selfPid: 1,
      libc: {
        waitpidNoHang: pid => {
          if (procs.get(pid)?.state === "Z") {
            procs.delete(pid);
            reapedPids.push(pid);
            return pid;
          }
          return 0;
        },
        setChildSubreaper: () => 0,
        getChildSubreaper: () => 1,
      },
      procFs: {
        listDirectChildren: () => [...procs.keys()],
        scanChildrenByStatus: () => [],
        readStat: pid => {
          const s = procs.get(pid);
          return s ? { pid, comm: s.comm, state: s.state, ppid: s.ppid, startTimeTicks: s.ticks } : null;
        },
        readStatus: () => null,
      },
      log: ml.log,
      now: () => clockMs,
      throttleMs: 100,
      maxCandidatesPerSweep: MAX_SEEN_ORPHANS + 10,
      listenSigchld: false,
    });
    try {
      // First verify 256-entry FIFO eviction cleanly (single untruncated pass over 261 orphans):
      const fifoProcs = new Map<number, { comm: string; state: string; ppid: number; ticks: string }>();
      for (let i = 0; i < MAX_SEEN_ORPHANS + 5; i++) {
        fifoProcs.set(500 + i, { comm: `orph-${i}`, state: "S", ppid: 1, ticks: String(i) });
      }
      const fifoLog = memoryLog();
      const fifoReaper = openLinuxReaper({
        platform: "linux",
        selfPid: 1,
        libc: { waitpidNoHang: () => 0, setChildSubreaper: () => 0, getChildSubreaper: () => 1 },
        procFs: {
          listDirectChildren: () => [...fifoProcs.keys()],
          scanChildrenByStatus: () => [],
          readStat: pid => {
            const s = fifoProcs.get(pid);
            return s ? { pid, comm: s.comm, state: s.state, ppid: s.ppid, startTimeTicks: s.ticks } : null;
          },
          readStatus: () => null,
        },
        log: fifoLog.log,
        now: () => clockMs,
        listenSigchld: false,
      });
      try {
        fifoReaper.sweep({ force: true });
        expect(fifoLog.infos.length).toBe(ORPHAN_LOG_MAX_PER_WINDOW);
        clockMs += ORPHAN_LOG_WINDOW_MS + 1;
        const retained = fifoProcs.get(525)!;
        const evicted = fifoProcs.get(500)!;
        fifoProcs.clear();
        fifoProcs.set(525, retained);
        fifoProcs.set(500, evicted);
        fifoReaper.sweep({ force: true });
        expect(fifoLog.infos.slice(ORPHAN_LOG_MAX_PER_WINDOW)).toEqual(["adopted orphan process observed: orph-0"]);
      } finally {
        fifoReaper.stop();
      }

      // Now verify rotating `scanCursor` + no 10 Hz spin on > maxCandidatesPerSweep live orphans:
      // Append 2 zombies past index `maxCandidatesPerSweep` (266) behind 276 live sleeping orphans.
      procs.set(9001, { comm: "late-zombie-1", state: "Z", ppid: 1, ticks: "9001" });
      procs.set(9002, { comm: "late-zombie-2", state: "Z", ppid: 1, ticks: "9002" });

      // Pass 1 sees 266 live sleeping orphans (`reaped === 0`): must NOT spin the 100 ms throttle timer,
      // falls back to the 10 s `orphanTimer`, and rate-limits logs to 30.
      const pass1 = reaper.sweep({ force: true });
      expect(pass1.reaped).toBe(0);
      expect(ml.infos.length).toBe(ORPHAN_LOG_MAX_PER_WINDOW);
      expect(reaper.hasThrottleTimer()).toBe(false);
      expect(reaper.hasOrphanTimer()).toBe(true);

      // Pass 2 rotates `scanCursor` past index 266, reaches and reaps both late zombies, and arms the
      // fast trailing timer because `truncated && reaped > 0`.
      const pass2 = reaper.sweep({ force: true });
      expect(pass2.reaped).toBe(2);
      expect(reapedPids).toEqual([9001, 9002]);
      expect(reaper.hasThrottleTimer()).toBe(true);

      // Backward NTP wall-clock jump (60 s backward): trigger() and sweep() must NOT stall!
      clockMs -= 60_000;
      const afterJump = reaper.sweep();
      expect(afterJump.throttled).toBe(false);
      clockMs -= 10_000;
      reaper.trigger();
      expect(reaper.hasThrottleTimer()).toBe(false);
    } finally {
      reaper.stop();
    }
  });

  test("PT14: stop() restores PR_SET_CHILD_SUBREAPER before final sweep with refcounting when prior was 0 and preserves 1 or null", () => {
    let flag: number | null = 0;
    const setCalls: Array<0 | 1> = [];
    const events: string[] = [];
    const sharedLibc: LinuxLibc = {
      waitpidNoHang: () => 0,
      setChildSubreaper(enable) {
        setCalls.push(enable);
        flag = enable;
        events.push(`set:${enable}`);
        return 0;
      },
      getChildSubreaper: () => flag,
    };
    const emptyProcFs: LinuxProcFs = {
      listDirectChildren() {
        events.push(`sweep:flag=${flag}`);
        return [];
      },
      scanChildrenByStatus: () => [],
      readStat: () => null,
      readStatus: () => null,
    };

    const a = openLinuxReaper({
      platform: "linux",
      selfPid: 42,
      libc: sharedLibc,
      procFs: emptyProcFs,
      listenSigchld: false,
    });
    const b = openLinuxReaper({
      platform: "linux",
      selfPid: 42,
      libc: sharedLibc,
      procFs: emptyProcFs,
      listenSigchld: false,
    });
    expect(flag).toBe(1);

    // Stopping `a` while `b` is still active must keep subreaper enabled.
    a.stop();
    expect(flag).toBe(1);
    // Idempotent second stop on `a` must not double-decrement the refcount.
    a.stop();
    expect(flag).toBe(1);

    // Stopping `b` drops the refcount to 0 -> restores subreaper to 0 STRICTLY BEFORE the single final sweep.
    const eventsBeforeB = events.length;
    b.stop();
    expect(flag).toBe(0);
    expect(setCalls).toEqual([1, 1, 0]);
    expect(events.slice(eventsBeforeB)).toEqual(["set:0", "sweep:flag=0"]);

    // When a caller already enabled subreaper (prior === 1), stop() must leave it enabled.
    flag = 1;
    setCalls.length = 0;
    const c = openLinuxReaper({
      platform: "linux",
      selfPid: 42,
      libc: sharedLibc,
      procFs: emptyProcFs,
      listenSigchld: false,
    });
    c.stop();
    expect(flag).toBe(1);
    expect(setCalls).toEqual([1]);

    // When PR_GET_CHILD_SUBREAPER fails (prior === null), stop() must fail safe and NOT clear subreaper.
    const nullSetCalls: Array<0 | 1> = [];
    const nullPriorLibc: LinuxLibc = {
      waitpidNoHang: () => 0,
      setChildSubreaper(enable) {
        nullSetCalls.push(enable);
        return 0;
      },
      getChildSubreaper: () => null,
    };
    const d = openLinuxReaper({
      platform: "linux",
      selfPid: 42,
      libc: nullPriorLibc,
      procFs: emptyProcFs,
      listenSigchld: false,
    });
    d.stop();
    expect(nullSetCalls).toEqual([1]);
  });

  test.if(process.platform === "linux")(
    "PT14 (#272): live Linux subreaper reaps double-fork orphans without stealing concurrent spawn() children under main-thread stall",
    async () => {
      const libc = bindLinuxLibc("linux");
      expect(libc).not.toBeNull();
      const priorSubreaper = process.pid !== 1 ? libc!.getChildSubreaper() : null;
      const reaper = openLinuxReaper({ throttleMs: 10 });
      const tmp = mkdtempSync(join(tmpdir(), "pt14-linux-"));

      const readPidFile = (filePath: string): number => {
        if (!existsSync(filePath)) return -1;
        const p = Number(readFileSync(filePath, "utf8").trim());
        return isValidPid(p) ? p : -1;
      };

      const isChildUnderSelf = (pid: number): boolean => {
        try {
          const st = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
          return st !== null && st.ppid === process.pid;
        } catch {
          return false;
        }
      };

      const countNonDirectZombies = (): number => {
        let zombies = 0;
        for (const tid of readdirSync("/proc/self/task")) {
          let txt = "";
          try {
            txt = readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim();
          } catch {
            continue;
          }
          if (!txt) continue;
          for (const tok of txt.split(/\s+/)) {
            const p = Number(tok);
            if (!isValidPid(p) || isDirectChild(p)) continue;
            try {
              const st = parseProcStat(readFileSync(`/proc/${p}/stat`, "utf8"));
              if (st && st.ppid === process.pid && st.state === "Z") zombies++;
            } catch {
              // Exited concurrently.
            }
          }
        }
        return zombies;
      };

      try {
        expect(reaper.active).toBe(true);
        expect(reaper.degraded).toBe(false);
        if (process.pid !== 1) expect(libc!.getChildSubreaper()).toBe(1);

        // 1. Spawn a double-fork orphan that exits with code 17 and reparents directly to this Bun process.
        const outOrph = join(tmp, "orph.pid");
        const launcher = spawn(
          [
            "/bin/sh",
            "-c",
            `(sh -c 'echo $$ > ${outOrph}.tmp && mv ${outOrph}.tmp ${outOrph}; exit 17' </dev/null >/dev/null 2>&1 &)`,
          ],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        expect(await launcher.exited).toBe(0);

        let orphanPid = -1;
        const orphDeadline = performance.now() + 10_000;
        while (performance.now() < orphDeadline) {
          orphanPid = readPidFile(outOrph);
          if (isValidPid(orphanPid)) break;
          await Bun.sleep(5);
        }
        expect(isValidPid(orphanPid)).toBe(true);

        // 2. Simultaneously spawn a direct child (exit 42) and stall JS synchronously for 40 ms so BOTH
        //    the direct child and the adopted orphan are zombies at the exact moment reaper.sweep() runs.
        const direct = spawn(["/bin/sh", "-c", "exit 42"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        expect(isDirectChild(direct.pid)).toBe(true);
        const stallEnd = performance.now() + 40;
        while (performance.now() < stallEnd) {}

        // Must reap the orphan WITHOUT touching `direct.pid`!
        reaper.sweep({ force: true });
        expect(await direct.exited).toBe(42);

        // 3. Burst of 15 double-fork orphans (each recording its PID) alongside 20 concurrent direct spawns.
        const directPromises = Array.from({ length: 20 }, (_, i) => {
          const code = (i % 7) + 1;
          const p = spawn(["/bin/sh", "-c", `exit ${code}`], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          });
          return p.exited.then(got => ({ expected: code, got }));
        });
        const burstFiles = Array.from({ length: 15 }, (_, i) => join(tmp, `burst-${i}.pid`));
        const orphanLaunchers = burstFiles.map(pidFile =>
          spawn(
            [
              "/bin/sh",
              "-c",
              `(sh -c 'echo $$ > ${pidFile}.tmp && mv ${pidFile}.tmp ${pidFile}; sleep 0.02; exit 0' </dev/null >/dev/null 2>&1 &)`,
            ],
            {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            },
          ),
        );
        const directResults = await Promise.all(directPromises);
        for (const r of directResults) expect(r.got).toBe(r.expected);
        for (const l of orphanLaunchers) expect(await l.exited).toBe(0);

        // Poll up to 10 s until all 15 burst orphans have appeared, exited, and been reaped,
        // and zero non-direct zombie children remain under process.pid.
        const burstPids: number[] = Array(burstFiles.length).fill(-1);
        let remainingBurst = burstFiles.length;
        let zombies = -1;
        const burstDeadline = performance.now() + 10_000;
        while (performance.now() < burstDeadline) {
          reaper.sweep({ force: true });
          let appeared = 0;
          for (let i = 0; i < burstFiles.length; i++) {
            if (!isValidPid(burstPids[i])) burstPids[i] = readPidFile(burstFiles[i]!);
            if (isValidPid(burstPids[i])) appeared++;
          }
          if (appeared === burstFiles.length) {
            remainingBurst = burstPids.filter(pid => isChildUnderSelf(pid)).length;
            zombies = countNonDirectZombies();
            if (remainingBurst === 0 && zombies === 0) break;
          }
          await Bun.sleep(10);
        }

        expect(burstPids.every(pid => isValidPid(pid))).toBe(true);
        expect(remainingBurst).toBe(0);
        expect(zombies).toBe(0);
      } finally {
        reaper.stop();
        rmSync(tmp, { recursive: true, force: true });
      }
      if (process.pid !== 1 && priorSubreaper === 0) {
        expect(libc!.getChildSubreaper()).toBe(0);
      }
    },
    25_000,
  );
});

describe("PT1: in-memory process records (live + 100 ended ring buffer, zero OS PIDs or host paths)", () => {
  test("PT1: sanitizeProgramBasename strips host paths, control/BiDi chars, rejects traversal, and caps at 64 UTF-8 bytes", () => {
    expect(sanitizeProgramBasename("/Users/alice/secret-project/bin/worker")).toBe("worker");
    expect(sanitizeProgramBasename("../etc/passwd")).toBe("passwd");
    expect(sanitizeProgramBasename("C:\\Users\\alice\\app.exe")).toBe("app.exe");
    expect(sanitizeProgramBasename("..")).toBe("unknown");
    expect(sanitizeProgramBasename(".")).toBe("unknown");
    expect(sanitizeProgramBasename("/trailing/slash/")).toBe("unknown");
    expect(sanitizeProgramBasename("/opt/bad\nname\u202e\u009b31m")).toBe("badname31m");
    const longMultiByte = `/opt/bin/${"ğ".repeat(40)}`;
    const truncated = sanitizeProgramBasename(longMultiByte);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(MAX_PROCESS_NAME_BYTES);
    expect(truncated).toBe("ğ".repeat(32));

    const many = Array.from({ length: MAX_RECORD_NAMES + 20 }, (_, i) => `/tmp/dir/proc-${i}`);
    many.push("/other/dir/proc-0"); // Duplicate basename after path strip
    const deduped = sanitizeDescendantNames(many);
    expect(deduped.length).toBe(MAX_RECORD_NAMES);
    expect(deduped[0]).toBe("proc-0");
    expect(deduped.some(n => n.includes("/") || n.includes("\\"))).toBe(false);
  });

  test("PT1: ProcessLedger enforces archive-relative files, opaque UUID ids, allowedBy preservation, self-only exitCode/signal, clamping, and 100-entry FIFO ring buffer", () => {
    const ledger = openProcessLedger(MAX_ENDED_RECORDS);

    // Reject absolute host paths, traversal segments, backslashes, and control chars in `file`.
    for (const badFile of ["/etc/passwd", "../flow.js", "a/../b.js", "C:\\flow.js", "a\\b.js", "bad\nfile.js", ""]) {
      expect(() => assertArchiveRelativeFile(badFile), badFile).toThrow();
      expect(() =>
        ledger.start({
          kind: "flow",
          sources: [{ entry: "e1", version: "1.0.0" }],
          file: badFile,
          first: { kind: "address", id: "addr-1" },
          started: 1_000,
        }),
      ).toThrow();
    }

    const id = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0", allowedBy: "admin-1" }],
      file: "dist/flow.js",
      first: { kind: "address", id: "addr-1\n\u202e" },
      started: 1_000,
    });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    // addSource without allowedBy preserves existing allowedBy; adding second source works cleanly.
    ledger.addSource(id, { entry: "e1", version: "1.0.0" });
    ledger.addSource(id, { entry: "e2", version: "2.0.0", allowedBy: "admin-2" });
    ledger.updateDescendants(id, Number.NaN, ["/usr/bin/sleep", "worker"]);

    const live = ledger.get(id)!;
    expect(live.kind).toBe("flow");
    expect(live.file).toBe("dist/flow.js");
    expect(live.first).toEqual({ kind: "address", id: "addr-1" });
    expect(live.sources).toEqual([
      { entry: "e1", version: "1.0.0", allowedBy: "admin-1" },
      { entry: "e2", version: "2.0.0", allowedBy: "admin-2" },
    ]);
    expect(live.descendants).toEqual({ count: 0, names: ["sleep", "worker"] });

    // Non-self end ignores exitCode/signal/endedBy and clamps NaN stray to 0.
    ledger.end(id, {
      ended: 2_000,
      why: "idle",
      exitCode: 137,
      signal: "SIGKILL",
      endedBy: "admin-1",
      stray: Number.POSITIVE_INFINITY,
    });
    const endedIdle = ledger.get(id)!;
    expect(endedIdle.why).toBe("idle");
    expect(endedIdle.exitCode).toBeUndefined();
    expect(endedIdle.signal).toBeUndefined();
    expect(endedIdle.endedBy).toBeUndefined();
    expect(endedIdle.stray).toBe(0);
    expect(ledger.active()).toEqual([]);

    // `endedBy` is preserved strictly when `why === "person"` (reserved for Part 3 PT7).
    const personId = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0" }],
      file: "dist/flow.js",
      first: { kind: "address", id: "addr-p" },
      started: 2_500,
    });
    ledger.end(personId, { ended: 2_600, why: "person", endedBy: "admin-1", exitCode: 0 });
    const endedPerson = ledger.get(personId)!;
    expect(endedPerson.why).toBe("person");
    expect(endedPerson.endedBy).toBe("admin-1");
    expect(endedPerson.exitCode).toBeUndefined();

    // Self-exit preserves exitCode and signal.
    const selfId = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0" }],
      file: "dist/flow.js",
      first: { kind: "trigger", id: "trig-1" },
      started: 3_000,
    });
    ledger.end(selfId, { ended: 3_500, why: "self", exitCode: 1, signal: null, stray: 2 });
    const endedSelf = ledger.get(selfId)!;
    expect(endedSelf.why).toBe("self");
    expect(endedSelf.exitCode).toBe(1);
    expect(endedSelf.signal).toBeNull();
    expect(endedSelf.stray).toBe(2);

    // Serialized records contain zero OS PIDs, uniqueId, or host path fields.
    const serialized = JSON.stringify(endedSelf);
    expect(serialized).not.toMatch(/\bpid\b|uniqueId|p_uniqueid|folder|cwd|argv/i);

    // Ring buffer retains strictly the last 100 ended records (FIFO eviction).
    const ring = openProcessLedger(Number.NaN); // Falls back to MAX_ENDED_RECORDS (100)
    const ids: string[] = [];
    for (let i = 0; i < MAX_ENDED_RECORDS + 15; i++) {
      const rid = ring.start({
        kind: "flow",
        sources: [{ entry: `e-${i}`, version: "1.0.0" }],
        file: "flow.js",
        first: { kind: "run", id: `run-${i}` },
        started: 1_000 + i,
      });
      ring.end(rid, { ended: 2_000 + i, why: "evicted" });
      ids.push(rid);
    }
    expect(ring.ended().length).toBe(MAX_ENDED_RECORDS);
    expect(ring.get(ids[0]!)).toBeUndefined();
    expect(ring.get(ids[14]!)).toBeUndefined();
    expect(ring.get(ids[15]!)).toBeDefined();
    expect(ring.get(ids[ids.length - 1]!)).toBeDefined();
  });

  test("PT1: openFlows records unloadable, self (+exitCode & F12), revoked, evicted, timeout, stopping, final lookNow, and resumed shared-process allowedBy", async () => {
    const bundles = new Map<string, Uint8Array>([
      [
        "ok",
        new TextEncoder().encode(
          `export default class Engine { flow(n) { return { run: async p => { if (n === "crash") process.exit(7); if (n === "badipc") { process.send("not-a-caller-msg"); await new Promise(() => {}); } if (n === "hang") await new Promise(() => {}); return { ok: p }; } }; } }`,
        ),
      ],
      ["ok2", new TextEncoder().encode(`export default class Engine { flow() { return { run: async () => ({ v: 2 }) }; } }`)],
      ["bad", new TextEncoder().encode(`export default 123;`)],
    ]);
    const unpacked = {
      async of(digest: string) {
        const bytes = bundles.get(digest)!;
        return {
          files: new Map([["flow.js", { path: "flow.js", size: bytes.byteLength }]]),
          part: () => bytes,
        };
      },
      drop() {},
    } as unknown as Unpacked;

    const ledger = openProcessLedger();
    let lookNows = 0;
    const fakeTree = {
      degraded: false,
      useFlavor17: false,
      track() {},
      onRunStarted() {},
      lookNow() {
        lookNows++;
        return [];
      },
      readProcess: () => null,
      descendantsOf: () => [],
      isTrackedDescendant: () => false,
      untrack() {},
      activeTimerCount: () => 0,
      stop() {},
    };
    let stillOk = true;
    const allowedMap = new Map<string, string>([
      ["e1@1.0.0", "admin-1"],
      ["e2@2.0.0", "admin-2"],
      ["e3@1.0.0", "admin-3"],
    ]);
    const flows = openFlows({
      most: 1,
      readyMs: 2_000,
      graceMs: 200,
      seconds: 0.15,
      folder: null,
      unpacked,
      still: () => stillOk,
      now: () => Date.now(),
      ledger,
      tree: fakeTree,
      allowedBy: async (entry, version) => {
        await Bun.sleep(5);
        return allowedMap.get(`${entry}@${version}`) ?? null;
      },
    });
    const call = (flow: string, id: string) => ({
      flow,
      params: {},
      request: { method: "POST", path: [], query: {} },
      run: { id, key: "k", leg: 1, again: 0 },
      ends: Date.now() + 60_000,
    });

    const waitFor = async (holds: () => boolean, ms = 3_000) => {
      const end = performance.now() + ms;
      while (!holds() && performance.now() < end) await Bun.sleep(15);
      expect(holds()).toBe(true);
    };

    try {
      // 1. Fast-failing unloadable flow -> recorded strictly as why="unloadable" (NOT "self", no exitCode).
      const badRes = await flows.run(
        { digest: "bad", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", first: { kind: "trigger", id: "trig-bad" }, still: () => true },
        call("any", "r-bad"),
      );
      expect(badRes).toEqual({ kind: "unloadable" });
      await waitFor(() => ledger.ended().length >= 1);
      const badRec = ledger.ended().at(-1)!;
      expect(badRec.why).toBe("unloadable");
      expect(badRec.first).toEqual({ kind: "trigger", id: "trig-bad" });
      expect(badRec.exitCode).toBeUndefined();

      // 2. Shared process started by e1@1.0.0, then joined by resumed waiting run e2@2.0.0 without `asked.allowedBy`:
      //    pool.ts MUST populate `allowedBy: "admin-2"` for e2@2.0.0 too!
      const ok1 = await flows.run(
        { digest: "ok", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", allowedBy: "admin-1", first: { kind: "address", id: "addr-1" }, still: () => true },
        call("ping", "r-1"),
      );
      expect(ok1.kind).toBe("value");
      const ok2 = await flows.run(
        { digest: "ok", file: "flow.js", scope: "@a", entry: "e2", version: "2.0.0", first: { kind: "run", id: "run-2" }, still: () => true },
        call("ping", "r-2"),
      );
      expect(ok2.kind).toBe("value");
      const sharedRec = ledger.active()[0]!;
      expect(sharedRec.sources).toEqual([
        { entry: "e1", version: "1.0.0", allowedBy: "admin-1" },
        { entry: "e2", version: "2.0.0", allowedBy: "admin-2" },
      ]);

      // 2b. F11 concurrency regression: 20 concurrent take() calls without asked.allowedBy and with async
      //     allowedBy lookup MUST still enforce RUNS_AT_ONCE (16) strictly (16 admitted, 4 busy).
      const burstTakes = await Promise.all(
        Array.from({ length: RUNS_AT_ONCE + 4 }, (_, i) =>
          flows.take({
            digest: "ok",
            file: "flow.js",
            scope: "@a",
            entry: `eb-${i}`,
            version: "1.0.0",
            still: () => true,
          }),
        ),
      );
      const admitted = burstTakes.filter((t): t is Exclude<typeof t, { kind: string }> => !("kind" in t));
      const busy = burstTakes.filter(t => "kind" in t && t.kind === "busy");
      expect(admitted.length).toBe(RUNS_AT_ONCE);
      expect(busy.length).toBe(4);
      for (const slot of admitted) slot.back();

      // 3. Eviction (most = 1) -> previous process ends with why="evicted" and triggers lookNow().
      const lookBeforeEvict = lookNows;
      const okEvict = await flows.run(
        { digest: "ok2", file: "flow.js", scope: "@a", entry: "e3", version: "1.0.0", first: { kind: "address", id: "addr-3" }, still: () => true },
        call("ping", "r-3"),
      );
      expect(okEvict.kind).toBe("value");
      await waitFor(() => ledger.get(sharedRec.id)?.why === "evicted");
      expect(lookNows).toBeGreaterThan(lookBeforeEvict);

      // 4. Revocation (`still = false` on look()) -> why="revoked".
      const revRecId = ledger.active()[0]!.id;
      stillOk = false;
      await flows.look();
      await waitFor(() => ledger.get(revRecId)?.why === "revoked");
      stillOk = true;

      // 5. Self-exit with real exitCode=7 -> why="self", exitCode=7.
      const endedBeforeCrash = ledger.ended().length;
      const crashRes = await flows.run(
        { digest: "ok", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", allowedBy: "admin-1", still: () => true },
        call("crash", "r-crash"),
      );
      expect(crashRes).toEqual({ kind: "failed" });
      await waitFor(() => ledger.ended().length > endedBeforeCrash);
      const crashRec = ledger.ended().at(-1)!;
      expect(crashRec.why).toBe("self");
      expect(crashRec.exitCode).toBe(7);

      // 6. F12 malformed caller IPC -> why="self".
      const endedBeforeBadIpc = ledger.ended().length;
      const badIpcRes = await flows.run(
        { digest: "ok", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", allowedBy: "admin-1", still: () => true },
        call("badipc", "r-badipc"),
      );
      expect(badIpcRes).toEqual({ kind: "failed" });
      await waitFor(() => ledger.ended().length > endedBeforeBadIpc);
      expect(ledger.ended().at(-1)!.why).toBe("self");

      // 7. F10 non-stop timeout -> why="timeout" (after STOP_MS = 1000 ms).
      const hangRes = await flows.run(
        { digest: "ok", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", allowedBy: "admin-1", still: () => true },
        call("hang", "r-hang"),
      );
      expect(hangRes).toEqual({ kind: "timeout" });
      await waitFor(() => ledger.active().length === 0, 4_000);
      expect(ledger.ended().at(-1)!.why).toBe("timeout");

      // 8. Shutdown -> why="stopping".
      const finalOk = await flows.run(
        { digest: "ok2", file: "flow.js", scope: "@a", entry: "e3", version: "1.0.0", still: () => true },
        call("ping", "r-stop"),
      );
      expect(finalOk.kind).toBe("value");
      const stopRecId = ledger.active()[0]!.id;
      await flows.stop();
      expect(ledger.get(stopRecId)?.why).toBe("stopping");
    } finally {
      await flows.stop();
    }
  }, 15_000);
});

describe("PT2: whole-tree follower across macOS and Linux (flavor 17, fallback, positive attribution, security invariants)", () => {
  test("PT2: macOS flavor 17 follows detached orphans after parent exit, honors negative p_puniqueid proof, harvests zombie uniqueId, updates execve name, and blocks root PID reuse", () => {
    const ledger = openProcessLedger();
    let rows: ProcessSnapshotRow[] = [
      { pid: 5000, ppid: process.pid, startTime: "1000", uniqueId: "700", parentUniqueId: "10", name: "bun" },
      // Direct child that already detached to ppid=1; linked strictly by p_puniqueid === "700"
      { pid: 5001, ppid: 1, startTime: "1005", uniqueId: "701", parentUniqueId: "700", name: "/bin/sleep" },
      // Unrelated process with ppid=5000 + newer startTime, BUT conflicting p_puniqueid === "99999" (must NOT match!)
      { pid: 5002, ppid: 5000, startTime: "1006", uniqueId: "702", parentUniqueId: "99999", name: "impostor" },
    ];
    const os: TreeOsAdapter = {
      platform: "darwin",
      useFlavor17: true,
      readProcess: pid => rows.find(r => r.pid === pid) ?? null,
      snapshot: () => rows,
    };
    const follower = openTreeFollower({ ledger, os, scheduleTimers: false });
    const recId = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0" }],
      file: "flow.js",
      first: { kind: "address", id: "a1" },
      started: 1_000,
    });
    follower.track({ recordId: recId, rootPid: 5000, folder: "/tmp/atom-f1" });

    // First look: catches detached 5001 (basename "sleep"), rejects 5002 (negative flavor 17 proof).
    expect(follower.lookNow(recId).map(d => d.pid)).toEqual([5001]);
    expect(ledger.get(recId)!.descendants).toEqual({ count: 1, names: ["sleep"] });
    expect(follower.isTrackedDescendant(5001)).toBe(true);
    expect(follower.isTrackedDescendant(5002)).toBe(false);

    // 5001 execve's into "worker", spawns a zombie middle child 5003 (uniqueId 703) whose live child 5004 is detached.
    // Meanwhile, root 5000 exits and PID 5000 is REUSED by unrelated pg_worker (startTime 2000, uniqueId 9999)
    // which spawns child 5099!
    rows = [
      { pid: 5000, ppid: 1, startTime: "2000", uniqueId: "9999", parentUniqueId: "1", name: "pg_worker" },
      { pid: 5099, ppid: 5000, startTime: "2001", uniqueId: "10000", parentUniqueId: "9999", name: "pg_child" },
      { pid: 5001, ppid: 1, startTime: "1005", uniqueId: "701", parentUniqueId: "700", name: "worker" },
      { pid: 5003, ppid: 5001, startTime: "1010", uniqueId: "703", parentUniqueId: "701", name: "sh", zombie: true },
      { pid: 5004, ppid: 1, startTime: "1011", uniqueId: "704", parentUniqueId: "703", name: "grandchild" },
    ];
    const after = follower.lookNow(recId);
    // Must contain 5001 ("worker") and 5004 ("grandchild"), NOT zombie 5003 and NEVER reused-root's child 5099!
    expect(after.map(d => d.pid).sort((a, b) => a - b)).toEqual([5001, 5004]);
    expect(ledger.get(recId)!.descendants).toEqual({ count: 2, names: ["worker", "grandchild"] });
    expect(follower.isTrackedDescendant(5099)).toBe(false);
    expect(follower.isTrackedDescendant(5003)).toBe(false);

    follower.untrack(recId);
    expect(follower.activeTimerCount()).toBe(0);

    // Root already SZOMB at track() time must still retain its p_uniqueid in exitedUniqueIds
    // so a detached child spawned just before exit is linked by p_puniqueid.
    const zombRows: ProcessSnapshotRow[] = [
      { pid: 9000, ppid: process.pid, startTime: "3000", uniqueId: "8800", parentUniqueId: "10", name: "bun", zombie: true },
      { pid: 9001, ppid: 1, startTime: "3001", uniqueId: "8801", parentUniqueId: "8800", name: "sleep" },
    ];
    rows = zombRows;
    const zombRec = ledger.start({
      kind: "flow",
      sources: [{ entry: "e-z", version: "1.0.0" }],
      file: "flow.js",
      first: { kind: "run", id: "z1" },
      started: 2_000,
    });
    follower.track({ recordId: zombRec, rootPid: 9000, folder: "/tmp/atom-fz" });
    expect(follower.lookNow(zombRec).map(d => d.pid)).toEqual([9001]);

    // Exited uniqueId FIFO cap (MAX_TREE_EXITED_UNIQUE_IDS = 1024): add 1030 short-lived children,
    // let them exit, then verify oldest evicted uniqueId no longer matches while newest still matches.
    const capRec = ledger.start({
      kind: "flow",
      sources: [{ entry: "e-cap", version: "1.0.0" }],
      file: "flow.js",
      first: { kind: "run", id: "cap1" },
      started: 3_000,
    });
    rows = [{ pid: 9100, ppid: process.pid, startTime: "4000", uniqueId: "91000", parentUniqueId: "10", name: "bun" }];
    follower.track({ recordId: capRec, rootPid: 9100, folder: "/tmp/atom-fcap" });
    const wave1 = Array.from({ length: 600 }, (_, i) => ({
      pid: 20_000 + i,
      ppid: 9100,
      startTime: String(4001 + i),
      uniqueId: String(100_000 + i),
      parentUniqueId: "91000",
      name: "w1",
    }));
    rows = [rows[0]!, ...wave1];
    follower.lookNow(capRec);
    // Wave 1 exits -> 600 uniqueIds moved into exitedUniqueIds.
    const wave2 = Array.from({ length: MAX_TREE_EXITED_UNIQUE_IDS - 600 + 20 }, (_, i) => ({
      pid: 21_000 + i,
      ppid: 9100,
      startTime: String(5001 + i),
      uniqueId: String(200_000 + i),
      parentUniqueId: "91000",
      name: "w2",
    }));
    rows = [rows[0]!, ...wave2];
    follower.lookNow(capRec);
    // Wave 2 exits -> total exited = 1044 -> first 20 from wave1 (100000..100019) evicted!
    rows = [
      rows[0]!,
      { pid: 30_001, ppid: 1, startTime: "6001", uniqueId: "300001", parentUniqueId: "100000", name: "evicted-orphan" },
      { pid: 30_002, ppid: 1, startTime: "6002", uniqueId: "300002", parentUniqueId: "200000", name: "retained-orphan" },
    ];
    const capAfter = follower.lookNow(capRec).map(d => d.pid);
    expect(capAfter).not.toContain(30_001);
    expect(capAfter).toContain(30_002);

    // Invalid PIDs (<= 1, > INT32_MAX, selfPid) are ignored safely by track() and runScan().
    follower.track({ recordId: "bad-pid-1", rootPid: 1, folder: "/tmp/x" });
    follower.track({ recordId: "bad-pid-2", rootPid: MAX_PID + 1, folder: "/tmp/x" });
    expect(follower.descendantsOf("bad-pid-1")).toEqual([]);
    expect(follower.descendantsOf("bad-pid-2")).toEqual([]);

    follower.stop();
  });

  test("PT2: onRunStarted coalesces without starving scans under >20 req/s load and advances backoff schedule cleanly", async () => {
    const ledger = openProcessLedger();
    let scans = 0;
    const os: TreeOsAdapter = {
      platform: "darwin",
      useFlavor17: false,
      readProcess: pid => (pid === 6100 ? { pid: 6100, ppid: process.pid, startTime: "1000", name: "bun" } : null),
      snapshot: () => {
        scans++;
        return [{ pid: 6100, ppid: process.pid, startTime: "1000", name: "bun" }];
      },
    };
    const follower = openTreeFollower({ ledger, os, scheduleTimers: true, backoffMs: [30, 120, 400], costFactor: 0 });
    try {
      const recId = ledger.start({
        kind: "flow",
        sources: [{ entry: "e1", version: "1.0.0" }],
        file: "flow.js",
        first: { kind: "address", id: "coalesce" },
        started: 1_000,
      });
      follower.track({ recordId: recId, rootPid: 6100, folder: "/tmp/atom-coal" });

      // Hammer onRunStarted() every 10 ms (> 3x faster than 30 ms backoff[0]) for 130 ms:
      // scans MUST fire (never starved to 0!).
      for (let i = 0; i < 13; i++) {
        await Bun.sleep(10);
        follower.onRunStarted(recId);
      }
      expect(scans).toBeGreaterThanOrEqual(2);

      // Stop calling onRunStarted and let backoff step from 30 ms -> 120 ms -> 400 ms:
      // then a new onRunStarted() pulls the long 400 ms timer back in to 30 ms!
      await Bun.sleep(180);
      const scansBeforeWake = scans;
      follower.onRunStarted(recId);
      await Bun.sleep(60);
      expect(scans).toBeGreaterThan(scansBeforeWake);

      follower.untrack(recId);
      expect(follower.activeTimerCount()).toBe(0);
    } finally {
      follower.stop();
    }
  });

  test("PT2: fallback mode (pid + startTime) rejects start_time < parent.start_time, blocks late reused-root hydration, handles 400-node deep chains in O(N), and keeps 0 timers when idle (DI14)", () => {
    const ml = memoryLog();
    const ledger = openProcessLedger();
    // Simulate macOS flavor 17 failure via macLib: null -> logs 1 startup warning and falls back.
    const degradedFollower = openTreeFollower({
      ledger,
      log: ml.log,
      platform: "darwin",
      macLib: null,
      scheduleTimers: false,
    });
    expect(degradedFollower.degraded).toBe(true);
    expect(degradedFollower.useFlavor17).toBe(false);
    expect(ml.errors.length).toBe(1);
    degradedFollower.stop();

    // Fallback mode (useFlavor17: false): reject child.startTime < parent.startTime + block late non-child root hydration.
    let rows: ProcessSnapshotRow[] = [
      { pid: 6000, ppid: process.pid, startTime: "5000", name: "bun" },
      { pid: 6001, ppid: 6000, startTime: "4999", name: "older-reused" }, // Must be REJECTED!
      { pid: 6002, ppid: 6000, startTime: "5000", name: "same-tick-child" }, // Valid (>=)
      // Deep 400-node chain in reverse PID order to prove O(N) BFS:
      ...Array.from({ length: 400 }, (_, i) => ({
        pid: 8000 - i,
        ppid: i === 0 ? 6002 : 8000 - (i - 1),
        startTime: String(5010 + i),
        name: `hop-${i % 10}`,
      })),
    ];
    const os: TreeOsAdapter = {
      platform: "darwin",
      useFlavor17: false,
      readProcess: pid => rows.find(r => r.pid === pid) ?? null,
      snapshot: () => rows,
    };
    const follower = openTreeFollower({ ledger, os, scheduleTimers: true, backoffMs: [50, 250, 1000] });
    try {
      const rec1 = ledger.start({
        kind: "flow",
        sources: [{ entry: "e1", version: "1.0.0" }],
        file: "flow.js",
        first: { kind: "run", id: "r1" },
        started: 1_000,
      });
      follower.track({ recordId: rec1, rootPid: 6000, folder: "/tmp/atom-f2" });
      // Duplicate track() on same recordId must not leak a second timer.
      follower.track({ recordId: rec1, rootPid: 6000, folder: "/tmp/atom-f2" });
      expect(follower.activeTimerCount()).toBe(1);

      const found = follower.lookNow(rec1);
      expect(found.length).toBe(401);
      expect(found.some(d => d.pid === 6001)).toBe(false);
      expect(found.some(d => d.pid === 6002)).toBe(true);
      expect(found.some(d => d.pid === 7601)).toBe(true);

      // Late hydration defense: root 7777 already exited before track(), later reused by sshd (ppid=1 != selfPid) with child 7778.
      const rec2 = ledger.start({
        kind: "flow",
        sources: [{ entry: "e2", version: "1.0.0" }],
        file: "flow.js",
        first: { kind: "run", id: "r2" },
        started: 2_000,
      });
      follower.track({ recordId: rec2, rootPid: 7777, folder: "/tmp/atom-f3" });
      rows = [
        ...rows,
        { pid: 7777, ppid: 1, startTime: "9000", name: "sshd" },
        { pid: 7778, ppid: 7777, startTime: "9001", name: "bash" },
      ];
      expect(follower.lookNow(rec2)).toEqual([]);

      // DI14: untracking all trees leaves 0 active timers!
      follower.untrack(rec1);
      follower.untrack(rec2);
      expect(follower.activeTimerCount()).toBe(0);
    } finally {
      follower.stop();
    }
  });

  test("PT2: one shared timer across all trees (8 trees make no more looks than 1 tree) and cost-adaptive 20x gap spreads slow snapshots while lookNow stays immediate", () => {
    function runSimulated(treeCount: number, scanDurationMs: number, totalMs: number, runEveryMs: number) {
      let clock = 0;
      let timerSeq = 0;
      const timerState: { pending: { id: number; at: number; fn: () => void } | null } = { pending: null };
      const scanTimes: number[] = [];

      const ledger = openProcessLedger();
      const roots = Array.from({ length: treeCount }, (_, i) => ({
        pid: 4000 + i,
        ppid: process.pid,
        startTime: String(1000 + i),
        name: `root-${i}`,
      }));

      const os: TreeOsAdapter = {
        platform: "linux",
        useFlavor17: false,
        readProcess: pid => roots.find(r => r.pid === pid) ?? null,
        snapshot: () => {
          scanTimes.push(clock);
          clock += scanDurationMs;
          return roots;
        },
      };

      const follower = openTreeFollower({
        ledger,
        os,
        now: () => clock,
        schedule: {
          set(fn, ms) {
            const id = ++timerSeq;
            timerState.pending = { id, at: clock + ms, fn };
            return id;
          },
          clear(handle) {
            if (timerState.pending !== null && timerState.pending.id === handle) timerState.pending = null;
          },
        },
      });

      const ids: string[] = [];
      for (let i = 0; i < treeCount; i++) {
        const id = ledger.start({
          kind: "flow",
          sources: [{ entry: `e${i}`, version: "1.0.0" }],
          file: "flow.js",
          first: { kind: "run", id: `r${i}` },
          started: 1,
        });
        ids.push(id);
        follower.track({ recordId: id, rootPid: 4000 + i, folder: `/tmp/atom-cost-${i}` });
      }
      // Strictly one shared timer even with N trees tracked!
      expect(follower.activeTimerCount()).toBe(1);

      let nextRunAt = runEveryMs;
      while (clock < totalMs) {
        const nextTimerAt = timerState.pending !== null ? timerState.pending.at : Infinity;
        const stepTo = Math.min(totalMs, nextRunAt, nextTimerAt);
        if (stepTo > clock) clock = stepTo;
        if (timerState.pending !== null && timerState.pending.at <= clock) {
          const fire = timerState.pending;
          timerState.pending = null;
          fire.fn();
        }
        if (nextRunAt <= clock) {
          for (const id of ids) follower.onRunStarted(id);
          nextRunAt += runEveryMs;
        }
      }

      // Immediate lookNow (used by PT3 before end) never waits for the cost-adaptive timer!
      const beforeImmediate = scanTimes.length;
      follower.lookNow(ids[0]);
      expect(scanTimes.length).toBe(beforeImmediate + 1);

      follower.stop();
      expect(follower.activeTimerCount()).toBe(0);
      return scanTimes;
    }

    // 1. Fast snapshots (1 ms): 8 active trees with steady 10 ms runs make NO MORE looks than 1 tree!
    const fast1 = runSimulated(1, 1, 3_000, 10);
    const fast8 = runSimulated(8, 1, 3_000, 10);
    expect(fast8.length).toBe(fast1.length);
    expect(fast1.length).toBeGreaterThanOrEqual(40);
    expect(fast1.length).toBeLessThanOrEqual(62);

    // 2. Slow snapshots (10 ms): cost-adaptive 20x floor spreads timed looks to >= 200 ms (~<= 5% main thread)!
    const slow1 = runSimulated(1, 10, 3_000, 10);
    const slow8 = runSimulated(8, 10, 3_000, 10);
    expect(slow8.length).toBe(slow1.length);
    // Excluding the final immediate lookNow, every timed gap between consecutive scan starts is >= 210 ms (10 ms scan + 200 ms wait).
    const timedSlow = slow8.slice(0, -1);
    expect(timedSlow.length).toBeLessThanOrEqual(16);
    for (let i = 1; i < timedSlow.length; i++) {
      expect(timedSlow[i]! - timedSlow[i - 1]!).toBeGreaterThanOrEqual(210);
    }
  });

  test("PT2: Linux positive attribution requires exact HOME or cwd inside tree folder, rejects relative/root/sibling/older orphans, and enforces 1024-descendant cap", () => {
    const folders = new Map<string, string>([
      ["/var/atom/running/flow-a", "tree-a"],
      ["/var/atom/running/flow-b", "tree-b"],
    ]);
    expect(attributeLinuxAdoptedChild(100, folders, () => "/var/atom/running/flow-a", () => "/tmp")).toBe("tree-a");
    expect(attributeLinuxAdoptedChild(101, folders, () => "/tmp", () => "/var/atom/running/flow-b/sub")).toBe("tree-b");
    // Prefix collision (`/flow-a-other`) must NOT match `/flow-a`.
    expect(attributeLinuxAdoptedChild(102, folders, () => "/var/atom/running/flow-a-other", () => "/var/atom/running/flow-a-other")).toBeNull();
    // Relative HOME `.` and root `/` must NEVER match.
    expect(attributeLinuxAdoptedChild(103, new Map([[process.cwd(), "cwd-tree"]]), () => ".", () => "/")).toBeNull();
    expect(attributeLinuxAdoptedChild(104, new Map([["/", "root-tree"]]), () => "/", () => "/tmp")).toBeNull();

    // Verify TreeFollower enforces childStart >= rootStart on adopted children AND caps at MAX_TREE_LIVE_DESCENDANTS (1024).
    const ledger = openProcessLedger();
    const rows: ProcessSnapshotRow[] = [
      { pid: 3000, ppid: process.pid, startTime: "5000", name: "bun" },
      // Older adopted orphan (startTime 4000 < 5000) -> rejected even if HOME matches!
      { pid: 3001, ppid: process.pid, startTime: "4000", name: "old-orphan" },
      // Valid adopted orphan + 1040 children -> capped at 1024 live descendants.
      ...Array.from({ length: MAX_TREE_LIVE_DESCENDANTS + 20 }, (_, i) => ({
        pid: 10_000 + i,
        ppid: process.pid,
        startTime: String(5001 + i),
        name: `child-${i}`,
      })),
    ];
    const os: TreeOsAdapter = {
      platform: "linux",
      useFlavor17: false,
      readProcess: pid => rows.find(r => r.pid === pid) ?? null,
      snapshot: () => rows,
      attributeAdopted: (_pid, map) => map.get("/var/atom/running/flow-a") ?? null,
    };
    const follower = openTreeFollower({ ledger, os, scheduleTimers: false });
    const recId = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0" }],
      file: "flow.js",
      first: { kind: "run", id: "r-cap" },
      started: 1_000,
    });
    follower.track({ recordId: recId, rootPid: 3000, folder: "/var/atom/running/flow-a" });
    const found = follower.lookNow(recId);
    expect(found.some(d => d.pid === 3001)).toBe(false);
    expect(found.length).toBe(MAX_TREE_LIVE_DESCENDANTS);
    follower.stop();
  });

  test.if(process.platform === "darwin")(
    "PT2: live macOS flavor 17 follows detached /bin/sleep after parent exits and sysctl reaches launchd (PID 1)",
    async () => {
      const ancestors = readMacAncestors(process.pid);
      expect(ancestors.has(1)).toBe(true);

      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pt2-mac-")));
      const pidFile = join(tmp, "sleep.pid");
      const ledger = openProcessLedger();
      const follower = openTreeFollower({ ledger, scheduleTimers: true });
      let sleepPid = -1;
      try {
        expect(follower.useFlavor17).toBe(true);
        expect(follower.degraded).toBe(false);

        const recId = ledger.start({
          kind: "flow",
          sources: [{ entry: "e1", version: "1.0.0" }],
          file: "flow.js",
          first: { kind: "address", id: "mac-live" },
          started: Date.now(),
        });
        // Root spawns a detached `/bin/sleep 30` (Apple SIP binary) directly, writes its PID, and exits.
        const helper = [
          `const c = Bun.spawn(["/bin/sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });`,
          `await Bun.write(${JSON.stringify(pidFile + ".tmp")}, String(c.pid));`,
          `const { renameSync } = await import("node:fs");`,
          `renameSync(${JSON.stringify(pidFile + ".tmp")}, ${JSON.stringify(pidFile)});`,
          `c.unref();`,
          `await Bun.sleep(40);`,
        ].join("\n");
        const root = spawn([process.execPath, "-e", helper], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        follower.track({ recordId: recId, rootPid: root.pid, folder: tmp });
        expect(await root.exited).toBe(0);

        const deadline = performance.now() + 10_000;
        while (performance.now() < deadline) {
          if (existsSync(pidFile)) {
            const p = Number(readFileSync(pidFile, "utf8").trim());
            if (isValidPid(p)) {
              sleepPid = p;
              break;
            }
          }
          await Bun.sleep(10);
        }
        expect(isValidPid(sleepPid)).toBe(true);

        // Even AFTER root exited, flavor 17 `p_puniqueid` matches detached `/bin/sleep`!
        const desc = follower.lookNow(recId);
        expect(desc.some(d => d.pid === sleepPid)).toBe(true);
        expect(ledger.get(recId)!.descendants.names).toContain("sleep");

        follower.untrack(recId);
        expect(follower.activeTimerCount()).toBe(0);
      } finally {
        follower.stop();
        if (!isValidPid(sleepPid) && existsSync(pidFile)) {
          const p = Number(readFileSync(pidFile, "utf8").trim());
          if (isValidPid(p)) sleepPid = p;
        }
        if (isValidPid(sleepPid)) {
          try {
            process.kill(sleepPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    25_000,
  );

  test.if(process.platform === "linux")(
    "PT2: live Linux attributes adopted double-fork orphan strictly to its own flow folder (never sibling or unattributed) and reaches PID 1",
    async () => {
      if (process.pid !== 1) {
        expect(readLinuxAncestors(process.pid).has(1)).toBe(true);
      }

      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pt2-linux-")));
      const dirA = join(tmp, "flow-a");
      const dirB = join(tmp, "flow-b");
      mkdirSync(dirA, { mode: 0o700 });
      mkdirSync(dirB, { mode: 0o700 });
      const pidAFile = join(tmp, "orph-a.pid");
      const pidUFile = join(tmp, "orph-u.pid");

      const ledger = openProcessLedger();
      const follower = openTreeFollower({ ledger, scheduleTimers: true });
      const reaper = openLinuxReaper({
        throttleMs: 10,
        isTrackedDescendant: pid => follower.isTrackedDescendant(pid),
      });
      let orphAPid = -1;
      let orphUPid = -1;
      let rootB: ReturnType<typeof spawn> | null = null;
      try {
        const recA = ledger.start({
          kind: "flow",
          sources: [{ entry: "e-a", version: "1.0.0" }],
          file: "a.js",
          first: { kind: "address", id: "addr-a" },
          started: Date.now(),
        });
        const recB = ledger.start({
          kind: "flow",
          sources: [{ entry: "e-b", version: "1.0.0" }],
          file: "b.js",
          first: { kind: "address", id: "addr-b" },
          started: Date.now(),
        });

        // Root A double-forks a detached `sleep 30` inheriting HOME=dirA, then Root A exits.
        const rootA = spawn(
          [
            "/bin/sh",
            "-c",
            `(sh -c 'echo $$ > ${pidAFile}.tmp && mv ${pidAFile}.tmp ${pidAFile}; exec sleep 30' </dev/null >/dev/null 2>&1 &)`,
          ],
          { cwd: dirA, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dirA }, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        follower.track({ recordId: recA, rootPid: rootA.pid, folder: dirA });

        // Sibling Root B stays alive with HOME=dirB and spawns no children (`exec` replaces sh).
        rootB = spawn(["/bin/sh", "-c", "exec sleep 30"], {
          cwd: dirB,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dirB },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        follower.track({ recordId: recB, rootPid: rootB.pid, folder: dirB });

        // Unattributed double-fork orphan with HOME=/tmp and cwd=/tmp.
        const unattr = spawn(
          [
            "/bin/sh",
            "-c",
            `(sh -c 'echo $$ > ${pidUFile}.tmp && mv ${pidUFile}.tmp ${pidUFile}; exec sleep 30' </dev/null >/dev/null 2>&1 &)`,
          ],
          { cwd: "/tmp", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );

        expect(await rootA.exited).toBe(0);
        expect(await unattr.exited).toBe(0);

        const deadline = performance.now() + 10_000;
        while (performance.now() < deadline) {
          if (!isValidPid(orphAPid) && existsSync(pidAFile)) {
            const p = Number(readFileSync(pidAFile, "utf8").trim());
            if (isValidPid(p)) orphAPid = p;
          }
          if (!isValidPid(orphUPid) && existsSync(pidUFile)) {
            const p = Number(readFileSync(pidUFile, "utf8").trim());
            if (isValidPid(p)) orphUPid = p;
          }
          if (isValidPid(orphAPid) && isValidPid(orphUPid)) {
            const descA = follower.lookNow(recA);
            if (descA.some(d => d.pid === orphAPid)) break;
          }
          await Bun.sleep(15);
        }

        expect(isValidPid(orphAPid)).toBe(true);
        expect(isValidPid(orphUPid)).toBe(true);
        expect(follower.descendantsOf(recA).some(d => d.pid === orphAPid)).toBe(true);
        // Never cross-attributed to sibling flow B, and unattributed orphan never enters either tree!
        expect(follower.descendantsOf(recB)).toEqual([]);
        expect(follower.descendantsOf(recA).some(d => d.pid === orphUPid)).toBe(false);
        expect(follower.isTrackedDescendant(orphAPid)).toBe(true);
        expect(follower.isTrackedDescendant(orphUPid)).toBe(false);

        follower.untrack(recA);
        follower.untrack(recB);
        expect(follower.activeTimerCount()).toBe(0);
      } finally {
        follower.stop();
        if (!isValidPid(orphAPid) && existsSync(pidAFile)) {
          const p = Number(readFileSync(pidAFile, "utf8").trim());
          if (isValidPid(p)) orphAPid = p;
        }
        if (!isValidPid(orphUPid) && existsSync(pidUFile)) {
          const p = Number(readFileSync(pidUFile, "utf8").trim());
          if (isValidPid(p)) orphUPid = p;
        }
        if (rootB !== null) {
          try {
            rootB.kill("SIGKILL");
            await rootB.exited;
          } catch {}
        }
        for (const p of [orphAPid, orphUPid]) {
          if (isValidPid(p)) {
            try {
              process.kill(p, "SIGKILL");
            } catch {}
          }
        }
        // Reap the two killed orphans cleanly before restoring subreaper.
        const reapEnd = performance.now() + 3_000;
        while (performance.now() < reapEnd) {
          reaper.sweep({ force: true });
          const left = [orphAPid, orphUPid].filter(p => isValidPid(p) && existsSync(`/proc/${p}`));
          if (left.length === 0) break;
          await Bun.sleep(10);
        }
        reaper.stop();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    25_000,
  );
});

describe("PT3: ordered whole-tree termination after F6 grace or self-exit", () => {
  test("PT3: parent-before-child SIGTERM, early exit, stubborn SIGKILL via pidfd (with fallback), pass-2 late child, reused-PID/ancestor/self protection, and stray logging", async () => {
    const ml = memoryLog();
    const ledger = openProcessLedger();
    let clockMs = 1_000;
    const signals: Array<{ via: "pidfd" | "kill"; pid: number; sig: SignalName }> = [];
    const closedFds: number[] = [];

    // Mock OS table:
    // - root 5000 (exited)
    // - parent 5010 (startTime 1010, spawns late child 5025 when SIGTERM hits, ignores SIGTERM -> needs SIGKILL)
    // - child 5020 (startTime 1020, exits promptly on SIGTERM)
    // - reused 5030 (initially startTime 1030, replaced by unrelated startTime 9999 before SIGTERM -> NEVER signalled, NEVER stray!)
    // - eperm 5040 (startTime 1040, returns EPERM -> counted in stray and logged once, never signalled again!)
    const rows = new Map<number, ProcessSnapshotRow>([
      [5000, { pid: 5000, ppid: process.pid, startTime: "1000", uniqueId: "700", parentUniqueId: "1", name: "bun" }],
      [5010, { pid: 5010, ppid: 5000, startTime: "1010", uniqueId: "710", parentUniqueId: "700", name: "supervisor" }],
      [5020, { pid: 5020, ppid: 5010, startTime: "1020", uniqueId: "720", parentUniqueId: "710", name: "worker" }],
      [5030, { pid: 5030, ppid: 5000, startTime: "1030", uniqueId: "730", parentUniqueId: "700", name: "about-to-reuse" }],
      [5040, { pid: 5040, ppid: 5000, startTime: "1040", uniqueId: "740", parentUniqueId: "700", name: "/opt/bin/stubborn\npriv" }],
    ]);
    const os: TreeOsAdapter = {
      platform: "darwin",
      useFlavor17: true,
      readProcess: pid => rows.get(pid) ?? null,
      snapshot: () => [...rows.values()],
    };
    const follower = openTreeFollower({ ledger, os, scheduleTimers: false });
    const recId = ledger.start({
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0" }],
      file: "flow.js",
      first: { kind: "address", id: "pt3-unit" },
      started: 1_000,
    });
    follower.track({ recordId: recId, rootPid: 5000, folder: "/tmp/atom-pt3" });
    follower.lookNow(recId);
    // Root exits; 5030 is recycled by unrelated process with new startTime & uniqueId!
    rows.delete(5000);
    rows.set(5030, { pid: 5030, ppid: 1, startTime: "9999", uniqueId: "9999", parentUniqueId: "1", name: "postgres" });

    // Mock pidfd: succeeds for 5010/5020/5025, returns -1 (ENOSYS fallback) for 5040.
    let nextFd = 100;
    const fdToPid = new Map<number, number>();
    const fakePidfd: LinuxPidfd = {
      pidfdOpen(pid) {
        if (pid === 5040) return -1;
        const fd = nextFd++;
        fdToPid.set(fd, pid);
        return fd;
      },
      pidfdSendSignal(fd, sigNum) {
        const pid = fdToPid.get(fd);
        if (pid === undefined) return -1;
        const sig: SignalName = sigNum === 9 ? "SIGKILL" : "SIGTERM";
        signals.push({ via: "pidfd", pid, sig });
        if (pid === 5010 && sig === "SIGTERM") {
          // Spawn a late child during pass 1's 1 s window (caught on pass 2!).
          rows.set(5025, { pid: 5025, ppid: 5010, startTime: "1050", uniqueId: "725", parentUniqueId: "710", name: "late-child" });
        } else if (pid === 5010 && sig === "SIGKILL") {
          rows.delete(5010);
        } else if (pid === 5020 && sig === "SIGTERM") {
          rows.delete(5020);
        } else if (pid === 5025 && sig === "SIGTERM") {
          rows.delete(5025);
        }
        return 0;
      },
      closeFd(fd) {
        closedFds.push(fd);
        fdToPid.delete(fd);
      },
    };

    const res = await endProcessTree({
      recordId: recId,
      tree: follower,
      log: ml.log,
      selfPid: 42,
      ancestors: new Set([1, 41]),
      pidfd: fakePidfd,
      killProcess: (pid, sig) => {
        signals.push({ via: "kill", pid, sig });
        if (pid === 5040) return "eperm";
        return "gone";
      },
      passMs: 100,
      pollMs: 10,
      now: () => clockMs,
      sleep: async ms => {
        clockMs += ms;
      },
    });

    // Verify parent (5010) received SIGTERM strictly BEFORE child (5020), then 5010 got SIGKILL via pidfd,
    // then late child 5025 was caught and ended on pass 2 (returning early without waiting another full passMs!).
    const termPids = signals.filter(s => s.sig === "SIGTERM").map(s => s.pid);
    expect(termPids.indexOf(5010)).toBeLessThan(termPids.indexOf(5020));
    expect(signals.some(s => s.via === "pidfd" && s.pid === 5010 && s.sig === "SIGKILL")).toBe(true);
    expect(signals.some(s => s.via === "pidfd" && s.pid === 5025 && s.sig === "SIGTERM")).toBe(true);
    expect(signals.some(s => s.pid === 5025 && s.sig === "SIGKILL")).toBe(false);
    // Early-exit check: pass 1 waited passMs (100 ms) for stubborn 5010; pass 2 saw 5025 exit immediately
    // on SIGTERM and returned with 0 extra sleep (total elapsed strictly < 2 * passMs = 200 ms!).
    expect(clockMs - 1_000).toBeLessThan(200);
    // Reused PID 5030 was NEVER signalled!
    expect(signals.some(s => s.pid === 5030)).toBe(false);
    // EPERM 5040 was signalled once via fallback kill, NOT signalled again on pass 2, counted in stray, and logged once with sanitized basename + recordId (no OS PID!).
    expect(signals.filter(s => s.pid === 5040).length).toBe(1);
    expect(res.passes).toBe(2);
    expect(res.stray).toBe(1);
    expect(res.survivors.map(s => s.pid)).toEqual([5040]);
    expect(ml.errors).toEqual([`stray process survived tree end: record=${recId} name=stubbornpriv`]);
    expect(ml.errors[0]).not.toContain("5040");
    // Every opened pidfd was closed!
    expect(closedFds.length).toBe(nextFd - 100);

    // Direct safety check: invalid PID, selfPid, and ancestor PIDs are ALWAYS refused without calling killProcess or pidfd.
    const refusedCalls: number[] = [];
    for (const badPid of [-5010, 0, 1, 41, 42, MAX_PID + 1]) {
      const outcome = safeSignalTarget(
        { pid: badPid, startTime: "1000", name: "bad" },
        "SIGKILL",
        {
          selfPid: 42,
          ancestors: new Set([1, 41]),
          useFlavor17: false,
          readProcess: () => ({ pid: badPid, ppid: 1, startTime: "1000", name: "bad" }),
          pidfd: null,
          killProcess: p => {
            refusedCalls.push(p);
            return "signalled";
          },
        },
      );
      expect(outcome, String(badPid)).toBe("refused");
    }
    expect(refusedCalls).toEqual([]);
    expect(TREE_END_MS).toBe(3_000);
    follower.stop();
  });

  test("PT3: mid-wait PID reuse blocks SIGKILL, pidfd_send_signal -1 falls back cleanly, <=3 pass bound holds on 4-hop late spawners, and D-state bursts obey TREE_END_MS + MAX_STRAY_LOGS_PER_TREE", async () => {
    // 1. Mid-wait PID reuse before SIGKILL + pidfd_send_signal returning -1 fallback + closeFd cleanup.
    const ledger1 = openProcessLedger();
    let clock1 = 0;
    const rows1 = new Map<number, ProcessSnapshotRow>([
      [6000, { pid: 6000, ppid: process.pid, startTime: "1000", uniqueId: "600", parentUniqueId: "1", name: "bun" }],
      // 6010 ignores SIGTERM initially, then during the wait exits and PID 6010 is IMMEDIATELY recycled!
      [6010, { pid: 6010, ppid: 6000, startTime: "1010", uniqueId: "610", parentUniqueId: "600", name: "recycled-target" }],
      // 6020 has pidfdSendSignal return -1 -> must re-verify identity, fall back to killProcess, and close fd!
      [6020, { pid: 6020, ppid: 6000, startTime: "1020", uniqueId: "620", parentUniqueId: "600", name: "pidfd-fallback" }],
    ]);
    const follower1 = openTreeFollower({
      ledger: ledger1,
      os: { platform: "darwin", useFlavor17: true, readProcess: p => rows1.get(p) ?? null, snapshot: () => [...rows1.values()] },
      scheduleTimers: false,
    });
    const rec1 = ledger1.start({ kind: "flow", sources: [{ entry: "e", version: "1" }], file: "f.js", first: { kind: "run", id: "r1" }, started: 1 });
    follower1.track({ recordId: rec1, rootPid: 6000, folder: "/tmp/pt3-reuse" });
    follower1.lookNow(rec1);
    rows1.delete(6000);

    const sig1: Array<{ via: "pidfd" | "kill"; pid: number; sig: SignalName }> = [];
    let openedFds = 0;
    let closedFds = 0;
    const fdMap = new Map<number, number>();
    const res1 = await endProcessTree({
      recordId: rec1,
      tree: follower1,
      selfPid: 42,
      ancestors: new Set([1]),
      pidfd: {
        pidfdOpen(pid) {
          const fd = 200 + openedFds++;
          fdMap.set(fd, pid);
          return fd;
        },
        pidfdSendSignal(fd, sigNum) {
          const pid = fdMap.get(fd)!;
          const sig: SignalName = sigNum === 9 ? "SIGKILL" : "SIGTERM";
          if (pid === 6020) return -1; // Force fallback!
          sig1.push({ via: "pidfd", pid, sig });
          return 0;
        },
        closeFd(fd) {
          closedFds++;
          fdMap.delete(fd);
        },
      },
      killProcess: (pid, sig) => {
        sig1.push({ via: "kill", pid, sig });
        if (pid === 6020 && sig === "SIGKILL") rows1.delete(6020);
        return "signalled";
      },
      passMs: 60,
      pollMs: 15,
      now: () => clock1,
      sleep: async ms => {
        clock1 += ms;
        // Mid-wait: recycle PID 6010 with brand-new startTime/uniqueId BEFORE SIGKILL runs!
        if (clock1 >= 30 && rows1.get(6010)?.startTime === "1010") {
          rows1.set(6010, { pid: 6010, ppid: 1, startTime: "9999", uniqueId: "9999", parentUniqueId: "1", name: "unrelated" });
        }
      },
    });
    expect(sig1.some(s => s.pid === 6010 && s.sig === "SIGKILL")).toBe(false);
    expect(sig1.some(s => s.via === "kill" && s.pid === 6020 && s.sig === "SIGTERM")).toBe(true);
    expect(sig1.some(s => s.via === "kill" && s.pid === 6020 && s.sig === "SIGKILL")).toBe(true);
    expect(closedFds).toBe(openedFds);
    expect(res1.stray).toBe(0);
    follower1.stop();

    // 2. <= 3 pass bound on a 4-hop late-spawning chain (every pass kills hop N after it spawns hop N+1):
    //    pass 1 kills 7001 (spawns 7002), pass 2 kills 7002 (spawns 7003), pass 3 kills 7003 (spawns 7004).
    //    MUST stop strictly at 3 passes, never run pass 4, count confirmed-alive 7004 in stray, and log once without PID!
    const ml2 = memoryLog();
    const ledger2 = openProcessLedger();
    let clock2 = 0;
    const rows2 = new Map<number, ProcessSnapshotRow>([
      [7000, { pid: 7000, ppid: 42, startTime: "1000", name: "bun" }],
      [7001, { pid: 7001, ppid: 7000, startTime: "1001", name: "hop-1" }],
    ]);
    const follower2 = openTreeFollower({
      ledger: ledger2,
      selfPid: 42,
      isDirect: () => false,
      os: {
        platform: "linux",
        useFlavor17: false,
        readProcess: p => rows2.get(p) ?? null,
        snapshot: () => [...rows2.values()],
        attributeAdopted: (p, folders) => (p >= 7001 && p <= 7004 ? (folders.get("/tmp/pt3-hops") ?? null) : null),
      },
      scheduleTimers: false,
    });
    const rec2 = ledger2.start({ kind: "flow", sources: [{ entry: "e", version: "1" }], file: "f.js", first: { kind: "run", id: "r2" }, started: 1 });
    follower2.track({ recordId: rec2, rootPid: 7000, folder: "/tmp/pt3-hops" });
    follower2.lookNow(rec2);
    rows2.delete(7000);

    const signalledHops: number[] = [];
    const res2 = await endProcessTree({
      recordId: rec2,
      tree: follower2,
      log: ml2.log,
      selfPid: 42,
      ancestors: new Set([1]),
      pidfd: null,
      killProcess: (pid, sig) => {
        signalledHops.push(pid);
        if (sig === "SIGTERM" && pid < 7004) {
          // Models real Linux subreaper adoption: dying child spawns next hop inside the flow folder, then exits.
          rows2.set(pid + 1, {
            pid: pid + 1,
            ppid: 42,
            startTime: String(1000 + (pid - 7000) + 1),
            name: `hop-${pid - 7000 + 1}`,
          });
          rows2.delete(pid);
        }
        return "signalled";
      },
      passMs: 100,
      pollMs: 10,
      now: () => clock2,
      sleep: async ms => {
        clock2 += ms;
      },
    });
    expect(res2.passes).toBe(3);
    expect(signalledHops).toEqual([7001, 7002, 7003]);
    expect(signalledHops).not.toContain(7004);
    expect(res2.stray).toBe(1);
    expect(res2.survivors.map(s => s.pid)).toEqual([7004]);
    expect(ml2.errors).toEqual([`stray process survived tree end: record=${rec2} name=hop-4`]);
    expect(ml2.errors[0]).not.toContain("7004");
    follower2.stop();

    // 3. Burst of 40 unkillable D-state survivors: obeys TREE_END_MS budget, does NOT re-wait D-state
    //    survivors on passes 2 & 3 (only 1 pass!), and caps stray error logs at MAX_STRAY_LOGS_PER_TREE + 1 summary!
    const ml3 = memoryLog();
    const ledger3 = openProcessLedger();
    let clock3 = 0;
    const rows3 = new Map<number, ProcessSnapshotRow>([
      [8000, { pid: 8000, ppid: process.pid, startTime: "1000", name: "bun" }],
    ]);
    for (let i = 0; i < 40; i++) {
      rows3.set(8100 + i, { pid: 8100 + i, ppid: 8000, startTime: String(1001 + i), name: `dstate-${i}` });
    }
    const follower3 = openTreeFollower({
      ledger: ledger3,
      os: { platform: "linux", useFlavor17: false, readProcess: p => rows3.get(p) ?? null, snapshot: () => [...rows3.values()] },
      scheduleTimers: false,
    });
    const rec3 = ledger3.start({ kind: "flow", sources: [{ entry: "e", version: "1" }], file: "f.js", first: { kind: "run", id: "r3" }, started: 1 });
    follower3.track({ recordId: rec3, rootPid: 8000, folder: "/tmp/pt3-dstate" });
    follower3.lookNow(rec3);
    rows3.delete(8000);

    const res3 = await endProcessTree({
      recordId: rec3,
      tree: follower3,
      log: ml3.log,
      selfPid: 42,
      ancestors: new Set([1]),
      pidfd: null,
      killProcess: () => "signalled", // D-state: stays alive after SIGTERM & SIGKILL!
      passMs: 1_000,
      pollMs: 15,
      now: () => clock3,
      sleep: async ms => {
        clock3 += ms;
      },
    });
    // D-state survivors received SIGKILL in pass 1 -> NOT re-waited in passes 2 & 3!
    expect(res3.passes).toBe(1);
    expect(clock3).toBeLessThanOrEqual(TREE_END_MS);
    expect(res3.stray).toBe(40);
    expect(ml3.errors.length).toBe(MAX_STRAY_LOGS_PER_TREE + 1);
    expect(ml3.errors.at(-1)).toBe(`stray process log suppressed: record=${rec3} count=${40 - MAX_STRAY_LOGS_PER_TREE}`);
    follower3.stop();
  });

  test("PT3: live end-to-end openFlows ends stubborn detached (setsid) descendants on both F6 end and root self-exit (macOS and Linux)", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pt3-live-")));
    const pidEndFile = join(tmp, "detached-end.pid");
    const pidSelfFile = join(tmp, "detached-self.pid");
    let pidEnd = -1;
    let pidSelf = -1;

    // A flow that spawns a detached child ignoring SIGTERM (so F6's root group kill CANNOT touch it,
    // and PT3 must escalate SIGTERM -> 1 s -> SIGKILL!).
    const makeFlow = (pidFile: string, selfExit: boolean) =>
      new TextEncoder().encode(`
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const stubborn = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], { stdio: "ignore", detached: true });
stubborn.unref();
writeFileSync(${JSON.stringify(pidFile + ".tmp")}, String(stubborn.pid));
renameSync(${JSON.stringify(pidFile + ".tmp")}, ${JSON.stringify(pidFile)});
export default class Engine {
  flow(name) {
    return {
      run: async () => {
        if (${selfExit ? "true" : "false"} && name === "bye") {
          setTimeout(() => process.exit(0), 30);
          await new Promise(() => {});
        }
        return { pid: stubborn.pid };
      },
    };
  }
}
`);

    const bundles = new Map<string, Uint8Array>([
      ["d-end", makeFlow(pidEndFile, false)],
      ["d-self", makeFlow(pidSelfFile, true)],
    ]);
    const unpacked = {
      async of(digest: string) {
        const bytes = bundles.get(digest)!;
        return {
          files: new Map([["flow.js", { path: "flow.js", size: bytes.byteLength }]]),
          part: () => bytes,
        };
      },
      drop() {},
    } as unknown as Unpacked;

    const ledger = openProcessLedger();
    const follower = openTreeFollower({ ledger, scheduleTimers: true });
    const reaper = openLinuxReaper({
      throttleMs: 10,
      isTrackedDescendant: pid => follower.isTrackedDescendant(pid),
    });
    const flows = openFlows({
      most: 2,
      readyMs: 5_000,
      graceMs: 300,
      seconds: 5,
      folder: tmp,
      unpacked,
      still: () => true,
      now: () => Date.now(),
      ledger,
      tree: follower,
      onProcessExited: () => reaper.trigger(),
    });
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const readPid = (file: string): number => {
      if (!existsSync(file)) return -1;
      const p = Number(readFileSync(file, "utf8").trim());
      return isValidPid(p) ? p : -1;
    };
    const call = (flow: string, id: string) => ({
      flow,
      params: {},
      request: { method: "POST", path: [], query: {} },
      run: { id, key: "k", leg: 1, again: 0 },
      ends: Date.now() + 60_000,
    });

    try {
      if (process.platform === "linux") {
        // Verify Linux pidfd binding works cleanly in this container!
        expect(bindLinuxPidfd("linux")).not.toBeNull();
      }

      // Case 1: Normal Atom stop (`why === "stopping"`) kills stubborn detached descendant via PT3!
      const r1 = await flows.run(
        { digest: "d-end", file: "flow.js", scope: "@a", entry: "e1", version: "1.0.0", still: () => true },
        call("ping", "r1"),
      );
      expect(r1.kind).toBe("value");
      pidEnd = readPid(pidEndFile);
      expect(isValidPid(pidEnd)).toBe(true);
      expect(alive(pidEnd)).toBe(true);
      // Let follower discover the detached child before stopping.
      const rec1 = ledger.active()[0]!;
      follower.lookNow(rec1.id);
      expect(follower.descendantsOf(rec1.id).some(d => d.pid === pidEnd)).toBe(true);

      // Case 2: Root self-exit (`why === "self"`) ALSO sweeps and kills its stubborn detached descendant!
      const r2 = await flows.run(
        { digest: "d-self", file: "flow.js", scope: "@a", entry: "e2", version: "1.0.0", still: () => true },
        call("bye", "r2"),
      );
      expect(r2).toEqual({ kind: "failed" });
      pidSelf = readPid(pidSelfFile);
      expect(isValidPid(pidSelf)).toBe(true);

      // Stop flows (waits for BOTH the stopping flow AND the self-exited flow's PT3 cleanup!).
      await flows.stop();
      // Poll briefly for async OS reaping (`launchd` on macOS / loaded Linux CI) while sweeping.
      const reapDeadline = performance.now() + 3_000;
      while (performance.now() < reapDeadline && (alive(pidEnd) || alive(pidSelf))) {
        reaper.sweep({ force: true });
        await Bun.sleep(15);
      }

      expect(alive(pidEnd)).toBe(false);
      expect(alive(pidSelf)).toBe(false);
      expect(ledger.active()).toEqual([]);
      expect(follower.activeTimerCount()).toBe(0);
      const ended1 = ledger.get(rec1.id);
      expect(ended1?.why).toBe("stopping");
      expect(ended1?.stray).toBe(0);
      const endedSelf = ledger.ended().find(r => r.why === "self");
      expect(endedSelf).toBeDefined();
      expect(endedSelf?.stray).toBe(0);
    } finally {
      await flows.stop();
      follower.stop();
      for (const f of [pidEndFile, pidSelfFile]) {
        const p = readPid(f);
        if (isValidPid(p)) {
          try {
            process.kill(p, "SIGKILL");
          } catch {}
        }
      }
      reaper.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 25_000);
});

// PT13: one door for starting a process in Atom, and its static guard.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
import { directChildPids, isDirectChild, isValidPid, MAX_PID, spawn, spawnSync } from "../process/spawn";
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

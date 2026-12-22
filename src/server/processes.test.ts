// PT13: one door for starting a process in Atom, and its static guard.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { directChildPids, isDirectChild, isValidPid, MAX_PID, spawn, spawnSync } from "../process/spawn";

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

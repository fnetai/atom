// P3 determinism & platform hygiene guards: prevents reintroducing flaky sleeps,
// locale-dependent test assertions, uncached Swift helper builds, hard-coded file counts,
// or Docker anonymous volume leaks across macOS and Linux runs.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { compileNotifyHelperCached } from "../release/build-macos-bundle";
import { parseLaunchServicesBundlePaths } from "../macos/clean-launchservices";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function walkFiles(dir: string, predicate: (rel: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else {
      const rel = relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (predicate(rel)) out.push(rel);
    }
  }
  return out.sort();
}

describe("P3 determinism and hygiene guards", () => {
  test("Chrome shell tests have no unmarked blind Bun.sleep calls", () => {
    const shellTests = walkFiles(join(REPO_ROOT, "src/server"), rel => /^src\/server\/shell-.*\.test\.ts$/.test(rel));
    expect(shellTests.length).toBeGreaterThan(0);

    const unmarked: string[] = [];
    for (const rel of shellTests) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      let waitForLine = -100;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (/^(?:export\s+)?(?:async\s+)?function\s+waitFor\b/.test(trimmed)) {
          waitForLine = i;
        }
        if (trimmed.startsWith("//")) continue;
        if (!line.includes("Bun.sleep(")) continue;
        // Polling helpers (`function waitFor`) sleep inside their short retry loop.
        if (i - waitForLine <= 15 && lines.slice(waitForLine, i + 1).some(l => l.includes("deadline"))) continue;
        // Require explicit `// timer-wait: <reason>` on the same line or immediately preceding non-blank line.
        let prev = "";
        for (let j = i - 1; j >= 0; j--) {
          const candidate = lines[j]!.trim();
          if (candidate !== "") {
            prev = candidate;
            break;
          }
        }
        if (/\/\/\s*timer-wait:\s*\S/.test(line) || /\/\/\s*timer-wait:\s*\S/.test(prev)) continue;
        unmarked.push(`${rel}:${i + 1}: ${trimmed}`);
      }
    }
    expect(unmarked).toEqual([]);
  });

  test("test files avoid OS-locale-dependent toLocale* or Intl.*Format(undefined) assertions", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    expect(testFiles.length).toBeGreaterThan(0);

    const localePattern = /\.\s*toLocale(?:Date|Time)?String\s*\(|new\s+Intl\.(?:DateTime|RelativeTime)Format\s*\(\s*undefined\b/;
    const offenders: string[] = [];
    for (const rel of testFiles) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed.startsWith("//")) continue;
        if (localePattern.test(lines[i]!)) {
          offenders.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("test files use compileNotifyHelperCached instead of direct compileNotifyHelper", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];

    const offenders: string[] = [];
    for (const rel of testFiles) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed.startsWith("//")) continue;
        if (/\bcompileNotifyHelper\s*\(/.test(lines[i]!)) {
          offenders.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("chrome.test.ts discovers Chrome shell tests dynamically without a hard-coded count", () => {
    const src = readFileSync(join(REPO_ROOT, "src/server/testing/chrome.test.ts"), "utf8");
    expect(src).not.toMatch(/files\.length\)\.toBe\(\s*\d+\s*\)/);
  });

  test("Postgres test containers in scripts/ and oracle/ use tmpfs, com.avioos.test=1 label, and docker rm -fv", () => {
    const files = [
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => (rel.endsWith(".ts") || rel.endsWith(".sh")) && !rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "oracle"), rel => rel.endsWith(".sh") || rel.endsWith(".ts")),
    ];

    const pgFiles = files.filter(rel => /\bpostgres:\d/.test(readFileSync(join(REPO_ROOT, rel), "utf8")));
    expect(pgFiles.length).toBeGreaterThan(0);

    for (const rel of pgFiles) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect({ file: rel, hasTmpfs: text.includes("/var/lib/postgresql/data") && text.includes("--tmpfs") }).toEqual({
        file: rel,
        hasTmpfs: true,
      });
      expect({
        file: rel,
        hasTestLabel: text.includes("com.avioos.test=1"),
      }).toEqual({
        file: rel,
        hasTestLabel: true,
      });
    }

    const badDockerRm: string[] = [];
    for (const rel of files) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim().startsWith("//") || line.trim().startsWith("#")) continue;
        if (/docker\s+rm\s+(?:-f(?!v)\b|--force\b)/.test(line)) {
          badDockerRm.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
      if (/["']rm["']\s*,\s*(?:\r?\n\s*)?["'](?:-f|--force)["']/.test(text)) {
        badDockerRm.push(`${rel}: TS docker rm uses -f/--force without -v`);
      }
    }
    expect(badDockerRm).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin")("compileNotifyHelperCached reuses hash-keyed binary, invalidates on source change, and rejects unsafe cacheDir", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "avioos-notify-cache-test-"));
    try {
      const cacheDir = join(sandbox, "cache");
      const first = compileNotifyHelperCached({ cacheDir });
      expect(existsSync(first)).toBe(true);
      const firstIno = statSync(first).ino;

      const second = compileNotifyHelperCached({ cacheDir });
      expect(second).toBe(first);
      expect(statSync(second).ino).toBe(firstIno);

      // Modifying source bytes produces a distinct hash-keyed cache entry.
      const altSource = join(sandbox, "alt.swift");
      const origSource = readFileSync(join(REPO_ROOT, "packaging/macos/notify/main.swift"), "utf8");
      writeFileSync(altSource, `${origSource}\n// p3-cache-invalidation-test\n`);
      const third = compileNotifyHelperCached({ sourcePath: altSource, cacheDir });
      expect(third).not.toBe(first);
      expect(existsSync(third)).toBe(true);

      // Rejects symlinked (both dangling and live) or world/group-accessible cache directories.
      const realDir = join(sandbox, "real");
      const symDir = join(sandbox, "sym");
      symlinkSync(realDir, symDir);
      expect(() => compileNotifyHelperCached({ cacheDir: symDir })).toThrow("Unsafe notify helper cache directory");
      compileNotifyHelperCached({ cacheDir: realDir });
      expect(() => compileNotifyHelperCached({ cacheDir: symDir })).toThrow("Unsafe notify helper cache directory");

      const looseDir = join(sandbox, "loose");
      compileNotifyHelperCached({ cacheDir: looseDir });
      chmodSync(looseDir, 0o755);
      expect(() => compileNotifyHelperCached({ cacheDir: looseDir })).toThrow("Unsafe notify helper cache directory");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60_000);

  test("#188: tests never pollute macOS LaunchServices with production com.avioos.avioos* registrations", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      if (/\bassembleMacBundle\s*\(/.test(text) && !text.includes("unregisterTestBundlesUnder(")) {
        offenders.push(`${rel}: calls assembleMacBundle() without unregisterTestBundlesUnder() cleanup`);
      }
      if (text.includes("install.sh") && /Bun\.spawn(?:Sync)?\s*\(\s*\[\s*["']sh["']/.test(text) && !text.includes("AVIOOS_LSREGISTER")) {
        offenders.push(`${rel}: executes install.sh without injecting AVIOOS_LSREGISTER`);
      }
    }
    expect(offenders).toEqual([]);

    // Verify maintainer LaunchServices dump parser extracts only com.avioos.avioos* bundle blocks,
    // strips hex flags, and ignores non-bundle blocks or non-absolute/control-char paths.
    const sampleDump = [
      "--------------------------------------------------------------------------------",
      "bundle id:              1234",
      "path:                   /tmp/av-rel-abc/clean-apps/avioos.app (0x10)",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1235",
      "path:                   /Users/alice/Applications/avioos.app/Contents/Helpers/avioos-notify.app (0x11)",
      "identifier:             com.avioos.avioos.notify",
      "--------------------------------------------------------------------------------",
      "claim id:               9999",
      "path:                   /tmp/not-a-bundle/avioos.app",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1238",
      "path:                   relative/avioos.app",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1236",
      "path:                   /Applications/Safari.app",
      "identifier:             com.apple.Safari",
      "--------------------------------------------------------------------------------",
      "bundle id:              1237",
      "path:                   /tmp/av-rel-abc/clean-apps/avioos.app (0x10)",
      "identifier:             com.avioos.avioos",
    ].join("\n");
    expect(parseLaunchServicesBundlePaths(sampleDump)).toEqual([
      { bundleId: "com.avioos.avioos", path: "/tmp/av-rel-abc/clean-apps/avioos.app" },
      { bundleId: "com.avioos.avioos.notify", path: "/Users/alice/Applications/avioos.app/Contents/Helpers/avioos-notify.app" },
    ]);
  });
});

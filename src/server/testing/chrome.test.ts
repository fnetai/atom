// RT1, UX8: verifies Chrome discovery and CI guards across fast and full test tiers.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromeOf, isFastTier, openChrome, requireChromeInCi, START_PATIENCE } from "./chrome";

const SERVER_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(import.meta.dir, "../../..");

function chromeShellTestFiles(): string[] {
  return readdirSync(SERVER_DIR)
    .filter(name => /^shell-.*\.test\.ts$/.test(name))
    .filter(name => readFileSync(join(SERVER_DIR, name), "utf8").includes("chromeOf"))
    .sort();
}

describe("RT1, UX8: src/server/testing/chrome.ts", () => {
  test("chromeOf returns null in the fast tier even when CHROME_BIN points to an existing file", () => {
    expect(isFastTier({ ATOM_TEST_TIER: "fast" })).toBe(true);
    expect(isFastTier({ ATOM_TEST_TIER: "full" })).toBe(false);
    expect(isFastTier({})).toBe(false);

    // process.execPath is guaranteed to exist on disk.
    expect(chromeOf({ ATOM_TEST_TIER: "fast", CHROME_BIN: process.execPath })).toBeNull();
    expect(chromeOf({ ATOM_TEST_TIER: "full", CHROME_BIN: process.execPath })).toBe(process.execPath);
    expect(chromeOf({ CHROME_BIN: process.execPath })).toBe(process.execPath);
  });

  test("requireChromeInCi throws only in CI full tier, never in fast tier or local runs", () => {
    expect(() => requireChromeInCi(null, "missing chrome", { CI: "true", ATOM_TEST_TIER: "fast" })).not.toThrow();
    expect(() => requireChromeInCi(null, "missing chrome", { ATOM_TEST_TIER: "full" })).not.toThrow();
    expect(() => requireChromeInCi(null, "missing chrome", {})).not.toThrow();
    expect(() => requireChromeInCi("/usr/bin/chrome", "missing chrome", { CI: "true", ATOM_TEST_TIER: "full" })).not.toThrow();

    expect(() => requireChromeInCi(null, "missing chrome", { CI: "true", ATOM_TEST_TIER: "full" })).toThrow("missing chrome");
    expect(() => requireChromeInCi(null, "missing chrome", { CI: "true" })).toThrow("missing chrome");
  });

  test("the port Chrome says is taken, also where its file never comes; one that ends says why; what opens Chrome gives it the time", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-fake-chrome-"));
    try {
      const fake = (name: string, does: string) => {
        const path = join(folder, name);
        writeFileSync(path, `#!/bin/sh\n${does}\n`, { mode: 0o755 });
        return path;
      };
      // Answers as Chrome's own list of pages does, with none: so far it only comes with the port that was said.
      const pages = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json([]) });
      try {
        const said = `echo "DevTools listening on ws://127.0.0.1:${pages.port}/devtools/browser/one" >&2; exec sleep 30`;
        await expect(openChrome(fake("says", said))).rejects.toThrow("Chrome has no page");
      } finally {
        await pages.stop(true);
      }
      await expect(openChrome(fake("ends", 'echo "no display" >&2; exit 3'))).rejects.toThrow("Chrome did not start (it ended with 3): no display");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    // Each beginning (or test) that opens a Chrome has longer than Chrome may take to start.
    for (const name of readdirSync(SERVER_DIR).filter(name => name.endsWith(".test.ts"))) {
      const lines = readFileSync(join(SERVER_DIR, name), "utf8").split("\n");
      lines.forEach((line, at) => {
        if (!line.includes("await openChrome(")) return;
        const depth = /^ */.exec(line)![0].length - 2;
        const limit = lines.slice(at).find(after => new RegExp(`^ {${depth}}\\}(, [\\d_]+)?\\);$`).test(after)) ?? "";
        expect([name, Number(/[\d_]+/.exec(limit)?.[0].replaceAll("_", "") ?? 5000) > START_PATIENCE]).toEqual([name, true]);
      });
    }
  });

  test("every Chrome shell test file guards CI throws through requireChromeInCi", () => {
    const files = chromeShellTestFiles();
    const importingChrome = readdirSync(SERVER_DIR)
      .filter(name => /^shell-.*\.test\.ts$/.test(name))
      .filter(name => readFileSync(join(SERVER_DIR, name), "utf8").includes("./testing/chrome"))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    expect(files).toEqual(importingChrome);
    for (const file of files) {
      const content = readFileSync(join(SERVER_DIR, file), "utf8");
      expect(content).toContain("requireChromeInCi(");
      expect(content).not.toMatch(/if\s*\(\s*chrome\s*===\s*null\s*&&\s*process\.env\.CI\s*\)\s*throw/);
    }
  });

  test("all Chrome shell test files skip cleanly in CI fast tier without opening Chrome or throwing", () => {
    const files = chromeShellTestFiles().map(f => join("src/server", f));
    const ran = Bun.spawnSync(["bun", "test", ...files], {
      cwd: REPO_ROOT,
      env: { ...process.env, CI: "true", ATOM_TEST_TIER: "fast", CHROME_BIN: "/nonexistent/chrome" },
      stdout: "pipe",
      stderr: "pipe",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (ran.exitCode !== 0) {
      throw new Error(`Fast-tier Chrome skip failed:\n${ran.stderr.toString("utf8")}\n${ran.stdout.toString("utf8")}`);
    }
    expect(ran.exitCode).toBe(0);
  });
});

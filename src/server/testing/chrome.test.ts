// RT1, UX8: verifies Chrome discovery and CI guards across fast and full test tiers.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromeOf, isFastTier, requireChromeInCi } from "./chrome";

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

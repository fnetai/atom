// Tests for `installShellGlobals`: unconditional install (even over an own `undefined` property),
// override support, and idempotent descriptor restoration that deletes absent keys.

import { describe, expect, test } from "bun:test";
import { installShellGlobals, installShellPage } from "./shell-globals";

const KEYS = ["window", "document", "localStorage", "getComputedStyle"] as const;

describe("src/server/testing/shell-globals.ts", () => {
  test("installs all four globals and deletes absent keys on restore", () => {
    const before = new Map(KEYS.map(key => [key, key in globalThis]));
    const restore = installShellGlobals();
    try {
      for (const key of KEYS) expect(key in globalThis).toBe(true);
      const win = (globalThis as unknown as { window: { matchMedia: (q: string) => { matches: boolean } } }).window;
      expect(win.matchMedia("print").matches).toBe(false);
    } finally {
      restore();
    }
    for (const key of KEYS) expect(key in globalThis).toBe(before.get(key)!);
    expect("window" in globalThis).toBe(false);
    // Second call is a safe no-op.
    restore();
    expect("window" in globalThis).toBe(false);
  });

  test("replaces an existing own undefined property instead of skipping install", () => {
    const outerRestore = installShellGlobals({ window: undefined });
    try {
      expect("window" in globalThis).toBe(true);
      expect((globalThis as { window?: unknown }).window).toBeUndefined();
      const innerRestore = installShellGlobals();
      try {
        const win = (globalThis as unknown as { window: { matchMedia: (q: string) => { matches: boolean } } }).window;
        expect(win.matchMedia("print").matches).toBe(false);
      } finally {
        innerRestore();
      }
      expect("window" in globalThis).toBe(true);
      expect((globalThis as { window?: unknown }).window).toBeUndefined();
    } finally {
      outerRestore();
    }
    expect("window" in globalThis).toBe(false);
  });

  test("installs custom overrides and restores absent keys cleanly", () => {
    const fakeDoc = { marker: "custom-doc" };
    const fakeWin = { innerHeight: 800, visualViewport: null };
    const restore = installShellGlobals({ document: fakeDoc, window: fakeWin });
    try {
      expect((globalThis as unknown as { document: unknown }).document).toBe(fakeDoc);
      expect((globalThis as unknown as { window: unknown }).window).toBe(fakeWin);
    } finally {
      restore();
    }
    expect("document" in globalThis).toBe(false);
    expect("window" in globalThis).toBe(false);
  });

  test("RT6: a second page in the same run without its own modules says how to run the files", () => {
    const mark = Symbol.for("avioos.test.shell-page");
    const target = globalThis as Record<symbol, unknown>;
    const was = target[mark];
    delete target[mark];
    const restore = installShellPage();
    try {
      expect(() => installShellPage()).toThrow("bun run test");
    } finally {
      restore();
      if (was === undefined) delete target[mark];
      else target[mark] = was;
    }
    expect("window" in globalThis).toBe(false);
  });
});

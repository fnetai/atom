// A56 (who-is-asking.md): the systems Atom runs on, Linux and macOS 26 (Tahoe) or later on Apple silicon;
// on an Intel Mac or older macOS Atom does not start, and says why. The tests are run on a system Atom runs on.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkMinOsForTarget,
  compareOsVersions,
  currentMacOSVersion,
  darwinKernelToMacOSVersion,
  MIN_MACOS_VERSION,
  parseSystemVersionPlist,
  systemRefusal,
} from "./system";

const folder = mkdtempSync(join(tmpdir(), "atom-system-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the systems Atom runs on (A56)", () => {
  test("A56 macOS 26 (Darwin 25) or later on Apple silicon, and Linux; Intel Macs and older macOS are refused, saying why", () => {
    expect(systemRefusal("darwin", "25.0.0", "arm64")).toBeNull();
    expect(systemRefusal("darwin", "27.3.0", "arm64")).toBeNull();
    expect(systemRefusal("linux", "6.8.0-1017-azure", "x64")).toBeNull();
    expect(systemRefusal("linux", "6.8.0-1017-azure", "arm64")).toBeNull();
    expect(systemRefusal("win32", "10.0.26100", "x64")).toBe("Atom runs on Linux, and on macOS 26 (Tahoe) or later on Apple silicon; this is win32");
    expect(systemRefusal("freebsd", "14.1", "x64")).toContain("Linux");
    expect(systemRefusal("darwin", "25.0.0", "x64")).toBe("avioos runs on Macs with Apple silicon.");
    expect(systemRefusal("darwin", "27.3.0", "x64")).toBe("avioos runs on Macs with Apple silicon.");
    expect(systemRefusal("darwin", "24.6.0", "arm64")).toBe("avioos needs macOS 26 or later.");
    expect(systemRefusal("darwin", "23.6.0", "arm64")).toBe("avioos needs macOS 26 or later.");
    expect(systemRefusal("darwin", "not a version", "arm64")).toBe("avioos needs macOS 26 or later.");
    // the tests are run on a system Atom runs on: elsewhere they fail here, by intent
    expect(systemRefusal()).toBeNull();
  });

  test("A56 started on an older macOS or Intel Mac, Atom stops before anything, with system.unsupported", () => {
    // What the process is told it runs on, before Atom's own code: macOS 15 (Darwin 24) on Apple silicon.
    const preloadOld = join(folder, "macos-15.ts");
    writeFileSync(
      preloadOld,
      'import os from "node:os";\nObject.defineProperty(process, "platform", { value: "darwin" });\nObject.defineProperty(process, "arch", { value: "arm64" });\nos.release = () => "24.6.0";\n',
    );
    const storeOld = join(folder, "never-old.sqlite");
    const ranOld = Bun.spawnSync([process.execPath, "--preload", preloadOld, join(import.meta.dir, "main.ts")], {
      env: { PATH: process.env.PATH ?? "", AVIOOS_STORE: storeOld, AVIOOS_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ranOld.exitCode).toBe(1);
    expect(ranOld.stderr.toString().trim()).toBe("avioos: system.unsupported: avioos needs macOS 26 or later.");
    expect(ranOld.stdout.toString()).toBe("");
    expect(Bun.file(storeOld).size).toBe(0);

    // Intel Mac on macOS 26 (Darwin 25) is also refused before opening the store.
    const preloadIntel = join(folder, "macos-intel.ts");
    writeFileSync(
      preloadIntel,
      'import os from "node:os";\nObject.defineProperty(process, "platform", { value: "darwin" });\nObject.defineProperty(process, "arch", { value: "x64" });\nos.release = () => "25.0.0";\n',
    );
    const storeIntel = join(folder, "never-intel.sqlite");
    const ranIntel = Bun.spawnSync([process.execPath, "--preload", preloadIntel, join(import.meta.dir, "main.ts")], {
      env: { PATH: process.env.PATH ?? "", AVIOOS_STORE: storeIntel, AVIOOS_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ranIntel.exitCode).toBe(1);
    expect(ranIntel.stderr.toString().trim()).toBe("avioos: system.unsupported: avioos runs on Macs with Apple silicon.");
    expect(ranIntel.stdout.toString()).toBe("");
    expect(Bun.file(storeIntel).size).toBe(0);
  });

  test("A56, DI6 macOS version detection reads SystemVersion.plist first, falls back to Darwin kernel, and enforces min_os", () => {
    expect(MIN_MACOS_VERSION).toBe("26.0");

    // 1. Plain XML plist parsing (including macOS 27.3 and macOS 15.4.1).
    const plist27 = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n<key>ProductName</key><string>macOS</string>\n<key>ProductVersion</key>\n<string>27.3</string>\n</dict></plist>\n`;
    const plist15 = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n<key>ProductVersion</key><string>15.4.1</string>\n</dict></plist>\n`;
    expect(parseSystemVersionPlist(plist27)).toBe("27.3");
    expect(parseSystemVersionPlist(plist15)).toBe("15.4.1");
    expect(parseSystemVersionPlist("<plist><dict></dict></plist>")).toBeNull();

    const plistFile27 = join(folder, "SystemVersion-27.plist");
    const plistFile15 = join(folder, "SystemVersion-15.plist");
    writeFileSync(plistFile27, plist27);
    writeFileSync(plistFile15, plist15);

    // Plist takes precedence over kernel fallback.
    expect(currentMacOSVersion({ plistPath: plistFile27, kernel: "24.6.0" })).toBe("27.3");
    expect(currentMacOSVersion({ plistPath: plistFile15, kernel: "25.0.0" })).toBe("15.4.1");

    // 2. Fallback when SystemVersion.plist cannot be read: Darwin 24 -> 15, Darwin 25 -> 26, Darwin >= 27 -> major.
    const missingPlist = join(folder, "does-not-exist.plist");
    expect(darwinKernelToMacOSVersion("24.6.0")).toBe("15.6");
    expect(darwinKernelToMacOSVersion("25.0.0")).toBe("26.0");
    expect(darwinKernelToMacOSVersion("26.3.0")).toBe("26.3");
    expect(darwinKernelToMacOSVersion("27.3.0")).toBe("27.3");
    expect(darwinKernelToMacOSVersion("not-a-kernel")).toBeNull();
    expect(currentMacOSVersion({ plistPath: missingPlist, kernel: "24.6.0" })).toBe("15.6");
    expect(currentMacOSVersion({ plistPath: missingPlist, kernel: "25.0.0" })).toBe("26.0");
    expect(currentMacOSVersion({ plistPath: missingPlist, kernel: "27.3.0" })).toBe("27.3");

    // 3. Version comparisons and checkMinOsForTarget.
    expect(compareOsVersions("27.3", "26.0")).toBeGreaterThan(0);
    expect(compareOsVersions("26.0", "26.0")).toBe(0);
    expect(compareOsVersions("15.4.1", "26.0")).toBeLessThan(0);

    expect(
      checkMinOsForTarget({
        platform: "darwin",
        target: "darwin-arm64",
        minOs: "26.0",
        plistPath: plistFile27,
        nextVersion: "0.2.0",
        currentVersion: "0.1.0",
      }),
    ).toEqual({ ok: true });

    expect(
      checkMinOsForTarget({
        platform: "darwin",
        target: "darwin-arm64",
        minOs: "26.0",
        plistPath: plistFile15,
        nextVersion: "0.2.0",
        currentVersion: "0.1.0",
      }),
    ).toEqual({
      ok: false,
      notice: "system.too_old",
      message: "avioos 0.2.0 needs macOS 26 or later. This Mac has macOS 15.4.1, so avioos stays at 0.1.0.",
    });

    // Kernel fallback path (missing plist, Darwin 24.6.0 -> macOS 15.6).
    expect(
      checkMinOsForTarget({
        platform: "darwin",
        target: "darwin-arm64",
        minOs: "26.0",
        plistPath: missingPlist,
        kernel: "24.6.0",
        nextVersion: "0.2.0",
        currentVersion: "0.1.0",
      }),
    ).toEqual({
      ok: false,
      notice: "system.too_old",
      message: "avioos 0.2.0 needs macOS 26 or later. This Mac has macOS 15.6, so avioos stays at 0.1.0.",
    });
  });
});

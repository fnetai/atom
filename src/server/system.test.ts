// A56 (who-is-asking.md): the systems Atom runs on, Linux and macOS 15 or later; on an older
// macOS Atom does not start, and says why. The tests are run on a system Atom runs on.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemRefusal } from "./system";

const folder = mkdtempSync(join(tmpdir(), "atom-system-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the systems Atom runs on (A56)", () => {
  test("A56 macOS 15 (Darwin 24) or later, and Linux; an older macOS is refused, saying why", () => {
    expect(systemRefusal("darwin", "24.0.0")).toBeNull();
    expect(systemRefusal("darwin", "27.2.0")).toBeNull();
    expect(systemRefusal("linux", "6.8.0-1017-azure")).toBeNull();
    expect(systemRefusal("win32", "10.0.26100")).toBe("Atom runs on Linux, and on macOS 15 (Sequoia) or later; this is win32");
    expect(systemRefusal("freebsd", "14.1")).toContain("Linux");
    expect(systemRefusal("darwin", "23.6.0")).toBe("Atom runs on macOS 15 (Sequoia) or later; this is Darwin 23.6.0");
    expect(systemRefusal("darwin", "22.1.0")).toContain("macOS 15");
    expect(systemRefusal("darwin", "not a version")).toContain("macOS 15");
    // the tests are run on a system Atom runs on: elsewhere they fail here, by intent
    expect(systemRefusal()).toBeNull();
  });

  test("A56 started on an older macOS, Atom stops before anything, with system.unsupported", () => {
    // What the process is told it runs on, before Atom's own code: macOS 14.
    const preload = join(folder, "macos-14.ts");
    writeFileSync(preload, 'import os from "node:os";\nObject.defineProperty(process, "platform", { value: "darwin" });\nos.release = () => "23.6.0";\n');
    const store = join(folder, "never.sqlite");
    const ran = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "main.ts")], {
      env: { PATH: process.env.PATH ?? "", AVIOOS_STORE: store, AVIOOS_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr.toString().trim()).toBe("avioos: system.unsupported: Atom runs on macOS 15 (Sequoia) or later; this is Darwin 23.6.0");
    expect(ran.stdout.toString()).toBe("");
    expect(Bun.file(store).size).toBe(0);
  });
});

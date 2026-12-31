// RT1, UX8: verifies Chrome discovery and CI guards across fast and full test tiers.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readSuiteDefaultTimeoutMs } from "../../../scripts/preflight/lib";
import { assertAllowedSend, chromeOf, clickWhen, expectFocus, goOffline, isFastTier, openChrome, parseCpuRate, patienceAt, requireChromeInCi, START_PATIENCE, terminateChromeProcess, typeInFrame, typeInPage, within, type Page } from "./chrome";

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

  test("assertAllowedSend refuses Emulation.setTouchEmulationEnabled on finePointer pages", () => {
    expect(() => assertAllowedSend(true, "Emulation.setTouchEmulationEnabled")).toThrow("open a separate page");
    expect(() => assertAllowedSend(false, "Emulation.setTouchEmulationEnabled")).not.toThrow();
    expect(() => assertAllowedSend(true, "Emulation.setEmulatedMedia")).not.toThrow();
  });

  test("openChrome({ finePointer: true }).send refuses Emulation.setTouchEmulationEnabled", async () => {
    const chrome = chromeOf();
    requireChromeInCi(chrome, "chrome.test.ts: CI has no Chrome to verify finePointer guard");
    if (chrome === null) return;
    const page = await openChrome(chrome, { finePointer: true });
    try {
      await expect(page.send("Emulation.setTouchEmulationEnabled", { enabled: false })).rejects.toThrow("open a separate page");
    } finally {
      await page.close();
    }
  }, 60_000);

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
      await expect(openChrome(fake("ends", 'echo "no display" >&2; exit 3'))).rejects.toThrow(/^Chrome did not start \(it ended with 3; it first spoke after \d+\.\d s\): no display$/);
      await expect(openChrome(fake("mute", "exec sleep 30"), { startPatience: 300 })).rejects.toThrow(
        /^Chrome did not start after 2 attempts \(attempt 1: no port in \d+\.\d s, it said nothing; attempt 2: no port in \d+\.\d s, it said nothing\): $/,
      );
      const began = performance.now();
      await expect(openChrome(fake("deaf", "trap '' TERM; sleep 30 & echo deaf >&2; wait; sleep 30"), { startPatience: 300 })).rejects.toThrow("deaf");
      expect(performance.now() - began).toBeLessThan(15_000);
      const argsFile = join(folder, "argv.txt");
      await expect(openChrome(fake("argv", `printf '%s\\n' "$@" > "${argsFile}"; echo "bye" >&2; exit 3`))).rejects.toThrow("bye");
      const argv = readFileSync(argsFile, "utf8").split("\n");
      expect(argv).toEqual(expect.arrayContaining(["--disable-background-networking", "--disable-component-update", "--disable-default-apps"]));
      if (process.platform === "darwin") expect(argv).toEqual(expect.arrayContaining(["--use-mock-keychain", "--disable-features=MacAppCodeSignClone"]));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    // Each beginning (or test) that opens a Chrome has longer than Chrome may take to start.
    const defaultTimeoutMs = readSuiteDefaultTimeoutMs(REPO_ROOT);
    for (const name of readdirSync(SERVER_DIR).filter(name => name.endsWith(".test.ts"))) {
      const lines = readFileSync(join(SERVER_DIR, name), "utf8").split("\n");
      lines.forEach((line, at) => {
        if (!line.includes("await openChrome(")) return;
        const depth = /^ */.exec(line)![0].length - 2;
        const limit = lines.slice(at).find(after => new RegExp(`^ {${depth}}\\}(, [\\d_]+)?\\);$`).test(after)) ?? "";
        expect([name, Number(/[\d_]+/.exec(limit)?.[0].replaceAll("_", "") ?? defaultTimeoutMs) > START_PATIENCE]).toEqual([name, true]);
      });
    }
  }, 30_000);

  test("a Chrome that is ended leaves neither its profile nor the folder of its socket, and touches no other folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-fake-lock-"));
    try {
      const end = async (socketFolder: string) => {
        const profile = join(folder, "profile");
        mkdirSync(profile);
        mkdirSync(join(folder, socketFolder));
        symlinkSync(join(folder, socketFolder, "SingletonSocket"), join(profile, "SingletonSocket"));
        await terminateChromeProcess(Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "pipe" }), profile, "here");
        return { profile: existsSync(profile), socketFolder: existsSync(join(folder, socketFolder)) };
      };
      expect(await end("com.google.Chrome.a1B2c3")).toEqual({ profile: false, socketFolder: false });
      expect(await end("org.chromium.Chromium.a1B2c3")).toEqual({ profile: false, socketFolder: false });
      expect(await end("com.google.Chrome")).toEqual({ profile: false, socketFolder: true });
    } finally {
      rmSync(folder, { recursive: true, force: true });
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
    const ran = Bun.spawnSync(["bun", "run", "test", ...files], {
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
  test("openChrome kills its Chrome subprocess when the test process receives SIGTERM", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-chrome-sigterm-"));
    const pidFile = join(folder, "chrome.pid");
    const fake = join(folder, "fake-chrome");
    writeFileSync(fake, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, { mode: 0o755 });
    const chromeMod = resolve(import.meta.dir, "chrome.ts");
    const child = Bun.spawn(
      ["bun", "-e", `import { openChrome } from ${JSON.stringify(chromeMod)}; await openChrome(${JSON.stringify(fake)});`],
      { stdout: "ignore", stderr: "ignore" },
    );
    let chromePid: number | null = null;
    try {
      const waitPidDeadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < waitPidDeadline) await Bun.sleep(20);
      expect(existsSync(pidFile)).toBe(true);
      chromePid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(chromePid) && chromePid > 0).toBe(true);

      child.kill("SIGTERM");
      await child.exited;

      let alive = true;
      const waitGoneDeadline = Date.now() + 1_500;
      while (Date.now() < waitGoneDeadline) {
        try {
          process.kill(chromePid, 0);
        } catch {
          alive = false;
          break;
        }
        await Bun.sleep(25);
      }
      expect(alive).toBe(false);
    } finally {
      child.kill("SIGKILL");
      if (chromePid !== null) {
        try {
          process.kill(chromePid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("parseCpuRate accepts 1..20 and rejects invalid values", () => {
    expect(parseCpuRate(undefined)).toBe(null);
    expect(parseCpuRate("")).toBe(null);
    expect(parseCpuRate("   ")).toBe(null);
    expect(parseCpuRate("1")).toBe(1);
    expect(parseCpuRate("1.5")).toBe(1.5);
    expect(parseCpuRate("4")).toBe(4);
    expect(parseCpuRate("14")).toBe(14);
    expect(parseCpuRate("20")).toBe(20);
    for (const bad of ["0", "-1", "21", "100", "abc", "NaN", "Infinity", "-Infinity"]) {
      expect(() => parseCpuRate(bad)).toThrow(/ATOM_CPU_RATE/);
    }
  });

  test("clickWhen retries until found, handles context reset, focuses when asked, and returns false on timeout", async () => {
    const seen: string[] = [];
    let calls = 0;
    const makePage = (impl: (expr: string) => Promise<boolean>): Page => ({
      send: async () => ({}),
      evaluate: (async (expr: string) => {
        seen.push(expr);
        return impl(expr);
      }) as Page["evaluate"],
      go: async () => {},
      reload: async () => {},
      until: async () => false,
      press: async () => false,
      close: async () => {},
    });

    // Succeeds on third attempt after transient Execution context was destroyed.
    const retrying = makePage(async () => {
      calls++;
      if (calls === 1) return false;
      if (calls === 2) throw new Error("Execution context was destroyed.");
      return true;
    });
    expect(await clickWhen(retrying, `document.querySelector(".go")`, { timeoutMs: 500, focus: true })).toBe(true);
    expect(calls).toBe(3);
    expect(seen[0]).toContain("el.focus(); el.click();");

    // Returns false cleanly when never found before timeoutMs.
    const missing = makePage(async () => false);
    expect(await clickWhen(missing, `document.querySelector(".never")`, { timeoutMs: 80 })).toBe(false);
  });

  test("a question to a frame that goes away is refused at once, not left waiting", async () => {
    const chrome = chromeOf();
    if (chrome === null) return;
    const server = Bun.serve({
      port: 0,
      fetch: (req, self): Response =>
        new Response(new URL(req.url).pathname === "/frame" ? "frame" : `<iframe src="http://localhost:${self.port}/frame"></iframe>`, {
          headers: { "content-type": "text/html" },
        }),
    });
    const page = await openChrome(chrome);
    try {
      await page.go(`http://127.0.0.1:${server.port}/`);
      const { targetInfos } = (await page.send("Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] };
      const frame = targetInfos.find(info => info.type === "iframe");
      expect(frame).toBeDefined();
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: frame!.targetId, flatten: true })) as { sessionId: string };
      const asked = page
        .send("Runtime.evaluate", { expression: "new Promise(() => {})", awaitPromise: true }, sessionId)
        .then(() => "answered", (error: Error) => error.message);
      await page.evaluate(`document.querySelector("iframe").remove()`);
      expect(await asked).toBe("the frame asked went away");
    } finally {
      await page.close();
      await server.stop(true);
    }
  }, 60_000);

  test("terminateChromeProcess escalates to SIGKILL when Chrome ignores SIGTERM, removes profile, and logs caller", async () => {
    const profile = mkdtempSync(join(tmpdir(), "atom-chrome-sigkill-"));
    const readyFile = join(profile, "ready");
    const child = Bun.spawn(
      ["bun", "-e", `import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => {}); writeFileSync(${JSON.stringify(readyFile)}, "ok"); setInterval(() => {}, 1000);`],
      { stdout: "ignore", stderr: "ignore" },
    );
    const waitReady = Date.now() + 3_000;
    while (!existsSync(readyFile) && Date.now() < waitReady) await Bun.sleep(10);
    expect(existsSync(readyFile)).toBe(true);
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    try {
      const exitedEarly = await terminateChromeProcess(child, profile, "src/server/sample-chrome.test.ts:42", 120);
      expect(exitedEarly).toBe(false);
      expect(existsSync(profile)).toBe(false);
      expect(logged.some(line => line.includes("SIGKILL") && line.includes("sample-chrome.test.ts:42"))).toBe(true);
    } finally {
      console.error = origError;
      try {
        child.kill("SIGKILL");
      } catch {}
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test("typeInFrame and typeInPage wait for delayed text and report focus/text diagnostics on timeout", async () => {
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let frameCalls = 0;
    let pageCalls = 0;
    const fakePage: Page = {
      async send(method, params) {
        sent.push({ method, params });
        return {};
      },
      async evaluate<T>(expr: string): Promise<T> {
        if (expr.includes("hasFocus")) {
          return { active: "IFRAME.app-frame", hasFocus: true } as T;
        }
        pageCalls++;
        return (pageCalls >= 3 ? "hello page" : "") as T;
      },
      async go() {},
      async reload() {},
      async until() {
        return true;
      },
      async press() {
        return true;
      },
      async close() {},
    };

    const okFrame = await typeInFrame(
      fakePage,
      async <T>(expr: string) => {
        if (expr.includes("activeElement")) return { active: "DIV.cm-content", hasFocus: false } as T;
        frameCalls++;
        return (frameCalls >= 3 ? "Write Typed" : "Write") as T;
      },
      "Typed",
      { timeoutMs: 500 },
    );
    expect(okFrame.text).toBe("Write Typed");
    expect(okFrame.polls).toBe(3);
    expect(okFrame.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(sent[0]).toEqual({ method: "Input.insertText", params: { text: "Typed" } });

    const okPage = await typeInPage(fakePage, "hello", { timeoutMs: 500 });
    expect(okPage.text).toBe("hello page");
    expect(okPage.polls).toBe(3);

    await expect(
      typeInFrame(
        fakePage,
        async <T>(expr: string) => {
          if (expr.includes("activeElement")) return { active: "BODY", hasFocus: false } as T;
          return "Write Markdown…" as T;
        },
        "NeverArrives",
        { timeoutMs: 60 },
      ),
    ).rejects.toThrow(/shellActive.*IFRAME\.app-frame.*shellHasFocus.*true.*frameActive.*BODY.*frameHasFocus.*false.*Write Markdown…/);
  });

  test("patienceAt keeps remaining startup budget (floor 15 s) and within reports the wait it used", async () => {
    expect(patienceAt(0)).toBe(45_000);
    expect(patienceAt(13_000)).toBe(32_000);
    expect(patienceAt(29_000)).toBe(16_000);
    expect(patienceAt(31_000)).toBe(15_000);
    expect(patienceAt(60_000)).toBe(15_000);
    await expect(within(new Promise(() => {}), "slow start check", 30)).rejects.toThrow("slow start check took more than 30 ms");
  });

  test("goOffline waits until a request of the page fails, says so when none does, and no test goes offline without it", async () => {
    const pageThatFails = (after: number): Page & { asked: number } => ({
      asked: 0,
      send: async () => ({}),
      go: async () => {},
      reload: async () => {},
      until: async () => false,
      press: async () => false,
      close: async () => {},
      async evaluate<T>() {
        return (++this.asked > after) as T;
      },
    });
    const late = pageThatFails(2);
    await goOffline(late);
    expect(late.asked).toBe(3);

    const shellTests = readdirSync(join(import.meta.dir, "..")).filter(name => name.endsWith(".test.ts"));
    expect(shellTests.filter(name => /offline: true, latency/.test(readFileSync(join(import.meta.dir, "..", name), "utf8")))).toEqual([]);
  });

  test("expectFocus waits for late focus and reports actual activeElement on timeout", async () => {
    let calls = 0;
    const latePage: Page = {
      send: async () => ({}),
      go: async () => {},
      reload: async () => {},
      until: async () => false,
      press: async () => false,
      close: async () => {},
      evaluate: async <T>(expr: string) => {
        if (expr.includes("activeElement")) {
          calls++;
          return (calls >= 3) as T;
        }
        return false as T;
      },
    };
    await expectFocus(latePage, `document.activeElement?.id === "title"`, { timeoutMs: 250, label: "late title" });
    expect(calls).toBe(3);

    const wrongPage: Page = {
      ...latePage,
      evaluate: async <T>(expr: string) => {
        if (expr.includes("el.tagName")) return `body "Hello"` as T;
        return false as T;
      },
    };
    await expect(
      expectFocus(wrongPage, `document.activeElement?.id === "title"`, { timeoutMs: 60, label: "missing title" }),
    ).rejects.toThrow(/missing title.*activeElement was body "Hello"/);
  });

  test("openChrome restarts once with a fresh profile if Chrome stays mute, never loops, and does not retry when Chrome spoke or exited", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-chrome-mute-retry-"));
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const recordPreamble = (logPath: string) =>
      [
        `echo "$$" >> "${logPath}.pids"`,
        `for arg in "$@"; do case "$arg" in --user-data-dir=*) echo "\${arg#--user-data-dir=}" >> "${logPath}.profiles" ;; esac; done`,
      ].join("\n");
    const readLines = (path: string): string[] =>
      existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

    const mockCdp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/json/list") {
          return Response.json([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/cdp` }]);
        }
        if (url.pathname === "/cdp" && server.upgrade(req)) return undefined;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { id?: number };
          if (msg.id !== undefined) ws.send(JSON.stringify({ id: msg.id, result: {} }));
        },
      },
    });

    const logged: string[] = [];
    const spawnedPids: number[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    try {
      const makeFake = (name: string, body: string) => {
        const p = join(folder, name);
        writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--first-run" ]; then exit 0; fi\n${body}\n`, { mode: 0o755 });
        // macOS checks a new program the first time it runs (some 130 to 280 ms here, 3 ms after that): that is paid
        // now, so that an attempt's patience measures the fake Chrome alone.
        expect(Bun.spawnSync([p, "--first-run"]).exitCode).toBe(0);
        return p;
      };

      // 1. Mute on attempt 1, healthy on attempt 2 -> opens a working page with a fresh profile.
      const log1 = join(folder, "case1");
      logged.length = 0;
      const fake1 = makeFake(
        "mute-then-good",
        `${recordPreamble(log1)}
count=$(wc -l < "${log1}.pids" | tr -d ' ')
if [ "$count" -eq 1 ]; then exec sleep 30; fi
echo "DevTools listening on ws://127.0.0.1:${mockCdp.port}/devtools/browser/ok" >&2
exec sleep 30`,
      );
      const page1 = await openChrome(fake1, { startPatience: 1000 });
      const pids1 = readLines(`${log1}.pids`).map(Number);
      const profiles1 = readLines(`${log1}.profiles`);
      spawnedPids.push(...pids1);
      expect(pids1.length).toBe(2);
      expect(isAlive(pids1[0]!)).toBe(false);
      expect(profiles1.length).toBe(2);
      expect(profiles1[0]).not.toBe(profiles1[1]);
      expect(existsSync(profiles1[0]!)).toBe(false);
      expect(logged.filter(l => l.includes("restarting once") && l.includes("chrome.test.ts")).length).toBe(1);
      await page1.close();
      expect(isAlive(pids1[1]!)).toBe(false);
      expect(existsSync(profiles1[1]!)).toBe(false);

      // 2. Mute twice -> one error naming both attempts, no process and no profile left.
      const log2 = join(folder, "case2");
      logged.length = 0;
      const fake2 = makeFake("mute-twice", `${recordPreamble(log2)}\nexec sleep 30`);
      await expect(openChrome(fake2, { startPatience: 1000 })).rejects.toThrow(
        /^Chrome did not start after 2 attempts \(attempt 1: no port in \d+\.\d s, it said nothing; attempt 2: no port in \d+\.\d s, it said nothing\): $/,
      );
      const pids2 = readLines(`${log2}.pids`).map(Number);
      const profiles2 = readLines(`${log2}.profiles`);
      spawnedPids.push(...pids2);
      expect(pids2.length).toBe(2);
      expect(isAlive(pids2[0]!)).toBe(false);
      expect(isAlive(pids2[1]!)).toBe(false);
      expect(profiles2.length).toBe(2);
      expect(profiles2[0]).not.toBe(profiles2[1]);
      expect(existsSync(profiles2[0]!)).toBe(false);
      expect(existsSync(profiles2[1]!)).toBe(false);
      expect(logged.filter(l => l.includes("restarting once") && l.includes("chrome.test.ts")).length).toBe(1);

      // 3. Spoke but no port -> no second start.
      const log3 = join(folder, "case3");
      logged.length = 0;
      const fake3 = makeFake("spoke-no-port", `${recordPreamble(log3)}\necho "started" >&2\nexec sleep 30`);
      await expect(openChrome(fake3, { startPatience: 1000 })).rejects.toThrow(
        /^Chrome did not start \(no port in 1 s; it first spoke after \d+\.\d s\): started$/,
      );
      const pids3 = readLines(`${log3}.pids`).map(Number);
      const profiles3 = readLines(`${log3}.profiles`);
      spawnedPids.push(...pids3);
      expect(pids3.length).toBe(1);
      expect(isAlive(pids3[0]!)).toBe(false);
      expect(existsSync(profiles3[0]!)).toBe(false);
      expect(logged.filter(l => l.includes("restarting once")).length).toBe(0);

      // 4. Ended silently -> no second start.
      const log4 = join(folder, "case4");
      logged.length = 0;
      const fake4 = makeFake("ended-silent", `${recordPreamble(log4)}\nexit 3`);
      await expect(openChrome(fake4, { startPatience: 1000 })).rejects.toThrow(
        /^Chrome did not start \(it ended with 3; it said nothing\): $/,
      );
      const pids4 = readLines(`${log4}.pids`).map(Number);
      const profiles4 = readLines(`${log4}.profiles`);
      spawnedPids.push(...pids4);
      expect(pids4.length).toBe(1);
      expect(existsSync(profiles4[0]!)).toBe(false);
      expect(logged.filter(l => l.includes("restarting once")).length).toBe(0);
    } finally {
      console.error = origError;
      await mockCdp.stop(true);
      for (const pid of spawnedPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      rmSync(folder, { recursive: true, force: true });
    }
  }, 10_000);

  test("page.until retries transient navigated-target errors and preserves closed-target errors", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-chrome-until-"));
    let mode: "transient" | "close-socket" | "persist" | "other" = "transient";
    let evalCalls = 0;

    const mockCdp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/json/list") {
          return Response.json([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/cdp` }]);
        }
        if (url.pathname === "/cdp" && server.upgrade(req)) return undefined;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string };
          if (msg.id === undefined) return;
          if (msg.method !== "Runtime.evaluate") {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            return;
          }
          evalCalls++;
          if (mode === "transient") {
            if (evalCalls === 1) {
              ws.send(JSON.stringify({ id: msg.id, error: { message: "Inspected target navigated or closed" } }));
            } else {
              ws.send(JSON.stringify({ id: msg.id, result: { result: { value: true } } }));
            }
          } else if (mode === "close-socket") {
            ws.send(JSON.stringify({ id: msg.id, error: { message: "Inspected target navigated or closed" } }));
            ws.close();
          } else if (mode === "persist") {
            ws.send(JSON.stringify({ id: msg.id, error: { message: "Inspected target navigated or closed" } }));
          } else {
            ws.send(JSON.stringify({ id: msg.id, error: { message: "Session closed" } }));
          }
        },
      },
    });

    const fake = join(folder, "fake-chrome");
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = "--first-run" ]; then exit 0; fi
echo "DevTools listening on ws://127.0.0.1:${mockCdp.port}/devtools/browser/ok" >&2
exec sleep 30
`,
      { mode: 0o755 },
    );
    expect(Bun.spawnSync([fake, "--first-run"]).exitCode).toBe(0);

    try {
      // 1. Transient "Inspected target navigated or closed" retries and resolves true.
      evalCalls = 0;
      mode = "transient";
      const page1 = await openChrome(fake, { startPatience: 1000 });
      try {
        expect(await page1.until("window.__ready === true")).toBe(true);
        expect(evalCalls).toBe(2);
      } finally {
        await page1.close();
      }

      // 2. Socket closing after "Inspected target navigated or closed" rejects immediately with the socket-closed message.
      evalCalls = 0;
      mode = "close-socket";
      const page2 = await openChrome(fake, { startPatience: 1000 });
      try {
        await expect(page2.until("window.__ready === true", 2_000)).rejects.toThrow("Chrome closed its debugging socket");
        expect(evalCalls).toBe(1);
      } finally {
        await page2.close();
      }

      // 3. Persistent "Inspected target navigated or closed" on an open socket preserves its own error after timeout.
      evalCalls = 0;
      mode = "persist";
      const page3 = await openChrome(fake, { startPatience: 1000 });
      try {
        await expect(page3.until("window.__ready === true", 150)).rejects.toThrow("Inspected target navigated or closed");
        expect(evalCalls).toBeGreaterThanOrEqual(2);
      } finally {
        await page3.close();
      }

      // 4. Unrelated CDP error throws immediately on the first call.
      evalCalls = 0;
      mode = "other";
      const page4 = await openChrome(fake, { startPatience: 1000 });
      try {
        await expect(page4.until("window.__ready === true")).rejects.toThrow("Session closed");
        expect(evalCalls).toBe(1);
      } finally {
        await page4.close();
      }
    } finally {
      await mockCdp.stop(true);
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);
});

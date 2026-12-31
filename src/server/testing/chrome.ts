// For tests: a Chrome with no window, driven over its debugging protocol (CDP) with Bun's own
// WebSocket. Used to check the shell as a person's browser draws it (UX8 of
// the-shell-for-people.md). Nothing is installed: the Chrome of the machine is used, where there is one.

import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawn } from "../../process/spawn";

const STATIC_PLACES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
];

/** RT1: whether tests are running in the fast tier (no headless Chrome). */
export function isFastTier(env: Record<string, string | undefined> = process.env): boolean {
  return env.ATOM_TEST_TIER === "fast";
}

/** Where this machine's Chrome is, or null (always null in the fast tier, RT1). */
export function chromeOf(env: Record<string, string | undefined> = process.env): string | null {
  if (isFastTier(env)) return null;
  for (const place of [env.CHROME_BIN, ...STATIC_PLACES]) if (place && existsSync(place)) return place;
  return null;
}

/** UX8, RT1: throws when CI lacks Chrome in the full tier; silent in the fast tier or local runs. */
export function requireChromeInCi(
  chrome: string | null,
  message: string,
  env: Record<string, string | undefined> = process.env,
): void {
  if (chrome === null && env.CI && !isFastTier(env)) throw new Error(message);
}

export interface Page {
  /** Sends a command of the protocol and waits for its answer (optionally scoped to a flattened CDP sessionId, e.g. OOPIF). */
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  /** Evaluates an expression in the page, awaiting it; its value, as JSON gives it. */
  evaluate<T = unknown>(expression: string): Promise<T>;
  /** Goes to an address and waits until the page has loaded. */
  go(url: string): Promise<void>;
  /** Loads the page again, keeping its history, and waits until it has loaded. */
  reload(): Promise<void>;
  /** Waits until `expression` is true in the page, for at most `timeoutMs` (default five seconds); whether it became true. */
  until(expression: string, timeoutMs?: number): Promise<boolean>;
  /** Clicks the first button whose name (its label, else its text) begins with `text`; whether there was one. */
  press(text: string): Promise<boolean>;
  close(): Promise<void>;
}

/** How long one command, or one page's loading, may take before the test is told. */
const PATIENCE = 15_000;

/** How long starting Chrome, its first commands, and its first page loads may take (under the 60 s test limit). */
export const START_PATIENCE = 45_000;

/** Max time to wait on a completely silent Chrome before restarting it once with a fresh profile (#369). */
const MUTE_START_PATIENCE = 20_000;

/**
 * How long the first Chrome of a machine may take. A runner that is made anew for every job starts
 * each job with a browser that was never opened on it: the preflight pays that once, before the tests.
 */
export const FIRST_START_PATIENCE = 180_000;

/** Remaining startup patience in ms since Chrome was spawned, never less than PATIENCE. */
export function patienceAt(sinceStart: number): number {
  return Math.max(PATIENCE, START_PATIENCE - sinceStart);
}

/** Waits for `promise`, or fails with `what` after `waitMs`. */
export function within<T>(promise: Promise<T>, what: string, waitMs = PATIENCE): Promise<T> {
  let timer: Timer | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took more than ${waitMs} ms`)), waitMs);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Parses optional `ATOM_CPU_RATE` (1..20) for local Chrome slowdown runs; throws on invalid values. */
export function parseCpuRate(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const rate = Number(raw.trim());
  if (!Number.isFinite(rate) || rate < 1 || rate > 20) {
    throw new Error(`ATOM_CPU_RATE must be a number from 1 to 20 (got ${JSON.stringify(raw)})`);
  }
  return rate;
}

/** The folder of its own that a running Chrome keeps its lock's socket in, beside the temp files: one ended by a signal leaves it there. */
function socketFolderOf(profile: string): string | null {
  try {
    const folder = dirname(readlinkSync(join(profile, "SingletonSocket")));
    return /^(com\.google\.Chrome|org\.chromium\.Chromium)\.[A-Za-z0-9]{6}$/.test(basename(folder)) ? folder : null;
  } catch {
    return null;
  }
}

/** Stops a spawned Chrome subprocess cleanly, escalating to `SIGKILL` after `graceMs` and logging `caller` on stderr. */
export async function terminateChromeProcess(
  proc: { kill: (sig?: NodeJS.Signals | number) => void; exited: Promise<number> },
  profile: string,
  caller: string,
  graceMs = 2_000,
): Promise<boolean> {
  const socketFolder = socketFolderOf(profile);
  proc.kill();
  let killTimer: Timer | undefined;
  const exitedEarly = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>(resolve => {
      killTimer = setTimeout(() => resolve(false), graceMs);
    }),
  ]);
  if (killTimer !== undefined) clearTimeout(killTimer);
  if (!exitedEarly) {
    console.error(`Chrome did not exit within ${graceMs} ms after SIGTERM; sending SIGKILL (opened at ${caller})`);
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
    await proc.exited;
  }
  rmSync(profile, { recursive: true, force: true });
  if (socketFolder !== null) rmSync(socketFolder, { recursive: true, force: true });
  return exitedEarly;
}

/**
 * Refuses `Emulation.setTouchEmulationEnabled` on a page opened with `{ finePointer: true }`:
 * on headless Linux Chrome that permanently flips `(hover: none)` to true afterwards.
 */
export function assertAllowedSend(finePointer: boolean, method: string): void {
  if (finePointer && method === "Emulation.setTouchEmulationEnabled") {
    throw new Error(
      "Do not call Emulation.setTouchEmulationEnabled on a page opened with { finePointer: true } (on Linux it flips (hover: none) permanently); open a separate page with openChrome(chrome) for touch checks.",
    );
  }
}

/**
 * Starts a Chrome with no window and opens a page in it. When it cannot, it says why (with what
 * Chrome wrote) and leaves neither a Chrome running nor its profile behind.
 */
export async function openChrome(chrome: string, opts: { finePointer?: boolean; startPatience?: number } = {}): Promise<Page> {
  const caller =
    new Error().stack
      ?.split("\n")
      .slice(2)
      .find(l => !l.includes("/testing/chrome.ts"))
      ?.trim() ?? "unknown";
  const startPatience = opts.startPatience ?? START_PATIENCE;
  const firstAttemptBudget = Math.min(MUTE_START_PATIENCE, Math.floor(startPatience / 2));
  const cpuRate = parseCpuRate(process.env.ATOM_CPU_RATE);
  const overallBegan = performance.now();

  type AttemptOutcome =
    | { ok: true; port: string; end: () => Promise<void> }
    | {
        ok: false;
        retryMute: boolean;
        attemptElapsed: number;
        exitCode: number | null;
        firstSaid: number | undefined;
        said: string;
      };

  const startAttempt = async (canRetryMute: boolean): Promise<AttemptOutcome> => {
    const profile = mkdtempSync(join(tmpdir(), "atom-chrome-"));
    const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars"];
    // Opt-in fine-pointer defaults on headless Linux Chrome (only for tests that never enable touch emulation).
    if (opts.finePointer === true && process.platform === "linux") {
      flags.push("--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2");
    }
    // Avoid macOS "Keychain Not Found" dialogs when tests run under a throwaway HOME.
    if (process.platform === "darwin") flags.push("--use-mock-keychain");
    // At each start Chrome on macOS makes a copy of its whole app (1,342 files) under the user's temp folder, and one that is
    // ended by a signal leaves it there: some thousands a day. A test needs no such copy.
    if (process.platform === "darwin") flags.push("--disable-features=MacAppCodeSignClone");
    // A new profile fetches its default extensions and components at once, and a Chrome ended by a signal leaves them in the
    // temp folder. A test needs neither them nor the network.
    flags.push("--disable-background-networking", "--disable-component-update", "--disable-default-apps");
    // Chrome's sandbox refuses to run as root (as in a container); as any other user it is kept.
    if (process.getuid?.() === 0) flags.push("--no-sandbox");
    // PT13/PT14: route through the spawn door so an in-process Linux reaper running inside a shell
    // test never reaps headless Chrome before `process_.exited` settles.
    const attemptBegan = performance.now();
    const process_ = spawn([chrome, ...flags, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    // What Chrome writes, as it comes: the port is in it as soon as Chrome listens.
    let said = "";
    let firstSaid: number | undefined;
    const hearing = (async () => {
      const decoder = new TextDecoder();
      for await (const piece of process_.stderr) {
        firstSaid ??= performance.now() - attemptBegan;
        said += decoder.decode(piece, { stream: true });
      }
    })();
    let ended = false;
    // Best-effort cleanup for normal process exits or uncaught errors where `afterAll` did not run;
    // does not run on SIGKILL or unhooked termination signals, which still require external cleanup.
    const onExit = () => {
      if (ended) return;
      ended = true;
      const socketFolder = socketFolderOf(profile);
      try {
        process_.kill();
      } catch {
        // already exited
      }
      try {
        rmSync(profile, { recursive: true, force: true });
        if (socketFolder !== null) rmSync(socketFolder, { recursive: true, force: true });
      } catch {
        // best effort
      }
    };
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    const onSignal = (sig: NodeJS.Signals) => {
      onExit();
      for (const s of signals) process.off(s, onSignal);
      process.kill(process.pid, sig);
    };
    process.once("exit", onExit);
    for (const s of signals) process.once(s, onSignal);
    const end = async () => {
      if (ended) return;
      ended = true;
      process.off("exit", onExit);
      for (const s of signals) process.off(s, onSignal);
      await terminateChromeProcess(process_, profile, caller);
    };

    const file = join(profile, "DevToolsActivePort");
    // Chrome says its port on stderr and writes it into a file; whichever comes first is taken.
    const portOf = (): string => {
      const heard = /DevTools listening on ws:\/\/[^/\s]*:(\d+)\//.exec(said)?.[1];
      if (heard !== undefined) return heard;
      // The port, then the page's path: the port is there once a line ends.
      const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
      return lines.length > 1 && /^\d+$/.test(lines[0]!) ? lines[0]! : "";
    };
    // A runner that starts many at once can take its time.
    let port = "";
    while (
      (port = portOf()) === "" &&
      process_.exitCode === null &&
      performance.now() - overallBegan < startPatience &&
      !(canRetryMute && firstSaid === undefined && performance.now() - attemptBegan >= firstAttemptBudget)
    ) {
      await Bun.sleep(50);
    }
    if (port !== "") return { ok: true, port, end };

    const exitCode = process_.exitCode;
    const attemptElapsed = performance.now() - attemptBegan;
    const muteHang = canRetryMute && exitCode === null && firstSaid === undefined;
    // One that hangs may not hold who waits for it: it is ended for good, and its last words get a second.
    await end();
    await Promise.race([hearing, Bun.sleep(1000)]);
    return { ok: false, retryMute: muteHang, attemptElapsed, exitCode, firstSaid, said };
  };

  let attempt = await startAttempt(true);
  if (!attempt.ok) {
    if (attempt.retryMute && startPatience - (performance.now() - overallBegan) > 0) {
      const firstElapsed = attempt.attemptElapsed;
      console.error(
        `Chrome said nothing and showed no port after ${(firstElapsed / 1000).toFixed(1)} s; restarting once with a fresh profile (opened at ${caller})`,
      );
      attempt = await startAttempt(false);
      if (!attempt.ok) {
        const why2 = attempt.exitCode === null ? `no port in ${(attempt.attemptElapsed / 1000).toFixed(1)} s` : `it ended with ${attempt.exitCode}`;
        const spoke2 = attempt.firstSaid === undefined ? "it said nothing" : `it first spoke after ${(attempt.firstSaid / 1000).toFixed(1)} s`;
        throw new Error(
          `Chrome did not start after 2 attempts (attempt 1: no port in ${(firstElapsed / 1000).toFixed(1)} s, it said nothing; attempt 2: ${why2}, ${spoke2}): ${attempt.said.trim().slice(-2000)}`,
        );
      }
    } else {
      const why = attempt.exitCode === null ? `no port in ${startPatience / 1000} s` : `it ended with ${attempt.exitCode}`;
      // When it first spoke tells a Chrome that was slow to start from one that started and then hung.
      const spoke = attempt.firstSaid === undefined ? "it said nothing" : `it first spoke after ${(attempt.firstSaid / 1000).toFixed(1)} s`;
      throw new Error(`Chrome did not start (${why}; ${spoke}): ${attempt.said.trim().slice(-2000)}`);
    }
  }

  const { port, end } = attempt;
  const began = overallBegan;
  let socket: WebSocket | undefined;
  try {
    const targets = (await (await within(fetch(`http://127.0.0.1:${port}/json/list`), "asking Chrome for its pages", patienceAt(performance.now() - began))).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const target = targets.find(target => target.type === "page");
    if (target === undefined) throw new Error("Chrome has no page");
    const open = new WebSocket(target.webSocketDebuggerUrl);
    socket = open;
    await within(
      new Promise((resolve, reject) => {
        open.onopen = resolve;
        open.onerror = () => reject(new Error("Chrome's debugging socket failed"));
      }),
      "opening Chrome's debugging socket",
      patienceAt(performance.now() - began),
    );
    let id = 0;
    const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; sessionId?: string }>();
    let loaded: { resolve: () => void; reject: (error: Error) => void }[] = [];
    open.onmessage = event => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined && waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id)!;
        waiting.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message}`));
        else resolve(message.result);
      }
      // Chrome never answers what a frame was asked before it went away: who waits is told here.
      if (message.method === "Target.detachedFromTarget") {
        for (const [n, asked] of waiting) {
          if (asked.sessionId === undefined || asked.sessionId !== message.params?.sessionId) continue;
          waiting.delete(n);
          asked.reject(new Error("the frame asked went away"));
        }
      }
      if (message.method === "Page.loadEventFired") for (const done of loaded.splice(0)) done.resolve();
    };
    // When Chrome goes, everything still waiting is told at once, not at the test's timeout.
    open.onclose = () => {
      const gone = new Error("Chrome closed its debugging socket");
      for (const { reject } of waiting.values()) reject(gone);
      waiting.clear();
      for (const done of loaded.splice(0)) done.reject(gone);
    };
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      try {
        assertAllowedSend(opts.finePointer === true, method);
      } catch (err) {
        return Promise.reject(err);
      }
      return within(
        new Promise<any>((resolve, reject) => {
          if (open.readyState !== WebSocket.OPEN) {
            reject(new Error("Chrome closed its debugging socket"));
            return;
          }
          const n = ++id;
          waiting.set(n, { resolve, reject, sessionId });
          open.send(JSON.stringify(sessionId === undefined ? { id: n, method, params } : { id: n, sessionId, method, params }));
        }),
        // A call that hangs is named with what it asked, so the log alone says where a test stood.
        typeof params.expression === "string" ? `${method} (${params.expression.replace(/\s+/g, " ").slice(0, 160)})` : method,
        patienceAt(performance.now() - began),
      );
    };
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    if (cpuRate !== null && cpuRate > 1) {
      await send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
    }
    const evaluate = async <T>(expression: string): Promise<T> => {
      const answer = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      return answer.result.value as T;
    };
    return {
      send,
      evaluate,
      async until(expression: string, timeoutMs = 5_000): Promise<boolean> {
        let lastTransient: Error | null = null;
        for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(25)) {
          try {
            const ok = await evaluate<boolean>(`!!(${expression})`);
            lastTransient = null;
            if (ok) return true;
          } catch (error) {
            if (
              !(error instanceof Error) ||
              (!error.message.includes("Execution context was destroyed") &&
                !error.message.includes("Inspected target navigated or closed"))
            ) {
              throw error;
            }
            if (open.readyState !== WebSocket.OPEN) throw new Error("Chrome closed its debugging socket");
            lastTransient = error;
          }
        }
        if (lastTransient?.message.includes("Inspected target navigated or closed")) throw lastTransient;
        return false;
      },
      press: (text: string) =>
        evaluate<boolean>(`(() => { const el = [...document.querySelectorAll("button")].find(b => ((b.getAttribute("aria-label") || b.textContent || "").trim()).startsWith(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`),
      async go(url: string): Promise<void> {
        const done = new Promise<void>((resolve, reject) => loaded.push({ resolve, reject }));
        await send("Page.navigate", { url });
        await within(done, `loading ${url}`, patienceAt(performance.now() - began));
      },
      async reload(): Promise<void> {
        const done = new Promise<void>((resolve, reject) => loaded.push({ resolve, reject }));
        await send("Page.reload");
        await within(done, "loading the page again", patienceAt(performance.now() - began));
      },
      async close(): Promise<void> {
        open.close();
        await end();
      },
    };
  } catch (error) {
    socket?.close();
    await end();
    throw error;
  }
}

/** OW11: on platforms with a platform authenticator, sign-in opens passkey-first; switches to the password form when needed. */
export async function showPasswordSignIn(page: Page): Promise<void> {
  await page.until(
    `document.querySelector('.sign-in input[name="name"]') !== null || [...document.querySelectorAll(".sign-in button")].some(b => b.textContent?.trim() === "Use your password instead")`,
  );
  if (await page.evaluate<boolean>(`document.querySelector('.sign-in input[name="name"]') === null`)) {
    await page.press("Use your password instead");
    await page.until(`document.querySelector('.sign-in input[name="name"]') !== null`);
  }
}

/**
 * On every page loaded from now on, the live connection stays "connecting" and never opens: for a test about what a person
 * does before the news arrives (else the news may come first, and the page has moved on), or one that counts requests or
 * loads more than the 30 pages a minute one person may connect from (LV10): a refused connection makes the page ask who is
 * signed in, at a moment of its own (LV8). What the page hears live is proved in `shell-live.test.ts`.
 */
export async function withoutLiveNews(page: Page): Promise<void> {
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.WebSocket = class extends EventTarget { readyState = 0; send() {} close() {} };`,
  });
}

/**
 * Takes the page offline and waits until it is: Chrome answers before its network process has heard it, and now and then
 * a request sent right after the answer still goes through (one in 1,500, seen). A page asked in that moment is not offline.
 */
export async function goOffline(page: Page): Promise<void> {
  await page.send("Network.enable");
  await page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(10)) {
    if (await page.evaluate<boolean>(`fetch("/", { method: "HEAD", cache: "no-store" }).then(() => false, () => true)`)) return;
  }
  throw new Error("the page still reaches the server after it was taken offline");
}

/** Ends what `goOffline` began. */
export async function goOnline(page: Page): Promise<void> {
  await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
}

/** Notes on every page loaded from now on when the shell's watch is ready, for `watchReady`. */
export async function followWatch(page: Page): Promise<void> {
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const Real = window.WebSocket;
      window.WebSocket = class extends Real {
        constructor(...args) {
          super(...args);
          this.addEventListener("message", e => { if (String(e.data).includes('"kind":"ready"')) window.__watchReady = true; });
        }
      };
    })()`,
  });
}

/**
 * Waits until the page hears of changes: what is changed on the server before that is not told to it.
 * A suite that loads many pages meets the limit of new connections (LV10), and the page then tries
 * again after some seconds: so this waits longer than `until` does.
 */
export async function watchReady(page: Page): Promise<boolean> {
  for (let tries = 0; tries < 4; tries++) if (await page.until(`window.__watchReady === true`)) return true;
  return false;
}

/** Flushes `count` browser animation frames so synchronous/microtask/paint effects settle deterministically. */
export async function nextFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(
    `new Promise(resolve => { let n = ${Math.max(1, Math.floor(count))}; const step = () => (--n <= 0 ? resolve(true) : requestAnimationFrame(step)); requestAnimationFrame(step); })`,
  );
}

/** Presses the shell's Find shortcut as this browser's system has it: ⌘K on a Mac, Ctrl+K elsewhere (`isMac` in `src/shell/views/shell.tsx`). */
export async function pressFindKey(page: Page): Promise<void> {
  const mac = await page.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);
  const key = { key: "k", code: "KeyK", modifiers: mac ? 4 : 2, windowsVirtualKeyCode: 75 };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

/**
 * Sets the emulated viewport metrics and waits until `window.innerWidth` matches `width`,
 * `ready` evaluates truthy in the page (identifying the new layout, e.g. after a lazy view chunk
 * loads across a breakpoint), and two animation frames have passed.
 */
export async function resize(
  page: Page,
  viewport: { width: number; height: number; mobile: boolean; deviceScaleFactor?: number },
  ready: string,
): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
    mobile: viewport.mobile,
  });
  const ok = await page.until(`window.innerWidth === ${viewport.width} && (${ready})`);
  if (!ok) {
    const info = await page
      .evaluate<{ w: number; h: number }>(`({ w: window.innerWidth, h: window.innerHeight })`)
      .catch(() => ({ w: -1, h: -1 }));
    throw new Error(`resize to ${viewport.width}x${viewport.height} (got ${info.w}x${info.h}) did not satisfy ready: ${ready}`);
  }
  await nextFrames(page, 2);
}

/**
 * Polls `findExpression` inside `page` and clicks the returned element in the same evaluation step
 * so a re-render between waiting and clicking cannot detach the node.
 */
export async function clickWhen(
  page: Page,
  findExpression: string,
  opts: { timeoutMs?: number; focus?: boolean } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const focus = opts.focus === true ? "el.focus(); " : "";
  const expr = `(() => { const el = (${findExpression}); if (!el) return false; ${focus}el.click(); return true; })()`;
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(25)) {
    try {
      if (await page.evaluate<boolean>(expr)) return true;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Execution context was destroyed")) throw error;
    }
  }
  return false;
}

export interface HeldTimers {
  /** How many of these timers have been started since they are held, dropped ones too. */
  begun(): Promise<number>;
  /** How many wait now. */
  waiting(): Promise<number>;
  /** Lets the ones that wait run out now; says how many. */
  runOut(): Promise<number>;
  /** Gives the timers back to the clock; the ones that still wait run out. */
  release(): Promise<void>;
}

/**
 * Holds the page's timers of exactly `ms`: they wait for the test, not for the clock, so that "not yet" and "at once"
 * can be looked at however slow the machine is. One hold at a time in a page; loading a page ends it.
 */
export async function holdTimers(page: Page, ms: number): Promise<HeldTimers> {
  await page.evaluate(`(() => {
    if (window.__held) throw new Error("holdTimers: this page's timers are held already");
    const start = window.setTimeout, drop = window.clearTimeout, waiting = new Map();
    // The numbers go on from one hold to the next: one kept from an earlier hold must not drop a timer of this one.
    const before = window.__heldLast ?? 0;
    window.__heldLast = before;
    window.setTimeout = (run, after, ...rest) => {
      if (after !== ${ms}) return start.call(window, run, after, ...rest);
      waiting.set(-++window.__heldLast, () => run(...rest));
      return -window.__heldLast;
    };
    window.clearTimeout = id => { if (!waiting.delete(id)) drop.call(window, id); };
    const runOut = () => {
      let ran = 0;
      for (const id of [...waiting.keys()]) {
        const run = waiting.get(id);
        // One that ran before may have dropped it.
        if (!waiting.delete(id)) continue;
        ran++;
        run();
      }
      return ran;
    };
    window.__held = {
      begun: () => window.__heldLast - before,
      waiting: () => waiting.size,
      runOut,
      // clearTimeout stays: it still knows the timers that were held.
      release: () => { window.setTimeout = start; runOut(); delete window.__held; },
    };
  })()`);
  return {
    begun: () => page.evaluate<number>(`window.__held.begun()`),
    waiting: () => page.evaluate<number>(`window.__held.waiting()`),
    runOut: () => page.evaluate<number>(`window.__held.runOut()`),
    release: async () => {
      await page.evaluate(`window.__held?.release()`);
    },
  };
}

/**
 * Stops the page's clock (`performance.now`) until the function it gives is called. A pause the page measures with it
 * (the answer guard's 650 ms) then lasts as long as the test looks at it, however slow the machine is.
 */
export async function holdClock(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(`(() => {
    if (window.__letClockGo) throw new Error("holdClock: this page's clock is held already");
    const now = performance.now, at = performance.now();
    performance.now = () => at;
    window.__letClockGo = () => { performance.now = now; delete window.__letClockGo; };
  })()`);
  return async () => {
    await page.evaluate(`window.__letClockGo?.()`);
  };
}

/**
 * Presses the element `findExpression` gives with a real mouse press. What a page still loads can move the element
 * between measuring it and the press, or between press and release: what lands elsewhere is kept from the page, and
 * the press is made again until its click arrives.
 */
export async function pressMouse(page: Page, findExpression: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const aim = `(() => {
    const el = (${findExpression});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const kinds = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
    let clicked = false;
    const watch = event => {
      const inside = event.target instanceof Node && el.contains(event.target);
      if (inside && event.type === "click") clicked = true;
      if (!inside) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    for (const kind of kinds) window.addEventListener(kind, watch, true);
    window.__pressed = () => { for (const kind of kinds) window.removeEventListener(kind, watch, true); return clicked; };
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`;
  for (const end = Date.now() + (opts.timeoutMs ?? 5_000); Date.now() < end; await Bun.sleep(25)) {
    const at = await page.evaluate<{ x: number; y: number } | null>(aim);
    if (at === null) continue;
    for (const type of ["mousePressed", "mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
    }
    if (await page.evaluate<boolean>(`window.__pressed()`)) return;
  }
  throw new Error(`pressMouse: no click arrived at ${findExpression}`);
}

/**
 * Types `text` into the currently focused app frame via `Input.insertText` and waits, bounded,
 * until `expected` (default `text`) appears inside `selector` (default `".cm-content"`).
 * On timeout, throws with shell/frame focus and observed text diagnostics.
 */
export async function typeInFrame(
  page: Page,
  evalInFrame: <T>(expression: string) => Promise<T>,
  text: string,
  opts: { selector?: string; expected?: string; timeoutMs?: number } = {},
): Promise<{ text: string; elapsedMs: number; polls: number }> {
  const selector = opts.selector ?? ".cm-content";
  const expected = opts.expected ?? text;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const readExpr = `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`;
  const started = Date.now();
  await page.send("Input.insertText", { text });
  let polls = 0;
  let observed = "";
  const deadline = started + timeoutMs;
  for (;;) {
    polls++;
    try {
      observed = await evalInFrame<string>(readExpr);
      if (observed.includes(expected)) {
        return { text: observed, elapsedMs: Date.now() - started, polls };
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Execution context was destroyed")) throw error;
    }
    if (Date.now() >= deadline) break;
    // timer-wait: polling interval inside typeInFrame waiting for OOPIF text IPC to settle
    await Bun.sleep(25);
  }
  const elapsedMs = Date.now() - started;
  const shellDiag = await page
    .evaluate<{ active: string; hasFocus: boolean }>(
      `({ active: document.activeElement ? document.activeElement.tagName + (document.activeElement.id ? "#" + document.activeElement.id : "") + (typeof document.activeElement.className === "string" && document.activeElement.className.trim() ? "." + document.activeElement.className.trim().split(/\\s+/).join(".") : "") : "null", hasFocus: document.hasFocus() })`,
    )
    .catch(() => ({ active: "unavailable", hasFocus: false }));
  const frameDiag = await evalInFrame<{ active: string; hasFocus: boolean }>(
    `({ active: document.activeElement ? document.activeElement.tagName + (document.activeElement.id ? "#" + document.activeElement.id : "") + (typeof document.activeElement.className === "string" && document.activeElement.className.trim() ? "." + document.activeElement.className.trim().split(/\\s+/).join(".") : "") : "null", hasFocus: document.hasFocus() })`,
  ).catch(() => ({ active: "unavailable", hasFocus: false }));
  throw new Error(
    `typeInFrame timed out waiting for ${JSON.stringify(expected)} in ${selector} after ${elapsedMs}ms (${polls} polls): ${JSON.stringify({
      shellActive: shellDiag.active,
      shellHasFocus: shellDiag.hasFocus,
      frameActive: frameDiag.active,
      frameHasFocus: frameDiag.hasFocus,
      text: observed,
    })}`,
  );
}

/**
 * Types `text` into the currently focused page input via `Input.insertText` and waits, bounded,
 * until `expected` (default `text`) appears in the active element's value or `selector` text.
 */
export async function typeInPage(
  page: Page,
  text: string,
  opts: { selector?: string; expected?: string; timeoutMs?: number } = {},
): Promise<{ text: string; elapsedMs: number; polls: number }> {
  const expected = opts.expected ?? text;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const readExpr =
    opts.selector !== undefined
      ? `(() => { const el = document.querySelector(${JSON.stringify(opts.selector)}); return el ? ("value" in el && typeof el.value === "string" ? el.value : (el.textContent ?? "")) : ""; })()`
      : `(() => { const el = document.activeElement; return el ? ("value" in el && typeof el.value === "string" ? el.value : (el.textContent ?? "")) : ""; })()`;
  const started = Date.now();
  await page.send("Input.insertText", { text });
  let polls = 0;
  let observed = "";
  const deadline = started + timeoutMs;
  for (;;) {
    polls++;
    try {
      observed = await page.evaluate<string>(readExpr);
      if (observed.includes(expected)) {
        return { text: observed, elapsedMs: Date.now() - started, polls };
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Execution context was destroyed")) throw error;
    }
    if (Date.now() >= deadline) break;
    // timer-wait: polling interval inside typeInPage waiting for input text to settle
    await Bun.sleep(25);
  }
  const elapsedMs = Date.now() - started;
  const diag = await page
    .evaluate<{ active: string; hasFocus: boolean }>(
      `({ active: document.activeElement ? document.activeElement.tagName + (document.activeElement.id ? "#" + document.activeElement.id : "") + (typeof document.activeElement.className === "string" && document.activeElement.className.trim() ? "." + document.activeElement.className.trim().split(/\\s+/).join(".") : "") : "null", hasFocus: document.hasFocus() })`,
    )
    .catch(() => ({ active: "unavailable", hasFocus: false }));
  throw new Error(
    `typeInPage timed out waiting for ${JSON.stringify(expected)} after ${elapsedMs}ms (${polls} polls): ${JSON.stringify({
      active: diag.active,
      hasFocus: diag.hasFocus,
      text: observed,
    })}`,
  );
}

/**
 * Waits until `selector` exists in `page` and has non-zero laid-out dimensions (plus an optional
 * animation-frame flush), preventing "exists in DOM, measured before layout" flakes under CI load.
 */
export async function untilLaidOut(
  page: Page,
  selector: string,
  opts: { minWidth?: number; minHeight?: number; frames?: number } = {},
): Promise<boolean> {
  const minW = opts.minWidth ?? 1;
  const minH = opts.minHeight ?? 1;
  const ok = await page.until(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const r = el.getBoundingClientRect(); return r.width >= ${minW} && r.height >= ${minH}; })()`,
  );
  if (!ok) return false;
  const frames = opts.frames ?? 1;
  if (frames > 0) await nextFrames(page, frames);
  return true;
}

/**
 * Waits until `iframe.app-frame` has a non-zero host rect, the OOPIF renderer's `window.innerWidth`
 * matches that host rect (after async Chromium VisualProperties delivery), and `selector` inside the
 * app frame has non-zero laid-out dimensions (`getBoundingClientRect`, `clientWidth`, `scrollWidth`).
 */
export async function untilFrameLaidOut(
  page: Page,
  evalInFrame: <T>(expression: string) => Promise<T>,
  selector: string,
  opts: { minWidth?: number; minHeight?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const minW = opts.minWidth ?? 1;
  const minH = opts.minHeight ?? 1;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const host = await page.evaluate<{ w: number; dpr: number }>(
        `(() => { const r = document.querySelector("iframe.app-frame")?.getBoundingClientRect(); return { w: r && r.width > 0 && r.height > 0 ? Math.round(r.width) : 0, dpr: window.devicePixelRatio || 1 }; })()`,
      );
      if (host.w > 0) {
        const ok = await evalInFrame<boolean>(
          `(() => {
            if (window.innerWidth <= 0 || window.innerHeight <= 0) return false;
            const widthMatches =
              Math.abs(window.innerWidth - ${host.w}) <= 2 ||
              (${host.dpr} > 1 && Math.abs(window.innerWidth * ${host.dpr} - ${host.w}) <= 2);
            if (!widthMatches) return false;
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const cwOk = el instanceof HTMLElement ? el.clientWidth >= ${minW} : true;
            return r.width >= ${minW} && r.height >= ${minH} && cwOk && el.scrollWidth >= ${minW};
          })()`,
        );
        if (ok) return true;
      }
    } catch {}
    // timer-wait: polling interval inside untilFrameLaidOut waiting for OOPIF VisualProperties and element layout
    await Bun.sleep(25);
  }
  return false;
}

/**
 * Waits until `document.activeElement` satisfies `predicate` (a JS expression evaluated in `page`).
 * On timeout, throws naming where focus actually was.
 */
export async function expectFocus(
  page: Page,
  predicate: string,
  opts: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const started = Date.now();
  const deadline = started + timeoutMs;
  for (;;) {
    try {
      if (await page.evaluate<boolean>(`Boolean(${predicate})`)) return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Execution context was destroyed")) throw error;
    }
    if (Date.now() >= deadline) break;
    // timer-wait: polling interval inside expectFocus waiting for a focus effect to run
    await Bun.sleep(25);
  }
  const actual = await page
    .evaluate<string>(
      `(() => {
        const el = document.activeElement;
        if (!el) return "null";
        const id = el.id ? "#" + el.id : "";
        const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).join(".") : "";
        const live = el.getAttribute?.("data-live-id");
        const tree = el.getAttribute?.("data-tree-id");
        const attrs = (live ? \`[data-live-id="\${live}"]\` : "") + (tree ? \`[data-tree-id="\${tree}"]\` : "");
        const txt = (el.textContent ?? "").trim().slice(0, 60);
        return \`\${el.tagName.toLowerCase()}\${id}\${cls}\${attrs}\${txt ? " " + JSON.stringify(txt) : ""}\`;
      })()`,
    )
    .catch(() => "unavailable");
  const label = opts.label ? ` (${opts.label})` : "";
  throw new Error(`expectFocus${label} timed out after ${Date.now() - started}ms waiting for ${predicate}; activeElement was ${actual}`);
}

const SHELL_SIDEBAR_MEDIA = "(min-width: 43.75em) and ((min-height: 31.25em) or ((hover: hover) and (pointer: fine)))";

/** Ready predicate for `resize()` matching `sideBar` in `src/shell/ui/layout.ts`. */
export function shellReady(height: number): string {
  return `innerHeight === ${height} && (!document.querySelector(".shell") || !!document.querySelector(matchMedia(${JSON.stringify(SHELL_SIDEBAR_MEDIA)}).matches ? ".shell.wide" : ".shell.narrow"))`;
}

/**
 * Signs out from the current shell page through You (wide sidebar row, phone You tab, or Leave Focus -> You).
 * Never matches per-session "Sign out <browser>" buttons.
 */
export async function signOut(page: Page): Promise<boolean> {
  const findBtn = `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Sign out" && !b.closest("[data-session-id]"))`;
  if (await page.evaluate<boolean>(`Boolean(${findBtn})`)) {
    await page.evaluate(`(${findBtn}).click()`);
    return true;
  }
  const hasYouNav = await page.evaluate<boolean>(
    `Boolean(document.querySelector(".side-you") || [...document.querySelectorAll("nav button")].find(b => b.getAttribute("aria-label") === "You" || b.textContent?.trim() === "You"))`,
  );
  if (!hasYouNav) {
    const leaveFocus = await page.evaluate<boolean>(
      `(() => { const b = [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === "Leave Focus"); if (!b) return false; b.click(); return true; })()`,
    );
    if (leaveFocus) {
      await page.until(
        `Boolean(document.querySelector(".side-you") || [...document.querySelectorAll("nav button")].find(b => b.getAttribute("aria-label") === "You" || b.textContent?.trim() === "You"))`,
      );
    }
  }
  const opened = await page.evaluate<boolean>(
    `(() => { const b = document.querySelector(".side-you") || [...document.querySelectorAll("nav button")].find(el => el.getAttribute("aria-label") === "You" || el.textContent?.trim() === "You"); if (!b) return false; b.click(); return true; })()`,
  );
  if (!opened) return false;
  if (!(await page.until(`Boolean(${findBtn})`))) return false;
  await page.evaluate(`(${findBtn}).click()`);
  return true;
}

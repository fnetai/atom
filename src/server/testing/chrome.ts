// For tests: a Chrome with no window, driven over its debugging protocol (CDP) with Bun's own
// WebSocket. Used to check the shell as a person's browser draws it (UX8 of
// the-shell-for-people.md). Nothing is installed: the Chrome of the machine is used, where there is one.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLACES = [
  process.env.CHROME_BIN,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
];

/** Where this machine's Chrome is, or null. */
export function chromeOf(): string | null {
  for (const place of PLACES) if (place && existsSync(place)) return place;
  return null;
}

export interface Page {
  /** Sends a command of the protocol and waits for its answer. */
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  /** Evaluates an expression in the page, awaiting it; its value, as JSON gives it. */
  evaluate<T = unknown>(expression: string): Promise<T>;
  /** Goes to an address and waits until the page has loaded. */
  go(url: string): Promise<void>;
  close(): Promise<void>;
}

/** Starts a Chrome with no window and opens a page in it. */
export async function openChrome(chrome: string): Promise<Page> {
  const profile = mkdtempSync(join(tmpdir(), "atom-chrome-"));
  const process_ = Bun.spawn([chrome, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars", "about:blank"], { stdout: "ignore", stderr: "ignore" });
  const file = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !existsSync(file); i++) await Bun.sleep(50);
  if (!existsSync(file)) {
    process_.kill();
    throw new Error("Chrome did not start");
  }
  const port = readFileSync(file, "utf8").split("\n")[0]!;
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const socket = new WebSocket(targets.find(target => target.type === "page")!.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const loaded: (() => void)[] = [];
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id)!;
      waiting.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message}`));
      else resolve(message.result);
    }
    if (message.method === "Page.loadEventFired") for (const done of loaded.splice(0)) done();
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const n = ++id;
      waiting.set(n, { resolve, reject });
      socket.send(JSON.stringify({ id: n, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  return {
    send,
    async evaluate<T>(expression: string): Promise<T> {
      const answer = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      return answer.result.value as T;
    },
    async go(url: string): Promise<void> {
      const done = new Promise<void>(resolve => loaded.push(resolve));
      await send("Page.navigate", { url });
      await done;
    },
    async close(): Promise<void> {
      socket.close();
      process_.kill();
      await process_.exited;
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

// SH4, SH22, UX11: real-Chrome forced-order tests for lazy opening (`src/shell/opening-load.ts`).
// Uses a local `Bun.serve` proxy (matching `shell-same-place.test.ts`) to hold or fail the dynamic
// opening core chunk (`adopt-pane`) deterministically on desktop and phone:
// - Desktop & phone: chunk held back -> cold file press shows `.waiting`, then opens the file.
// - Desktop: folder chosen cold -> chunk arrives (`adoptColdPane`) -> switch to List and back (not stuck).
// - Desktop & phone: chunk fails (500) -> inline `failed` pane with `Try again` -> `Try again` opens the file.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize, showPasswordSignIn, typeInFrame, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
const ADMIN_PASS = "pass-lazy-opening-chrome-2026";
const silentLog: Log = { info() {}, error() {} };
const shellReady = (h: number) => `document.documentElement.clientHeight === ${h}`;

interface SessionCred {
  cookie: string;
  guard: string;
  userId: Id;
}

type ProxyMode = "pass" | "hold" | "fail";

interface ProxyLogEntry {
  seq: number;
  path: string;
  mode: ProxyMode;
  startMs: number;
  endMs: number;
  status: number;
}

interface OpeningProxy {
  port: number;
  origin: string;
  setTargetPort(port: number): void;
  setMode(mode: ProxyMode): void;
  resetCounts(): void;
  held(): boolean;
  servedCount(): number;
  failedCount(): number;
  openReqCount(): number;
  logs(): ProxyLogEntry[];
  release(): void;
  releaseAs(status: 200 | 500): void;
  stop(): void;
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCred; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: new URL(atom.origin).host, ...(opts.headers ?? {}) };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") {
      headers["x-atom-guard"] = opts.session.guard;
      headers.origin ??= atom.origin;
    }
  }
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

function makeOpeningProxy(): OpeningProxy {
  let targetPort = 0;
  let mode: ProxyMode = "pass";
  let isHeld = false;
  let served = 0;
  let failed = 0;
  let openReqs = 0;
  let seq = 0;
  let logEntries: ProxyLogEntry[] = [];
  const waiters: Array<(status: 200 | 500) => void> = [];
  const releaseAs = (status: 200 | 500) => {
    isHeld = false;
    waiters.splice(0).forEach(go => go(status));
  };
  const release = () => releaseAs(200);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/open")) openReqs++;
      const res = await fetch(`http://127.0.0.1:${targetPort}${u.pathname}${u.search}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      });
      if (!u.pathname.endsWith(".js")) return res;
      const body = await res.text();
      const isOpeningFacade = body.includes("adopt-pane");
      if (isOpeningFacade) {
        const entry: ProxyLogEntry = { seq: ++seq, path: u.pathname, mode, startMs: Date.now(), endMs: 0, status: 0 };
        logEntries.push(entry);
        if (mode === "hold") {
          isHeld = true;
          const status = await new Promise<200 | 500>(resolve => waiters.push(resolve));
          entry.endMs = Date.now();
          entry.status = status;
          if (status === 500) {
            failed++;
            return new Response("chunk unavailable", {
              status: 500,
              headers: { "content-type": "text/plain", "cache-control": "no-store" },
            });
          }
          served++;
        } else if (mode === "fail") {
          failed++;
          entry.endMs = Date.now();
          entry.status = 500;
          return new Response("chunk unavailable", {
            status: 500,
            headers: { "content-type": "text/plain", "cache-control": "no-store" },
          });
        } else {
          served++;
          entry.endMs = Date.now();
          entry.status = res.status;
        }
      }
      const next = new Headers(res.headers);
      next.set("cache-control", "no-store");
      next.delete("etag");
      next.delete("content-encoding");
      next.delete("content-length");
      return new Response(body, { status: res.status, headers: next });
    },
  });
  return {
    port: server.port!,
    origin: `http://localhost:${server.port}`,
    setTargetPort(port) {
      targetPort = port;
    },
    setMode(next) {
      mode = next;
      if (next !== "hold") release();
    },
    resetCounts() {
      served = 0;
      failed = 0;
      openReqs = 0;
      seq = 0;
      logEntries = [];
    },
    held: () => isHeld,
    servedCount: () => served,
    failedCount: () => failed,
    openReqCount: () => openReqs,
    logs: () => [...logEntries],
    release,
    releaseAs,
    stop: () => {
      release();
      server.stop(true);
    },
  };
}

async function expectFrameShown(p: Page, proxy: OpeningProxy, label: string): Promise<void> {
  const ok = await p.until(`Boolean(document.querySelector('iframe.app-frame'))`);
  if (ok) return;
  const pane = await p.evaluate<string>(`JSON.stringify({
    path: location.pathname,
    hasIframe: Boolean(document.querySelector('iframe.app-frame')),
    hasWaiting: Boolean(document.querySelector('.waiting')),
    banner: document.querySelector('.banner')?.textContent?.trim() ?? null,
    notice: document.querySelector('.shell-notice')?.textContent?.trim() ?? null,
  })`);
  throw new Error(`Timed out waiting for iframe.app-frame (${label}); pane=${pane}; proxy=${JSON.stringify(proxy.logs())}`);
}

async function waitForProxy(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !check()) {
    // timer-wait: wait for proxy to intercept the lazy opening facade JS chunk
    await Bun.sleep(15);
  }
  if (!check()) throw new Error(`Timed out waiting for ${what}`);
}

async function evalInAppFrame<T>(p: Page, expression: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
  if (!shownSrc) throw new Error("No shown iframe.app-frame");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const target = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (target) {
    const { sessionId } = (await p.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
    try {
      const res = (await p.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as {
        result?: { value: T };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      return res.result!.value;
    } finally {
      await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  const tree = (await p.send("Page.getFrameTree")) as {
    frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
  };
  const frame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
  if (!frame) throw new Error("No iframe found");
  const world = (await p.send("Page.createIsolatedWorld", { frameId: frame.frame.id, worldName: "probe", grantUniveralAccess: false })) as {
    executionContextId: number;
  };
  const res = (await p.send("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: true })) as {
    result?: { value: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  };
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  return res.result!.value;
}

async function signInAt(p: Page, origin: string): Promise<void> {
  await p.go(origin);
  if (await p.evaluate<boolean>(`!!document.querySelector(".home-title")`)) return;
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const inputs = document.querySelectorAll(".sign-in form input");
    const set = (el, val) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], "admin@atom.test");
    set(inputs[1], ${JSON.stringify(ADMIN_PASS)});
  })()`);
  expect(await p.press("Sign in")).toBe(true);
  expect(await p.until(`Boolean(document.querySelector(".home-title"))`)).toBe(true);
}

describe("Chrome availability (lazy opening)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "Chrome is required for lazy opening browser tests in CI");
  });
});

describe.skipIf(chrome === null)("lazy opening forced-order browser checks (SH4, SH22, UX11)", () => {
  let atom: Started;
  let admin: SessionCred;
  let adminDirId: Id;
  let folderId: Id;
  let noteId: Id;
  let otherNoteId: Id;
  let proxy: OpeningProxy;

  beforeAll(async () => {
    proxy = makeOpeningProxy();
    atom = await start(
      testSettings({
        AVIOOS_STORE: ":memory:",
        AVIOOS_PORT: "0",
        AVIOOS_ORIGIN: proxy.origin,
        AVIOOS_HOSTS: `localhost:${proxy.port}`,
      }),
      silentLog,
      { terminal: false },
    );
    proxy.setTargetPort(atom.port);
    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    const adminUserId = setupRes.body.user.id as Id;
    const sess = await atom.kernel.transaction(tx => makeSession(tx, adminUserId, "password"));
    admin = { cookie: `${atom.gate.cookie}=${sess.token}`, guard: guardOf(atom.gate.key, digestOf(sess.token)), userId: adminUserId };
    adminDirId = (await req(atom, "GET", "/api/v1/me", { session: admin })).body.directory as Id;

    folderId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "Notes", type: "atom.folder" } },
      })
    ).body.id as Id;
    noteId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "hello.txt", type: "atom.file.text", text: "lazy opening ok" } },
      })
    ).body.id as Id;
    otherNoteId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "second.txt", type: "atom.file.text", text: "other file ok" } },
      })
    ).body.id as Id;
  });

  afterAll(async () => {
    proxy?.stop();
    await atom?.stop();
  });

  async function withFreshPage(
    viewport: { width: number; height: number; mobile: boolean },
    fn: (p: Page) => Promise<void>,
  ): Promise<void> {
    proxy.setMode("pass");
    proxy.resetCounts();
    const p = await openChrome(chrome!);
    try {
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await signInAt(p, proxy.origin);
      await resize(p, viewport, shellReady(viewport.height));
      await fn(p);
    } finally {
      proxy.setMode("pass");
      await p.close();
    }
  }

  test("desktop: cold file press shows waiting while chunk is held, then opens the file", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      // Navigate directly with the chunk held so prefetchOpening cannot warm the facade first.
      proxy.setMode("hold");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('[data-live-id="${noteId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${noteId}"]')`)).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held on desktop");
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer .waiting'))`)).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(false);

      proxy.release();
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-explorer .waiting'))`)).toBe(false);
    });
  }, 60_000);

  test("desktop: cold folder adopted when chunk arrives clears cleanly when switching to List and back", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("hold");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('[data-live-id="${folderId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${folderId}"]')`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-pane-id="explorer:folder:${folderId}"], .atoms-explorer .explorer-folder, .atoms-explorer .explorer-body'))`)).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held while viewing cold folder");

      proxy.release();
      await waitForProxy(() => proxy.servedCount() >= 1, "opening chunk served for folder adoption");
      await nextFrames(p, 2);

      // Switch to List view (`setOpeningView(false)`) and verify Explorer folder pane is gone.
      expect(await clickWhen(p, `[...document.querySelectorAll('.segmented-btn, button')].find(b => b.textContent?.trim() === "List")`)).toBe(true);
      expect(await p.until(`!document.querySelector('.atoms-explorer') && Boolean(document.querySelector('[data-live-id="${noteId}"]'))`)).toBe(true);

      // Switch back to Explorer and open hello.txt cleanly (no stuck folder pane).
      expect(await clickWhen(p, `[...document.querySelectorAll('.segmented-btn, button')].find(b => b.textContent?.trim() === "Explorer")`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
    });
  }, 60_000);

  test("desktop: chunk failure shows inline failed pane with Try again and retry opens the file", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      await waitForProxy(() => proxy.failedCount() >= 1, "opening chunk failed on desktop");
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.atoms-explorer .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.shell-notice'))`)).toBe(false);

      proxy.setMode("pass");
      expect(
        await clickWhen(p, `[...document.querySelectorAll('.atoms-explorer .banner button')].find(b => b.textContent?.trim() === "Try again")`),
      ).toBe(true);
      await expectFrameShown(p, proxy, "desktop Try again");
    });
  }, 60_000);

  test("desktop: pressing a file while its failing classify is held shows waiting and opens the file once retry passes", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      // classifyChunkFailure() is the only caller of fetch("/") in src/shell/, so hold "/" deterministically.
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__releaseClassifies = [];
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (new URL(u, location.origin).pathname === "/") {
            return new Promise(resolve => { window.__releaseClassifies.push(() => resolve(orig(input, init))); });
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      expect(await p.until(`window.__releaseClassifies.length >= 1`)).toBe(true);

      proxy.setMode("hold");
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      await p.evaluate(`window.__releaseClassifies.splice(0).forEach(fn => fn())`);
      await waitForProxy(() => proxy.held(), "opening chunk held during retry after held classify");
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer .waiting'))`)).toBe(true);
      proxy.release();
      await expectFrameShown(p, proxy, "desktop press during held classify");
    });
  }, 60_000);

  test("desktop: failed Explorer file does not re-walk by itself, and moving away and back retries", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      // Observe UI state transitions instead of network counts so async prefetchOpening()/Inspector calls cannot race the check.
      await p.evaluate(`(() => {
        window.__explorerStates = [];
        const record = () => {
          const root = document.querySelector('.atoms-explorer');
          if (!root) return;
          const hasWaiting = Boolean(root.querySelector('.waiting'));
          const hasFailed = [...root.querySelectorAll('.banner')].some(b => b.textContent?.includes("Something didn’t load. Try again."));
          const state = hasWaiting ? "waiting" : hasFailed ? "failed" : null;
          if (!state) return;
          const arr = window.__explorerStates;
          if (arr[arr.length - 1] !== state) arr.push(state);
        };
        const root = document.querySelector('.atoms-explorer');
        if (root) {
          record();
          new MutationObserver(record).observe(root, { childList: true, subtree: true, characterData: true });
        }
      })()`);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.atoms-explorer .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);
      // Recover the server and confirm AtomsExplorer does not re-walk or open by itself.
      proxy.setMode("pass");
      await nextFrames(p, 4);
      // timer-wait: confirm AtomsExplorer does not re-walk or open by itself even after the server recovers
      await Bun.sleep(150);
      const states = await p.evaluate<string[]>(`window.__explorerStates`);
      const hadFailedThenWaiting = states.some((s, i) => s === "failed" && states[i + 1] === "waiting");
      expect(hadFailedThenWaiting).toBe(false);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(false);
      expect(
        await p.evaluate<boolean>(
          `Boolean([...document.querySelectorAll('.atoms-explorer .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);

      // Now move to folder via row click and return to noteId -> loads cleanly.
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${folderId}"]')`)).toBe(true);
      expect(await p.until(`!document.querySelector('.atoms-explorer .banner')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      await expectFrameShown(p, proxy, "desktop move away and back");
    });
  }, 60_000);

  test("desktop: clicking another file while A is classifying opens B and A's late failure never paints over B", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')) && Boolean(document.querySelector('.atoms-explorer [data-live-id="${otherNoteId}"]'))`)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__releaseClassifies = [];
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (new URL(u, location.origin).pathname === "/") {
            return new Promise(resolve => { window.__releaseClassifies.push(() => resolve(orig(input, init))); });
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      expect(await p.until(`window.__releaseClassifies.length >= 1`)).toBe(true);

      proxy.setMode("pass");
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${otherNoteId}"]')`)).toBe(true);
      await expectFrameShown(p, proxy, "desktop click B while A classifying");
      await p.evaluate(`window.__releaseClassifies.splice(0).forEach(fn => fn())`);
      await nextFrames(p, 4);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-explorer .banner.failure'))`)).toBe(false);
    });
  }, 60_000);

  test("desktop: Explorer file failed, server well again, Open opens it with one press", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.atoms-explorer .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);

      proxy.setMode("pass");
      // Double-click the failed Explorer row to run openAtom -> AtomsOpenSurface.
      await p.evaluate(`document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer.open-surface'))`)).toBe(true);
      await expectFrameShown(p, proxy, "desktop Explorer Open after failed");
    });
  }, 60_000);

  test("phone: cold file press shows waiting while chunk is held, then opens the file", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } });
    await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
      proxy.setMode("hold");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "hello.txt")`)).toBe(true);
      expect(
        await clickWhen(p, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("hello.txt"))`),
      ).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held on phone");
      expect(await p.until(`Boolean(document.querySelector('.phone-read .waiting'))`)).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(false);

      proxy.release();
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.phone-read .waiting'))`)).toBe(false);
    });
  }, 60_000);

  test("phone: chunk failure shows inline failed pane with Try again and retry opens the file", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } });
    await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "hello.txt")`)).toBe(true);
      expect(
        await clickWhen(p, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("hello.txt"))`),
      ).toBe(true);
      await waitForProxy(() => proxy.failedCount() >= 1, "opening chunk failed on phone");
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.phone-read .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.shell-notice'))`)).toBe(false);

      proxy.setMode("pass");
      expect(
        await clickWhen(p, `[...document.querySelectorAll('.phone-read .banner button')].find(b => b.textContent?.trim() === "Try again")`),
      ).toBe(true);
      await expectFrameShown(p, proxy, "phone Try again");
    });
  }, 60_000);

  test("phone: file failed, Back, and second tap opens it with one press", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } });
    await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "hello.txt")`)).toBe(true);
      expect(
        await clickWhen(p, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("hello.txt"))`),
      ).toBe(true);
      await waitForProxy(() => proxy.failedCount() >= 1, "opening chunk failed on phone before Back");
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.phone-read .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);

      proxy.setMode("pass");
      expect(await clickWhen(p, `document.querySelector('.phone-read .top-bar button.back')`)).toBe(true);
      expect(await p.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "hello.txt")`)).toBe(true);
      expect(
        await clickWhen(p, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("hello.txt"))`),
      ).toBe(true);
      await expectFrameShown(p, proxy, "phone Back and second tap");
    });
  }, 60_000);

  test("phone: direct link to a failing file does not flash failed -> waiting -> failed", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } });
    await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__phonePaneStates = [];
          const record = () => {
            const read = document.querySelector('.phone-read');
            if (!read) return;
            const hasWaiting = Boolean(read.querySelector('.waiting'));
            const hasFailed = [...read.querySelectorAll('.banner')].some(b => b.textContent?.includes("Something didn’t load. Try again."));
            const state = hasWaiting ? "waiting" : hasFailed ? "failed" : null;
            if (!state) return;
            const arr = window.__phonePaneStates;
            if (arr[arr.length - 1] !== state) arr.push(state);
          };
          const mo = new MutationObserver(record);
          const start = () => {
            record();
            mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
          };
          if (document.documentElement) start();
          else document.addEventListener('DOMContentLoaded', start, { once: true });
        })()`,
      });
      proxy.setMode("fail");
      await p.go(`${proxy.origin}/atoms/${noteId}`);
      expect(
        await p.until(
          `Boolean([...document.querySelectorAll('.phone-read .banner')].find(b => b.textContent?.includes("Something didn’t load. Try again.")))`,
        ),
      ).toBe(true);
      await nextFrames(p, 4);
      // timer-wait: confirm direct-link PhoneRead does not re-fire after failure
      await Bun.sleep(150);
      const states = await p.evaluate<string[]>(`window.__phonePaneStates`);
      const hadFailedThenWaiting = states.some((s, i) => s === "failed" && states[i + 1] === "waiting");
      expect(hadFailedThenWaiting).toBe(false);
      expect(states.at(-1)).toBe("failed");
    });
  }, 60_000);

  test("phone: file press joining a held prefetch that fails with 500 retries once and opens the file", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } });
    await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
      proxy.setMode("hold");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "hello.txt")`)).toBe(true);
      // Wait for the idle prefetch request itself to be held before pressing the file.
      await waitForProxy(() => proxy.held(), "prefetch chunk held on phone");
      expect(
        await clickWhen(p, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("hello.txt"))`),
      ).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('.phone-read .waiting'))`)).toBe(true);

      // Flip proxy to pass without auto-releasing the held prefetch, then fail the held prefetch with 500.
      const heldBefore = proxy.logs().filter(l => l.endMs === 0).length;
      expect(heldBefore).toBeGreaterThanOrEqual(1);
      // Record any `.banner` element appearing between the 500 and the frame so the test proves no blink.
      await p.evaluate<void>(`(() => {
        const w = window;
        w.__sawBanner = Boolean(document.querySelector('.banner'));
        w.__bannerObserver = new MutationObserver(() => {
          if (document.querySelector('.banner')) w.__sawBanner = true;
        });
        w.__bannerObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      })()`);
      try {
        // Set mode directly via pass + fail held waiters by calling releaseAs(500) before releasing waiters inside setMode.
        proxy.releaseAs(500);
        proxy.setMode("pass");
        await expectFrameShown(p, proxy, "phone joined failing prefetch retry");
        const sawBanner = await p.evaluate<boolean>(`Boolean(window.__sawBanner)`);
        expect(sawBanner).toBe(false);
      } finally {
        await p.evaluate<void>(`(() => { window.__bannerObserver?.disconnect(); delete window.__bannerObserver; })()`);
      }
    });
  }, 60_000);

  test("desktop: leaving to Home while chunk is held cancels cold file press (no iframe, no /open)", async () => {
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "explorer" } });
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("hold");
      await p.go(`${proxy.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('.atoms-explorer [data-live-id="${noteId}"]'))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-explorer [data-live-id="${noteId}"]')`)).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held before leaving to Home");

      // Leave to Home before the chunk arrives.
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-bar a, .side-bar button')].find(el => el.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('.home-title'))`)).toBe(true);

      proxy.release();
      await waitForProxy(() => proxy.servedCount() >= 1, "opening chunk served after leaving to Home");
      await nextFrames(p, 4);
      // timer-wait: confirm an open request or iframe does not appear after leaving to Home
      await Bun.sleep(150);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(false);
      expect(proxy.openReqCount()).toBe(0);
    });
  }, 60_000);

  test("desktop: New note from Home while chunk is held still opens in Edit mode after chunk arrives", async () => {
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      // Hold the lazy opening facade while still on Home before pressing New note.
      proxy.setMode("hold");
      expect(await clickWhen(p, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "New note")`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('dialog[open] input'))`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Create")`)).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held after New note from Home");

      proxy.release();
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
      // In Edit mode the editor action button reads "Done" rather than "Edit".
      expect(
        await p.until(
          `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Done") && ![...document.querySelectorAll('.top-bar button, .explorer-head button')].some(b => b.textContent?.trim() === "Edit")`,
        ),
      ).toBe(true);
      await expectFocus(p, `document.activeElement === document.querySelector("iframe.app-frame")`, {
        label: "editor frame focused after cold New note",
      });
      // Prove the iframe is real and accepts typing without clicking inside it.
      let cmReady = false;
      const cmDeadline = Date.now() + 8_000;
      while (Date.now() < cmDeadline) {
        try {
          cmReady = await evalInAppFrame<boolean>(p, `!!document.activeElement?.classList?.contains("cm-content")`);
          if (cmReady) break;
        } catch {}
        // timer-wait: polling interval waiting for lazy CodeMirror editor inside sandboxed iframe to focus
        await Bun.sleep(50);
      }
      expect(cmReady).toBe(true);
      const typed = await typeInFrame(p, expr => evalInAppFrame(p, expr), "hello lazy");
      expect(typed.text).toContain("hello lazy");
    });
  }, 60_000);

  test("desktop: moving focus to Hide side bar while chunk is held keeps focus off the editor after cold New note", async () => {
    await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
      proxy.setMode("hold");
      expect(await clickWhen(p, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "New note")`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector('dialog[open] input'))`)).toBe(true);
      await p.evaluate(`(() => {
        const input = document.querySelector('dialog[open] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "focus-check.md");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Create")`)).toBe(true);
      await waitForProxy(() => proxy.held(), "opening chunk held after New note before moving focus");

      await p.evaluate(`document.querySelector('button[aria-label="Hide side bar"]')?.focus()`);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Hide side bar"`, {
        label: "Hide side bar focused while chunk held",
      });

      proxy.release();
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
      expect(
        await p.until(
          `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Done") && ![...document.querySelectorAll('.top-bar button, .explorer-head button')].some(b => b.textContent?.trim() === "Edit")`,
        ),
      ).toBe(true);
      let cmMounted = false;
      const cmDeadline = Date.now() + 8_000;
      while (Date.now() < cmDeadline) {
        try {
          cmMounted = await evalInAppFrame<boolean>(p, `document.querySelector(".cm-content") !== null`);
          if (cmMounted) break;
        } catch {}
        // timer-wait: polling interval waiting for CodeMirror editor inside sandboxed iframe to mount
        await Bun.sleep(50);
      }
      expect(cmMounted).toBe(true);
      // timer-wait: confirm editor-ready does not steal focus from Hide side bar
      await Bun.sleep(150);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Hide side bar"`, {
        label: "Hide side bar keeps focus after cold New note editor-ready",
      });
    });
  }, 60_000);
});

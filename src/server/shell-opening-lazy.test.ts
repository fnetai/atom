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
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize, showPasswordSignIn, type Page } from "./testing/chrome";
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

interface OpeningProxy {
  origin: string;
  setMode(mode: ProxyMode): void;
  resetCounts(): void;
  held(): boolean;
  servedCount(): number;
  failedCount(): number;
  openReqCount(): number;
  release(): void;
  stop(): void;
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCred; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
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

function makeOpeningProxy(atom: Started): OpeningProxy {
  let mode: ProxyMode = "pass";
  let isHeld = false;
  let served = 0;
  let failed = 0;
  let openReqs = 0;
  const waiters: Array<() => void> = [];
  const release = () => {
    isHeld = false;
    waiters.splice(0).forEach(go => go());
  };
  const rewriteCsp = (headers: Headers): boolean => {
    const csp = headers.get("content-security-policy");
    if (csp === null || !csp.includes(atom.origin)) return false;
    headers.set("content-security-policy", csp.replaceAll(atom.origin, `http://localhost:${server.port}`));
    return true;
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/open")) openReqs++;
      const headers = new Headers(req.headers);
      headers.set("host", `localhost:${atom.port}`);
      if (headers.get("origin") === `http://localhost:${server.port}`) headers.set("origin", atom.origin);
      const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      });
      if (!u.pathname.endsWith(".js")) {
        const next = new Headers(res.headers);
        if (!rewriteCsp(next)) return res;
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: next });
      }
      const body = await res.text();
      const isOpeningFacade = body.includes("adopt-pane");
      if (isOpeningFacade) {
        if (mode === "hold") {
          isHeld = true;
          await new Promise<void>(resolve => waiters.push(resolve));
          served++;
        } else if (mode === "fail") {
          failed++;
          return new Response("chunk unavailable", {
            status: 500,
            headers: { "content-type": "text/plain", "cache-control": "no-store" },
          });
        } else {
          served++;
        }
      }
      const next = new Headers(res.headers);
      rewriteCsp(next);
      next.set("cache-control", "no-store");
      next.delete("etag");
      next.delete("content-encoding");
      next.delete("content-length");
      return new Response(body, { status: res.status, headers: next });
    },
  });
  return {
    origin: `http://localhost:${server.port}`,
    setMode(next) {
      mode = next;
      if (next !== "hold") release();
    },
    resetCounts() {
      served = 0;
      failed = 0;
      openReqs = 0;
    },
    held: () => isHeld,
    servedCount: () => served,
    failedCount: () => failed,
    openReqCount: () => openReqs,
    release,
    stop: () => {
      release();
      server.stop(true);
    },
  };
}

async function waitForProxy(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !check()) {
    // timer-wait: wait for proxy to intercept the lazy opening facade JS chunk
    await Bun.sleep(15);
  }
  if (!check()) throw new Error(`Timed out waiting for ${what}`);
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
  let proxy: OpeningProxy;

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, { terminal: false });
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

    proxy = makeOpeningProxy(atom);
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
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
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
      expect(await p.until(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);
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
    });
  }, 60_000);
});

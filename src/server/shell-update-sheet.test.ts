// SH4, SH22, SC3, DI9, UX4, PA7: forced-order Chrome checks for lazy-loaded `update-sheet.tsx`
// in Settings and Atoms Columns. Starts Atom with `AVIOOS_ORIGIN` + `AVIOOS_HOSTS` equal to the
// proxy address so CSP and `Origin` checks run identically to production without header rewriting.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import type { Log } from "./serve";
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, openChrome, requireChromeInCi, resize, showPasswordSignIn, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const log: Log = { info: () => {}, error: () => {} };
const PASS = "pass-update-sheet-test-2026-long";
const CHANGES_40 = Array.from({ length: 40 }, (_, i) => `- Something is better, number ${i + 1}.`).join("\n");
const PICS_DIR = process.env.UPDATE_SHEET_PICS_DIR;

type ProxyMode = "pass" | "hold" | "fail";

interface UpdateProxy {
  origin: string;
  port: number;
  setMode: (mode: ProxyMode) => void;
  release: () => void;
  releaseAndFail: () => void;
  heldCount: () => number;
  askedCount: () => number;
  failedCount: () => number;
  resetCounts: () => void;
  stop: () => void;
}

function makeUpdateProxy(targetPort: () => number): UpdateProxy {
  let mode: ProxyMode = "pass";
  let asked = 0;
  let failed = 0;
  const waiters: Array<() => void> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/system/update" && req.method === "GET") {
        return Response.json({
          current: "1.0.0",
          can_update: true,
          available: { version: "1.1.0", channel: "stable", changes: CHANGES_40 },
          checked_at: new Date().toISOString(),
        });
      }
      const upstream = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${targetPort()}`);
      const headers = new Headers(req.headers);
      headers.set("host", `localhost:${server.port}`);
      const res = await fetch(upstream, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      });
      if (!url.pathname.endsWith(".js")) return res;
      const body = await res.text();
      if (body.includes("avioos is already up to date.")) {
        asked++;
        if (mode === "hold") {
          await new Promise<void>(resolve => waiters.push(resolve));
        }
        if (mode === "fail") {
          failed++;
          return new Response("/* update sheet failed */", {
            status: 500,
            headers: { "content-type": "application/javascript", "cache-control": "no-store" },
          });
        }
      }
      const outHeaders = new Headers(res.headers);
      outHeaders.set("cache-control", "no-store");
      outHeaders.delete("etag");
      outHeaders.delete("content-encoding");
      outHeaders.delete("content-length");
      return new Response(body, { status: res.status, headers: outHeaders });
    },
  });

  const port = server.port!;
  return {
    origin: `http://localhost:${port}`,
    port,
    setMode(next) {
      mode = next;
      if (next === "pass") {
        for (const fn of waiters.splice(0)) fn();
      }
    },
    release() {
      mode = "pass";
      for (const fn of waiters.splice(0)) fn();
    },
    releaseAndFail() {
      mode = "fail";
      for (const fn of waiters.splice(0)) fn();
    },
    heldCount: () => waiters.length,
    askedCount: () => asked,
    failedCount: () => failed,
    resetCounts() {
      asked = 0;
      failed = 0;
    },
    stop() {
      for (const fn of waiters.splice(0)) fn();
      server.stop(true);
    },
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    // timer-wait: polling interval waiting for proxy chunk hold/fail state
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function nextFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(
    `new Promise(resolve => { let n = ${count}; const tick = () => (--n <= 0 ? resolve(undefined) : requestAnimationFrame(tick)); requestAnimationFrame(tick); })`,
  );
}

async function savePic(page: Page, name: string): Promise<void> {
  if (!PICS_DIR) return;
  mkdirSync(PICS_DIR, { recursive: true });
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  await Bun.write(`${PICS_DIR}/${name}.png`, Buffer.from(shot.data, "base64"));
}

const chrome = chromeOf();
describe("Chrome availability (lazy update sheet)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "shell-update-sheet.test.ts: Chrome is required in CI full tier");
  });
});

if (chrome !== null) {
  describe("lazy UpdateSheet host state in Settings and Columns (SH4, DI9, PA7)", () => {
    let atom: Started;
    let proxy: UpdateProxy;
    let adminCookie = "";
    let adminGuard = "";
    let adminDir = "";

    const apiReq = async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = {
        host: `localhost:${proxy.port}`,
        origin: proxy.origin,
        cookie: adminCookie,
        "x-atom-guard": adminGuard,
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };

    const withFreshPage = async (size: { width: number; height: number; mobile: boolean }, fn: (p: Page) => Promise<void>) => {
      const p = await openChrome(chrome);
      try {
        await p.send("Network.enable");
        await p.send("Network.setCacheDisabled", { cacheDisabled: true });
        await p.go(proxy.origin);
        await resize(p, size, `document.documentElement.clientHeight === ${size.height}`);
        await showPasswordSignIn(p);
        await p.evaluate(`(() => {
          const inputs = document.querySelectorAll(".sign-in form input");
          const set = (el, v) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          set(inputs[0], "admin@atom.test");
          set(inputs[1], ${JSON.stringify(PASS)});
        })()`);
        await p.press("Sign in");
        expect(await p.until(`Boolean(document.querySelector(".home-title"))`)).toBe(true);
        await fn(p);
      } finally {
        await p.close();
      }
    };

    beforeAll(async () => {
      let targetPort = 0;
      proxy = makeUpdateProxy(() => targetPort);
      atom = await start(
        testSettings({
          AVIOOS_STORE: ":memory:",
          AVIOOS_PORT: "0",
          AVIOOS_ORIGIN: proxy.origin,
          AVIOOS_HOSTS: `localhost:${proxy.port}`,
        }),
        log,
        { terminal: false },
      );
      targetPort = atom.port;
      const setupRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
        method: "POST",
        headers: { host: `localhost:${proxy.port}`, origin: proxy.origin, "content-type": "application/json" },
        body: JSON.stringify({ code: atom.gate.setup!.code, name: "admin@atom.test", password: PASS }),
      });
      const setupData = (await setupRes.json()) as { user: { id: string } };
      const sess = await atom.kernel.transaction(tx => makeSession(tx, setupData.user.id, "password"));
      adminCookie = `${atom.gate.cookie}=${sess.token}`;
      adminGuard = guardOf(atom.gate.key, digestOf(sess.token));
      const meData = (await apiReq("GET", "/api/v1/me")).data as { directory: string };
      adminDir = meData.directory;
      await apiReq("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "Notes", type: "atom.folder" } });
      await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "columns", show_system_atoms: true });
    }, 60_000);

    beforeEach(() => {
      proxy.setMode("pass");
      proxy.resetCounts();
    });

    afterAll(async () => {
      proxy?.stop();
      await atom?.stop();
    });

    test("phone (390x844): long change list failure stays visible above tab bar, keeps focus on Update, and second press opens sheet", async () => {
      await withFreshPage({ width: 390, height: 844, mobile: true }, async p => {
        proxy.setMode("hold");
        await p.go(`${proxy.origin}/settings/updates`);
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary"))`)).toBe(true);

        // Press Update and confirm button enters busy state without a separate .waiting box.
        expect(await clickWhen(p, `document.querySelector(".settings-version-card .button.primary")`, { focus: true })).toBe(true);
        await waitFor(() => proxy.heldCount() >= 1, "update sheet chunk held on phone");
        expect(await p.until(`document.querySelector(".settings-version-card .button.primary")?.getAttribute("aria-busy") === "true"`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary .spinner"))`)).toBe(true);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .waiting"))`)).toBe(false);
        await savePic(p, "settings-390-waiting");

        // Fail the chunk and verify inline failure banner (no button inside) is visible above tab bar.
        proxy.releaseAndFail();
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .banner.failure"))`)).toBe(true);
        await nextFrames(p, 2);
        const geom = await p.evaluate<{ bannerTop: number; bannerBottom: number; tabTop: number; hasBtn: boolean; text: string }>(`(() => {
          const b = document.querySelector(".settings-version-card .banner.failure").getBoundingClientRect();
          const t = document.querySelector(".tab-bar").getBoundingClientRect();
          return {
            bannerTop: Math.round(b.top),
            bannerBottom: Math.round(b.bottom),
            tabTop: Math.round(t.top),
            hasBtn: Boolean(document.querySelector(".settings-version-card .banner.failure button")),
            text: document.querySelector(".settings-version-card .banner.failure").textContent.trim(),
          };
        })()`);
        expect(geom.hasBtn).toBe(false);
        expect(geom.text).toBe("Something didn’t load. Try again.");
        expect(geom.bannerTop).toBeGreaterThanOrEqual(0);
        expect(geom.bannerBottom).toBeLessThanOrEqual(geom.tabTop);
        await expectFocus(p, `document.activeElement === document.querySelector(".settings-version-card .button.primary")`, {
          label: "Update button kept focus after chunk failure",
        });
        await savePic(p, "settings-390-failed");

        // Second press on Update retries and opens the sheet cleanly; Escape returns focus to Update.
        proxy.setMode("pass");
        expect(await clickWhen(p, `document.querySelector(".settings-version-card .button.primary")`, { focus: true })).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(true);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".settings-version-card .banner.failure"))`)).toBe(false);
        await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        await expectFocus(p, `document.activeElement === document.querySelector(".settings-version-card .button.primary")`, {
          label: "Update button regained focus after Escape",
        });
      });
    }, 60_000);

    test("desktop (1280x800): Settings pane height stays fixed while waiting/failed, second press during load is ignored, and leaving to Apps clears banner", async () => {
      await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
        proxy.setMode("hold");
        await p.go(`${proxy.origin}/settings/updates`);
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary"))`)).toBe(true);
        const beforeHeight = await p.evaluate<number>(`Math.round(document.querySelector(".ld-split").getBoundingClientRect().height)`);

        expect(await clickWhen(p, `document.querySelector(".settings-version-card .button.primary")`, { focus: true })).toBe(true);
        await waitFor(() => proxy.heldCount() >= 1, "update sheet chunk held on desktop");
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary .spinner"))`)).toBe(true);
        const waitingHeight = await p.evaluate<number>(`Math.round(document.querySelector(".ld-split").getBoundingClientRect().height)`);
        expect(waitingHeight).toBe(beforeHeight);
        await savePic(p, "settings-1280-waiting");

        // Second press while loading starts no second fetch.
        const askedWhileHeld = proxy.askedCount();
        await p.evaluate(`document.querySelector(".settings-version-card .button.primary").click()`);
        await nextFrames(p, 2);
        expect(proxy.askedCount()).toBe(askedWhileHeld);

        // Fail and confirm pane height unchanged + banner visible + no button in banner.
        proxy.releaseAndFail();
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .banner.failure"))`)).toBe(true);
        await nextFrames(p, 2);
        const failedHeight = await p.evaluate<number>(`Math.round(document.querySelector(".ld-split").getBoundingClientRect().height)`);
        expect(failedHeight).toBe(beforeHeight);
        await savePic(p, "settings-1280-failed");

        // Leaving Updates for Apps clears the failure banner (and returning to Updates has no stale banner).
        expect(await clickWhen(p, `[...document.querySelectorAll(".ld-entry")].find(b => b.textContent?.includes("Apps"))`)).toBe(true);
        expect(await p.until(`location.pathname === "/settings/apps"`)).toBe(true);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .banner.failure"))`)).toBe(false);
        expect(await clickWhen(p, `[...document.querySelectorAll(".ld-entry")].find(b => b.textContent?.includes("Updates"))`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary"))`)).toBe(true);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .banner.failure"))`)).toBe(false);
      });
    }, 60_000);

    test("desktop (1280x800): Columns update row appears on its own, shows inline spinner and banner, and retries cleanly", async () => {
      await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
        proxy.setMode("hold");
        await p.go(`${proxy.origin}/atoms/${adminDir}`);
        // Must appear on its own without clicking another row (useSystemUpdateState signal subscription fix).
        expect(
          await p.until(`[...document.querySelectorAll(".first-level .col-row")].some(r => r.textContent?.trim() === "avioos 1.1.0 is out")`),
        ).toBe(true);

        const updRow = `[...document.querySelectorAll(".first-level .col-row")].find(r => r.textContent?.trim() === "avioos 1.1.0 is out")`;
        expect(await clickWhen(p, updRow, { focus: true })).toBe(true);
        await waitFor(() => proxy.heldCount() >= 1, "update sheet chunk held in Columns");
        expect(await p.until(`Boolean((${updRow})?.querySelector(".spinner"))`)).toBe(true);
        await savePic(p, "columns-1280-waiting");

        proxy.releaseAndFail();
        expect(await p.until(`Boolean(document.querySelector(".first-level .banner.failure"))`)).toBe(true);
        // Banner sits directly after the update row and above the Bin separator.
        const orderOk = await p.evaluate<boolean>(`(() => {
          const children = [...document.querySelector(".first-level").children];
          const bIdx = children.findIndex(el => el.querySelector?.(".banner.failure"));
          const sepIdx = children.findIndex(el => el.classList.contains("bin-nav-sep"));
          return bIdx >= 0 && sepIdx > bIdx;
        })()`);
        expect(orderOk).toBe(true);
        await savePic(p, "columns-1280-failed");

        proxy.setMode("pass");
        expect(await clickWhen(p, updRow, { focus: true })).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(true);
        // Close with Escape (returns focus to update row), open a second cached time, close again,
        // then confirm a subsequent Delete sheet on another item does not hijack focus back to the update row.
        await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        await expectFocus(p, `document.activeElement === (${updRow})`, { label: "update row regained focus after Escape" });

        expect(await clickWhen(p, updRow, { focus: true })).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(true);
        await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        await expectFocus(p, `document.activeElement === (${updRow})`, { label: "update row regained focus after cached Escape" });

        const notesRow = `[...document.querySelectorAll(".col-row[data-live-id]")].find(r => r.textContent?.trim() === "Notes")`;
        expect(await clickWhen(p, notesRow, { focus: true })).toBe(true);
        await expectFocus(p, `document.activeElement === (${notesRow})`, { label: "Notes row focused before F2" });
        await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(true);
        await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        await expectFocus(p, `document.activeElement === (${notesRow})`, { label: "Notes row kept focus after Rename Escape" });
      });
    }, 60_000);

    test("SC3: update sheet load succeeding after sign-out opens nothing", async () => {
      await withFreshPage({ width: 1280, height: 800, mobile: false }, async p => {
        proxy.setMode("hold");
        await p.go(`${proxy.origin}/settings/updates`);
        expect(await p.until(`Boolean(document.querySelector(".settings-version-card .button.primary"))`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector(".settings-version-card .button.primary")`, { focus: true })).toBe(true);
        await waitFor(() => proxy.heldCount() >= 1, "update sheet chunk held before sign-out");

        // Sign out via You in the sidebar before the chunk resolves.
        expect(await clickWhen(p, `document.querySelector('.side-bar a[href="/you"], .side-bar button[aria-label*="You"]')`)).toBe(true);
        expect(await p.until(`Boolean([...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Sign out"))`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Sign out")`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector(".sign-in"))`)).toBe(true);

        proxy.release();
        await nextFrames(p, 4);
        // timer-wait: confirm an update sheet dialog does not appear after sign-out
        await Bun.sleep(150);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(false);
      });
    }, 60_000);
  });
}

// Chrome box-equality test proving the permanent Focus wrapper (.focus-desk / .focus-sheet)
// changes no layout box when Focus is off across 1440x900, 820x1180, and 390x844 on Home,
// Atoms, an open file, and Waiting — and with both update banner and Atoms notice banner shown,
// keeping exact banner DOM nodes through Focus exit.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  type Page,
} from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "Focus wrapper box equality: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-focus-wrapper-password-123" };

interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface Snapshot {
  deskDisplay: string;
  sheetDisplay: string;
  sheetSize: { width: number; height: number } | null;
  main: RectBox | null;
  bar: RectBox | null;
  updateBanner: RectBox | null;
  viewBanner: RectBox | null;
  frameHost: RectBox | null;
  pane: RectBox | null;
  footer: RectBox | null;
}

let atom: Started;
let page: Page | null = null;
let origin = "";
let adaId: Id;
let adaCookie = "";
let adaGuard = "";
let folderId: Id;
let fileId: Id;
let tempFolderId: Id;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: res.status, data: { raw: text } };
  }
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}

async function waitLayoutSettled(p: Page): Promise<void> {
  await nextFrames(p, 3);
  expect(
    await p.until(
      `document.querySelector(".split-animating") === null && document.getAnimations().every(a => a.playState !== "running" || !(a instanceof CSSTransition))`,
    ),
    "layout transitions settled",
  ).toBe(true);
}

async function measure(p: Page): Promise<Snapshot> {
  return await p.evaluate<Snapshot>(`(() => {
    const box = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const desk = document.querySelector(".focus-desk");
    const sheet = document.querySelector(".focus-sheet");
    const sr = sheet ? sheet.getBoundingClientRect() : null;
    return {
      deskDisplay: desk ? getComputedStyle(desk).display : "missing",
      sheetDisplay: sheet ? getComputedStyle(sheet).display : "missing",
      sheetSize: sr ? { width: sr.width, height: sr.height } : null,
      main: box(".main"),
      bar: box(".top-bar"),
      updateBanner: box(".shell-update-banner"),
      viewBanner: box(".focus-sheet .banner"),
      frameHost: box(".frame-host"),
      pane: box(".focus-sheet > .pane") ?? box(".atoms-explorer") ?? box(".app-frame-box") ?? box(".phone-read-body") ?? box(".waiting-view"),
      footer: box(".tab-bar") ?? box(".phone-read-bar") ?? box(".side-bar"),
    };
  })()`);
}

async function unwrapAndMeasure(p: Page): Promise<Snapshot> {
  return await p.evaluate<Snapshot>(`(() => {
    const main = document.querySelector(".main");
    const desk = document.querySelector(".focus-desk");
    const sheet = document.querySelector(".focus-sheet");
    const frameHost = document.querySelector(".frame-host");
    const addedRules = [];
    if (main && desk && sheet) {
      // Restore pre-wrapper .main > .pane CSS via CSSOM (inline <style> is blocked by style-src 'self').
      const css = [...document.styleSheets].find(s => s.href?.startsWith(location.origin));
      if (!css) throw new Error("Missing same-origin stylesheet");
      for (const rule of [
        ".main > .pane { flex: 1; min-width: 0; }",
      ]) {
        addedRules.push([css, css.insertRule(rule, css.cssRules.length)]);
      }
      const ref = frameHost ?? null;
      for (const child of [...sheet.children]) {
        main.insertBefore(child, ref);
      }
      desk.remove();
      void main.offsetHeight;
    }
    const box = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const snap = {
      deskDisplay: "unwrapped",
      sheetDisplay: "unwrapped",
      sheetSize: null,
      main: box(".main"),
      bar: box(".top-bar"),
      updateBanner: box(".shell-update-banner"),
      viewBanner: box(".main .banner:not(.shell-update-banner .banner)"),
      frameHost: box(".frame-host"),
      pane: box(".main > .pane") ?? box(".atoms-explorer") ?? box(".app-frame-box") ?? box(".phone-read-body") ?? box(".waiting-view"),
      footer: box(".tab-bar") ?? box(".phone-read-bar") ?? box(".side-bar"),
    };
    for (let i = addedRules.length - 1; i >= 0; i--) {
      const [css, idx] = addedRules[i];
      css.deleteRule(idx);
    }
    return snap;
  })()`);
}

function expectSameBox(label: string, before: RectBox | null, after: RectBox | null): void {
  if (before === null && after === null) return;
  expect(after, `${label} presence`).not.toBeNull();
  expect(before, `${label} presence`).not.toBeNull();
  for (const key of ["left", "top", "right", "bottom", "width", "height"] as const) {
    expect(Math.abs(before![key] - after![key]), `${label}.${key}: ${before![key]} vs ${after![key]}`).toBeLessThanOrEqual(0.5);
  }
}

async function triggerRealUpdateBanner(p: Page, trigger: "sites" | "find"): Promise<void> {
  await p.send("Network.enable");
  await p.evaluate(`(() => {
    window.__origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url, location.origin).pathname === "/") {
        return new Response('<!doctype html><html><head><script type="module" src="/entry-upgraded.js"></script></head><body></body></html>', {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return window.__origFetch(input, init);
    };
  })()`);
  await p.send("Network.setBlockedURLs", { urls: ["*.js"] });
  if (trigger === "sites") {
    expect(await clickWhen(p, `[...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Sites")`)).toBe(true);
  } else {
    const mac = await p.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);
    await p.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      modifiers: mac ? 4 : 2,
    });
    await p.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      modifiers: mac ? 4 : 2,
    });
  }
  expect(await p.until(`document.querySelector('[data-update-reload="1"] .banner.info') !== null`)).toBe(true);
  await p.send("Network.setBlockedURLs", { urls: [] });
  await p.evaluate(`if (window.__origFetch) { window.fetch = window.__origFetch; delete window.__origFetch; }`);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suBody = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suBody.user.id;
  adaGuard = suBody.guard;
  const adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  const folderRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: adaDir, doc: { name: "Chapter Notes", type: "atom.folder" } },
  });
  expect(folderRes.status).toBe(201);
  folderId = String(folderRes.data.id) as Id;

  const fileRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: folderId, doc: { name: "Overview.md", type: "atom.file.markdown", text: "# Overview\n\nBody text.\n" } },
  });
  expect(fileRes.status).toBe(201);
  fileId = String(fileRes.data.id) as Id;

  for (let i = 1; i <= 20; i++) {
    const r = await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: folderId, doc: { name: `Note ${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: `Body ${i}` } },
    });
    expect(r.status).toBe(201);
  }

  const tempRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: adaDir, doc: { name: "Temp Focus", type: "atom.folder" } },
  });
  expect(tempRes.status).toBe(201);
  tempFolderId = String(tempRes.data.id) as Id;

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("Focus permanent wrapper box equality and banner node identity", () => {
  test("matches unwrapped child boxes at 1440, 820, and 390 for Home, Atoms, open file, and Waiting", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    await showPasswordSignIn(p);
    await setInput(p, '.sign-in input[name="name"]', ADA.name);
    await setInput(p, '.sign-in input[name="password"]', ADA.password);
    expect(await clickWhen(p, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

    const viewports = [
      { width: 1440, height: 900, mobile: false, shellClass: ".shell.wide" },
      { width: 820, height: 1180, mobile: false, shellClass: ".shell.wide" },
      { width: 390, height: 844, mobile: true, shellClass: ".shell.narrow" },
    ] as const;

    const routes = [
      { name: "Home", path: "/", ready: `document.querySelector(".home-title") !== null` },
      { name: "Atoms", path: `/atoms/${folderId}`, ready: `document.querySelector(".atoms-explorer, .atoms-list-pane, .atoms-columns, .atoms-tiles-pane, .atoms-phone-list") !== null` },
      { name: "Open file", path: `/atoms/${fileId}`, ready: `document.querySelector(".explorer-content, .phone-read, .app-view") !== null` },
      { name: "Waiting", path: "/waiting", ready: `document.querySelector(".waiting-view, .waiting-empty, .pane[data-pane='waiting']") !== null` },
    ] as const;

    for (const vp of viewports) {
      for (const route of routes) {
        await p.go(`${origin}${route.path}`);
        await resize(p, { width: vp.width, height: vp.height, mobile: vp.mobile }, `document.querySelector(${JSON.stringify(vp.shellClass)}) !== null`);
        expect(await p.until(route.ready), `${route.name} ready at ${vp.width}x${vp.height}`).toBe(true);
        await waitLayoutSettled(p);

        const wrapped = await measure(p);
        expect(wrapped.deskDisplay, `${route.name} @ ${vp.width}x${vp.height} .focus-desk display`).toBe("flex");
        expect(wrapped.sheetDisplay, `${route.name} @ ${vp.width}x${vp.height} .focus-sheet display`).toBe("flex");
        expect(wrapped.sheetSize?.width ?? 0, `${route.name} @ ${vp.width}x${vp.height} .focus-sheet width`).toBeGreaterThan(0);
        expect(wrapped.sheetSize?.height ?? 0, `${route.name} @ ${vp.width}x${vp.height} .focus-sheet height`).toBeGreaterThan(0);

        const unwrapped = await unwrapAndMeasure(p);
        const tag = `${route.name} @ ${vp.width}x${vp.height}`;
        expectSameBox(`${tag} main`, wrapped.main, unwrapped.main);
        expectSameBox(`${tag} bar`, wrapped.bar, unwrapped.bar);
        expectSameBox(`${tag} frameHost`, wrapped.frameHost, unwrapped.frameHost);
        expectSameBox(`${tag} pane`, wrapped.pane, unwrapped.pane);
        expectSameBox(`${tag} footer`, wrapped.footer, unwrapped.footer);
      }
    }

    // Phone scrolled down: sticky top bar keeps the exact same position with and without wrappers.
    await p.go(`${origin}/atoms/${folderId}`);
    await resize(p, { width: 390, height: 844, mobile: true }, `document.querySelector(".shell.narrow") !== null`);
    expect(await p.until(`document.querySelectorAll(".phone-row-wrap").length >= 15`)).toBe(true);
    await p.evaluate(`window.scrollTo(0, 260)`);
    await waitLayoutSettled(p);
    const scrolledY = await p.evaluate<number>(`window.scrollY`);
    expect(scrolledY, "phone page scrolled down").toBeGreaterThan(0);
    const phoneScrolledWrapped = await measure(p);
    const phoneScrolledUnwrapped = await unwrapAndMeasure(p);
    expectSameBox("phone-scrolled bar", phoneScrolledWrapped.bar, phoneScrolledUnwrapped.bar);
    expectSameBox("phone-scrolled main", phoneScrolledWrapped.main, phoneScrolledUnwrapped.main);
    expectSameBox("phone-scrolled footer", phoneScrolledWrapped.footer, phoneScrolledUnwrapped.footer);

    // Print media at 1440px: wrappers compute display: block and match unwrapped layout.
    await p.go(`${origin}/atoms/${folderId}`);
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.querySelector(".shell.wide") !== null`);
    expect(await p.until(`document.querySelector(".atoms-explorer, .atoms-list-pane, .atoms-columns, .atoms-tiles-pane") !== null`)).toBe(true);
    await p.send("Emulation.setEmulatedMedia", { media: "print" });
    try {
      await waitLayoutSettled(p);
      const printWrapped = await measure(p);
      expect(printWrapped.deskDisplay, "print .focus-desk display").toBe("block");
      expect(printWrapped.sheetDisplay, "print .focus-sheet display").toBe("block");
      const printUnwrapped = await unwrapAndMeasure(p);
      expectSameBox("print main", printWrapped.main, printUnwrapped.main);
      expectSameBox("print bar", printWrapped.bar, printUnwrapped.bar);
      expectSameBox("print pane", printWrapped.pane, printUnwrapped.pane);
    } finally {
      await p.send("Emulation.setEmulatedMedia", { media: "" });
    }
  }, 30_000);

  test("update banner and Atoms notice stay in place with identical DOM nodes across Focus off and on", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);

    // 1) Focus OFF with real update banner + real Atoms notice banner (trigger via Find so we stay on Atoms).
    await p.go(`${origin}/atoms/MissingAtom01`);
    expect(await p.until(`document.querySelector(".focus-sheet .banner") !== null`)).toBe(true);
    await triggerRealUpdateBanner(p, "find");
    await waitLayoutSettled(p);

    const wrappedOff = await measure(p);
    expect(wrappedOff.deskDisplay).toBe("flex");
    expect(wrappedOff.sheetDisplay).toBe("flex");
    expect(wrappedOff.sheetSize?.width ?? 0).toBeGreaterThan(0);
    expect(wrappedOff.sheetSize?.height ?? 0).toBeGreaterThan(0);
    expect(wrappedOff.updateBanner).not.toBeNull();
    expect(wrappedOff.viewBanner).not.toBeNull();
    const unwrappedOff = await unwrapAndMeasure(p);
    expectSameBox("banners-off main", wrappedOff.main, unwrappedOff.main);
    expectSameBox("banners-off bar", wrappedOff.bar, unwrappedOff.bar);
    expectSameBox("banners-off updateBanner", wrappedOff.updateBanner, unwrappedOff.updateBanner);
    expectSameBox("banners-off viewBanner", wrappedOff.viewBanner, unwrappedOff.viewBanner);
    expectSameBox("banners-off pane", wrappedOff.pane, unwrappedOff.pane);

    // 2) Focus ON with update banner above .focus-desk.focus-on and notice inside .focus-sheet;
    //    deleting the focused folder clears Focus in-place without removing/re-inserting the update banner.
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(tempFolderId)}, ${JSON.stringify(adaId)}]))`);
    const watchesBefore = atom!.watch.watchCount;
    await p.go(`${origin}/atoms/${tempFolderId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
    // The banner's helper cuts off every script. The desk is drawn before the view in it has come, and the page's watch
    // begins later still: cut off before that, the page draws no view, or never hears that the folder went.
    expect(await p.until(`document.querySelector(".focus-sheet .view-switch-btn.active") !== null`)).toBe(true);
    for (const end = Date.now() + 5_000; atom!.watch.watchCount === watchesBefore && Date.now() < end; ) await Bun.sleep(25);
    expect(atom!.watch.watchCount).toBeGreaterThan(watchesBefore);
    await triggerRealUpdateBanner(p, "find");
    await nextFrames(p, 3);

    const focusState = await p.evaluate<{ deskPadTop: number; updateAboveDesk: boolean; sheetW: number; sheetH: number }>(`(() => {
      const u = document.querySelector(".shell-update-banner");
      const d = document.querySelector(".focus-desk.focus-on");
      const s = document.querySelector(".focus-sheet").getBoundingClientRect();
      return {
        deskPadTop: parseFloat(getComputedStyle(d).paddingTop) || 0,
        updateAboveDesk: u !== null && d !== null && u.getBoundingClientRect().bottom <= d.getBoundingClientRect().top + 1,
        sheetW: s.width,
        sheetH: s.height,
      };
    })()`);
    expect(focusState.deskPadTop).toBe(0);
    expect(focusState.updateAboveDesk).toBe(true);
    expect(focusState.sheetW).toBeGreaterThan(0);
    expect(focusState.sheetH).toBeGreaterThan(0);

    await p.evaluate(`(() => {
      window.__updateBannerNode = document.querySelector(".shell-update-banner");
      window.__removedUpdateBanner = false;
      const obs = new MutationObserver(records => {
        for (const r of records) {
          for (const n of r.removedNodes) {
            if (n === window.__updateBannerNode) window.__removedUpdateBanner = true;
          }
        }
      });
      obs.observe(document.querySelector(".main"), { childList: true, subtree: true });
      window.__stopBannerObs = () => obs.disconnect();
    })()`);

    const delRes = await apiReq("DELETE", `/api/v1/atoms/${tempFolderId}`, { cookie: adaCookie, guard: adaGuard });
    expect(delRes.status).toBe(200);
    expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector(".focus-sheet .banner") !== null`)).toBe(true);

    const kept = await p.evaluate<{ sameNode: boolean; removed: boolean; bannerInSheet: boolean }>(`(() => {
      window.__stopBannerObs();
      const now = document.querySelector(".shell-update-banner");
      return {
        sameNode: now === window.__updateBannerNode,
        removed: window.__removedUpdateBanner,
        bannerInSheet: document.querySelector(".focus-sheet .banner") !== null,
      };
    })()`);
    expect(kept).toEqual({ sameNode: true, removed: false, bannerInSheet: true });
  }, 30_000);
});

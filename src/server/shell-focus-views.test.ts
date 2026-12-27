// Chrome integration tests for Focus across Columns, Tiles, Explorer (Bin hidden),
// Phone (root, deeper, PhoneRead), standalone AppView (read + edit identity), + New inside Focus,
// and ⌘K search with `first_in` (two groups, inside_more, 404 retry, and non-Focus unchanged).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  pressFindKey,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Focus views Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-focus-views-password-123" };

let atom: Started;
let page: Page | null = null;
let origin = "";
let adaId: Id;
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";
let renovationId: Id;
let gardenId: Id;
let kitchenId: Id;
let emptyFolderId: Id;
let insideNoteId: Id;
let outsideNoteId: Id;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      host: new URL(origin).host,
      origin,
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.guard ? { "x-atom-guard": opts.guard } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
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

async function signIn(p: Page): Promise<void> {
  await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(p);
  await setInput(p, '.sign-in input[name="name"]', ADA.name);
  await setInput(p, '.sign-in input[name="password"]', ADA.password);
  expect(await clickWhen(p, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
  expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}

async function pressKey(p: Page, key: string, code: string, vk: number, modifiers = 0): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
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
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  renovationId = String(
    (await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: adaDir, doc: { name: "Renovation", type: "atom.folder" } } })).data.id,
  ) as Id;
  gardenId = String(
    (await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: adaDir, doc: { name: "Garden", type: "atom.folder" } } })).data.id,
  ) as Id;
  kitchenId = String(
    (await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: renovationId, doc: { name: "Kitchen", type: "atom.folder" } } })).data.id,
  ) as Id;
  emptyFolderId = String(
    (await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: renovationId, doc: { name: "Empty Room", type: "atom.folder" } } })).data.id,
  ) as Id;
  insideNoteId = String(
    (await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: kitchenId, doc: { name: "Budget Plan.md", type: "atom.file.markdown", text: "# Budget\n\nKitchen budget notes.\n" } },
    })).data.id,
  ) as Id;
  outsideNoteId = String(
    (await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: gardenId, doc: { name: "Budget Shed.md", type: "atom.file.markdown", text: "# Shed\n\nGarden budget notes.\n" } },
    })).data.id,
  ) as Id;

  for (let i = 1; i <= 24; i++) {
    await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: kitchenId, doc: { name: `Item ${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: `# Item ${i}\n` } },
    });
  }

  page = await openChrome(chrome, { finePointer: true });
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("Focus views, Phone, AppView, + New, and Search (Chrome)", () => {
  test("Columns, Tiles, and Explorer hide outer ancestors and Bin in Focus, and ArrowLeft stays inside", async () => {
    const p = page!;
    await signIn(p);

    // Explorer hides Bin footer in Focus and restores it on Leave Focus.
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".view-switch") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-explorer") !== null && document.querySelectorAll('[role="treeitem"]').length >= 2`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".tree-bin-foot") === null`)).toBe(true);

    // Columns starts at the focused folder (no top FirstLevelColumn, no Garden/My Atoms).
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-columns") !== null && document.querySelectorAll(".column").length >= 1`)).toBe(true);
    const colInfo = await p.evaluate<{ hasTopCol: boolean; firstColLabels: string[] }>(`(() => {
      const firstCol = document.querySelector(".column");
      return {
        hasTopCol: document.querySelector('[data-pane="column:top"]') !== null,
        firstColLabels: firstCol ? [...firstCol.querySelectorAll("[data-col-id]")].map(el => el.textContent.trim()) : [],
      };
    })()`);
    expect(colInfo.hasTopCol).toBe(false);
    expect(colInfo.firstColLabels.some(t => t.includes("Kitchen"))).toBe(true);
    expect(colInfo.firstColLabels.some(t => t.includes("Garden"))).toBe(false);

    // ArrowLeft from column 0 stays in Renovation and keeps Focus on. The pressed switch takes the focus first.
    await expectFocus(p, `document.activeElement?.matches('.view-switch-btn[data-view="columns"]') === true`, { label: "the pressed switch, Columns" });
    await p.evaluate(`document.querySelector(".column [data-col-id]")?.focus()`);
    await expectFocus(p, `document.activeElement?.hasAttribute("data-col-id") === true`, { label: "first column row focused" });
    await pressKey(p, "ArrowLeft", "ArrowLeft", 37);
    await nextFrames(p, 2);
    expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${renovationId}`);
    expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);

    // Tiles ArrowLeft on container stays in Renovation.
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-tiles-pane") !== null && document.querySelectorAll("[data-tile-id]").length >= 2`)).toBe(true);
    await expectFocus(p, `document.activeElement?.matches('.view-switch-btn[data-view="tiles"]') === true`, { label: "the pressed switch, Tiles" });
    await p.evaluate(`document.querySelector(".atoms-tiles-pane")?.focus()`);
    await expectFocus(p, `document.activeElement?.classList.contains("atoms-tiles-pane") === true`, { label: "tiles pane focused" });
    await pressKey(p, "ArrowLeft", "ArrowLeft", 37);
    await nextFrames(p, 2);
    expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${renovationId}`);
    expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);

    // Leaving Focus brings Bin back in Explorer.
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".tree-bin-foot") !== null`)).toBe(true);
  }, 45_000);

  test("+ New creates a folder inside Focus, and entering/leaving Focus keeps chosen row focus", async () => {
    const p = page!;
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".view-switch") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length >= 2`)).toBe(true);

    // Create a new folder via + New inside Focus.
    expect(await clickWhen(p, `document.querySelector('button[aria-label="New"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.includes("New folder"))`)).toBe(true);
    expect(await p.until(`document.querySelector('dialog[open] input') !== null`)).toBe(true);
    await setInput(p, 'dialog[open] input', "Electrical");
    expect(await clickWhen(p, `document.querySelector('dialog[open] button[type="submit"]')`)).toBe(true);
    expect(await p.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent.includes("Electrical"))`)).toBe(true);

    // Verify new folder sits under Renovation in server storage.
    const children = await apiReq("GET", `/api/v1/atoms/${renovationId}/children?fields=light`, { cookie: adaCookie });
    const names = (children.data.atoms as Array<{ name: string }>).map(a => a.name);
    expect(names).toContain("Electrical");

    // Leave Focus with Kitchen chosen -> focus lands strictly on Kitchen row and stays there.
    expect(await clickWhen(p, `document.querySelector('[data-list-id="${kitchenId}"]')`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelector('[data-list-id="${kitchenId}"]')?.getAttribute("aria-selected") === "true"`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
    await nextFrames(p, 4);
    await expectFocus(
      p,
      `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(kitchenId)}`,
      { label: "Kitchen row focused after leaving Focus" },
    );

    // Unchanged leave with nothing chosen -> focus lands strictly on the title (not a row).
    await p.evaluate(`history.replaceState({}, "", location.pathname)`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".side-bar") !== null && document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
    await p.evaluate(`(() => { window.__focusSaid = []; const obs = new MutationObserver(() => { const s = document.querySelector('.visually-hidden[role="status"]')?.textContent?.trim(); if (s && window.__focusSaid.at(-1) !== s) window.__focusSaid.push(s); }); obs.observe(document.body, { childList: true, subtree: true, characterData: true }); window.__stopFocusSaid = () => obs.disconnect(); })()`);
    try {
      expect(await clickWhen(p, `document.querySelector(".atoms-bar-actions .button.quiet")`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-leave") !== null`)).toBe(true);
      expect(await p.until(`history.state?.chosen == null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
      expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
      await nextFrames(p, 4);
      await expectFocus(
        p,
        `document.activeElement?.classList.contains("top-bar-title") === true`,
        { label: "view title focused after unchanged leave with nothing chosen" },
      );

      // Browser Forward/Back toggling Focus announces once each (name wrapped in Unicode isolates via asShown).
      await p.evaluate(`window.__focusSaid = []`);
      await p.evaluate(`history.forward()`);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      expect(await p.until(`window.__focusSaid.includes("Focus on \\u2068Renovation\\u2069")`)).toBe(true);
      expect((await p.evaluate<string[]>(`window.__focusSaid`)).filter(s => s === "Focus on \u2068Renovation\u2069").length).toBe(1);

      await p.evaluate(`window.__focusSaid = []`);
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
      expect(await p.until(`window.__focusSaid.includes("Left Focus")`)).toBe(true);
      expect((await p.evaluate<string[]>(`window.__focusSaid`)).filter(s => s === "Left Focus").length).toBe(1);
    } finally {
      await p.evaluate(`window.__stopFocusSaid?.(); delete window.__stopFocusSaid; delete window.__focusSaid;`);
    }

    // Verify empty folder still shows calm empty state inside Focus.
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(emptyFolderId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${emptyFolderId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".empty-view") !== null`)).toBe(true);
  }, 45_000);

  test("Phone 390px in Focus hides back and duplicate h1 at root, uses h2 deeper, and keeps single h1 in PhoneRead", async () => {
    const p = page!;
    await resize(p, { width: 390, height: 844, mobile: true }, `document.querySelector(".shell.narrow") !== null`);
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelectorAll(".phone-row-wrap").length >= 2`)).toBe(true);

    const rootInfo = await p.evaluate<{ h1Count: number; hasBack: boolean; hasBarTitle: boolean }>(`({
      h1Count: document.querySelectorAll("h1").length,
      hasBack: document.querySelector(".top-bar .back") !== null,
      hasBarTitle: document.querySelector(".main .top-bar .top-bar-title") !== null,
    })`);
    expect(rootInfo.h1Count).toBe(1);
    expect(rootInfo.hasBack).toBe(false);
    expect(rootInfo.hasBarTitle).toBe(false);

    // Deeper folder Kitchen -> click row from Renovation so navigation focuses the top bar title, back says Renovation, title is a span (not h1), still single h1.
    expect(await clickWhen(p, `[...document.querySelectorAll(".phone-atom-row")].find(r => r.textContent.includes("Kitchen"))`)).toBe(true);
    expect(await p.until(`document.querySelector(".main .top-bar .top-bar-title")?.textContent.trim() === "Kitchen"`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("top-bar-title") === true && document.activeElement?.textContent.trim() === "Kitchen"`, { label: "Kitchen top bar title focused inside Focus" });
    const deepInfo = await p.evaluate<{ h1Count: number; backLabel: string; titleText: string; titleTag: string }>(`({
      h1Count: document.querySelectorAll("h1").length,
      backLabel: document.querySelector(".top-bar .back-label")?.textContent.trim() ?? "",
      titleText: document.querySelector(".main .top-bar .top-bar-title")?.textContent.trim() ?? "",
      titleTag: document.querySelector(".main .top-bar .top-bar-title")?.tagName ?? "",
    })`);
    expect(deepInfo.h1Count).toBe(1);
    expect(deepInfo.backLabel).toBe("Renovation");
    expect(deepInfo.titleText).toBe("Kitchen");
    expect(deepInfo.titleTag).toBe("SPAN");

    // S4: Phone "…" More offers "Leave Focus" while in Focus.
    expect(await clickWhen(p, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
    expect(await p.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent.trim() === "Leave Focus")`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll("dialog .row-title")].find(t => t.textContent.trim() === "Leave Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") === null && document.querySelector(".tab-bar") !== null`)).toBe(true);

    // Re-enter Focus via sessionStorage -> navigate back to Kitchen -> open Budget Plan.md on Phone -> single h1 (desk head).
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${kitchenId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelectorAll(".phone-atom-row").length >= 20`)).toBe(true);

    // Scrolled phone notch safe-area (47 px top inset): sticky strip blocks row hits inside top 47 px with and without update banner.
    await p.evaluate(`document.documentElement.style.setProperty("--focus-pad-top", "47px")`);
    await p.evaluate(`(() => {
      const scroller = document.querySelector(".shell.narrow.focus .main") ?? document.scrollingElement;
      if (scroller && scroller.scrollHeight > scroller.clientHeight) scroller.scrollTop = 200;
      window.scrollTo(0, 200);
    })()`);
    await nextFrames(p, 2);
    const checkNotch = () =>
      p.evaluate<{
        scrolled: number;
        barTop: number;
        barBottom: number;
        holderTop: number;
        hitInsideBar: boolean;
        notchHitRow: boolean;
      }>(`(() => {
        const scroller = document.querySelector(".shell.narrow.focus .main");
        const scrolled = Math.max(window.scrollY, scroller?.scrollTop ?? 0);
        const bar = document.querySelector(".focus-desk.focus-on .top-bar");
        const btn = bar.querySelector("button");
        const br = bar.getBoundingClientRect();
        const btnR = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(btnR.left + btnR.width / 2, btnR.top + btnR.height / 2);
        const notchHit = document.elementFromPoint(195, 20);
        const holder = document.querySelector(".actions-waiting-holder");
        const hr = holder ? holder.getBoundingClientRect() : { top: br.bottom };
        return {
          scrolled,
          barTop: Math.round(br.top),
          barBottom: Math.round(br.bottom),
          holderTop: Math.round(hr.top),
          hitInsideBar: bar.contains(hit),
          notchHitRow: Boolean(notchHit?.closest(".phone-atom-row")),
        };
      })()`);
    const notchGeom = await checkNotch();
    expect(notchGeom.scrolled).toBeGreaterThanOrEqual(47);
    expect(notchGeom.barTop).toBeGreaterThanOrEqual(46);
    expect(notchGeom.hitInsideBar).toBe(true);
    expect(notchGeom.holderTop).toBeGreaterThanOrEqual(notchGeom.barBottom - 1);
    expect(notchGeom.notchHitRow).toBe(false);

    // Same guarantee when .shell-update-banner is shown above .focus-desk.
    await p.evaluate(`(() => {
      const main = document.querySelector(".shell.narrow.focus .main");
      const banner = document.createElement("div");
      banner.className = "shell-update-banner";
      banner.dataset.testNotch = "1";
      banner.textContent = "Update available";
      main.insertBefore(banner, main.querySelector(".focus-desk"));
      main.scrollTop = 200;
      window.scrollTo(0, 200);
    })()`);
    await nextFrames(p, 2);
    const notchWithBanner = await checkNotch();
    expect(notchWithBanner.notchHitRow).toBe(false);
    await p.evaluate(`(() => {
      document.querySelector('[data-test-notch="1"]')?.remove();
      document.documentElement.style.removeProperty("--focus-pad-top");
      const main = document.querySelector(".shell.narrow.focus .main");
      if (main) main.scrollTop = 0;
      window.scrollTo(0, 0);
    })()`);

    expect(await clickWhen(p, `[...document.querySelectorAll(".phone-atom-row")].find(r => r.textContent.includes("Budget Plan.md"))`)).toBe(true);
    expect(await p.until(`document.querySelector(".phone-read") !== null`)).toBe(true);
    expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);

    // Outside Focus on Phone: "…" More offers Focus in My Atoms (standing alone) and in a subfolder.
    await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
    await p.go(`${origin}/atoms`);
    expect(await p.until(`document.querySelector(".shell.narrow") !== null && document.querySelector('.top-bar button[aria-label="More"]') !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
    expect(await p.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent.trim() === "Focus")`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll("dialog .row-title")].find(t => t.textContent.trim() === "Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector("h1.focus-title")?.textContent.trim() === "My Atoms"`)).toBe(true);

    await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".shell.narrow") !== null && document.querySelector('.top-bar button[aria-label="More"]') !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
    expect(await p.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent.trim() === "Focus")`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll("dialog .row-title")].find(t => t.textContent.trim() === "Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-title")?.textContent.trim() === "Renovation"`)).toBe(true);

    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
  }, 45_000);

  test("⌘K sends first_in in Focus with two groups, retries once on 404 ending Focus, and omits first_in outside Focus", async () => {
    const p = page!;
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);

    // Record search POST bodies via fetch wrapper.
    await p.evaluate(`(() => {
      window.__searchBodies = [];
      window.__origFetchFocusViews = window.fetch.bind(window);
      window.fetch = (...args) => {
        const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
        if (url.endsWith("/api/v1/search") && typeof args[1]?.body === "string") {
          window.__searchBodies.push(JSON.parse(args[1].body));
        }
        return window.__origFetchFocusViews(...args);
      };
    })()`);
    try {
      await pressFindKey(p);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await setInput(p, ".find-input", "Budget");
      expect(await p.until(`document.getElementById("find-group-inside") !== null && document.getElementById("find-group-everywhere") !== null`)).toBe(true);

      const grouped = await p.evaluate<{ insideHead: string; insideText: string; everyHead: string; everyText: string; bodies: unknown[] }>(`({
        insideHead: document.getElementById("find-group-inside")?.textContent.trim() ?? "",
        insideText: document.querySelector('[aria-labelledby="find-group-inside"]')?.textContent ?? "",
        everyHead: document.getElementById("find-group-everywhere")?.textContent.trim() ?? "",
        everyText: document.querySelector('[aria-labelledby="find-group-everywhere"]')?.textContent ?? "",
        bodies: window.__searchBodies,
      })`);
      expect(grouped.insideHead).toBe("Renovation");
      expect(grouped.insideText).toContain("Budget Plan.md");
      expect(grouped.insideText).not.toContain("Budget Shed.md");
      expect(grouped.everyHead).toBe("Everywhere else");
      expect(grouped.everyText).toContain("Budget Shed.md");
      expect(grouped.bodies.at(-1)).toEqual({ q: "Budget", first_in: renovationId });

      // Simulate inside: 0, inside_more: true -> single status hint beside listbox, never inside it, and never "Nothing matches".
      await p.evaluate(`(() => {
        window.__searchBodies = [];
        window.fetch = (...args) => {
          const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
          if (url.endsWith("/api/v1/search") && typeof args[1]?.body === "string") {
            const parsed = JSON.parse(args[1].body);
            window.__searchBodies.push(parsed);
            if (parsed.first_in) {
              return Promise.resolve(new Response(JSON.stringify({ atoms: [], inside: 0, inside_more: true, more: true }), { status: 200, headers: { "content-type": "application/json" } }));
            }
          }
          return window.__origFetchFocusViews(...args);
        };
      })()`);
      await setInput(p, ".find-input", "UnseenMatch");
      expect(await p.until(`document.querySelector(".find-box > .find-hint[role='status']")?.textContent.trim() === "There may be more. Type more of the name."`)).toBe(true);
      expect(await p.evaluate<number>(`document.querySelectorAll(".find-box > .find-hint[role='status']").length`)).toBe(1);
      expect(await p.evaluate<number>(`document.querySelectorAll("#find-listbox [role='status']").length`)).toBe(0);
      expect(await p.evaluate<boolean>(`document.querySelector(".find-body .empty") === null`)).toBe(true);

      // Simulate 404 on first_in -> ends Focus and retries once without first_in.
      await p.evaluate(`(() => {
        window.__searchBodies = [];
        let first = true;
        window.fetch = (...args) => {
          const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
          if (url.endsWith("/api/v1/search") && typeof args[1]?.body === "string") {
            const parsed = JSON.parse(args[1].body);
            window.__searchBodies.push(parsed);
            if (first && parsed.first_in) {
              first = false;
              return Promise.resolve(new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } }));
            }
          }
          return window.__origFetchFocusViews(...args);
        };
      })()`);
      await setInput(p, ".find-input", "Budget ");
      await setInput(p, ".find-input", "Budget Shed");
      expect(await p.until(`document.getElementById("find-group-atoms") !== null && document.querySelector(".focus-desk.focus-on") === null`)).toBe(true);
      const retryBodies = await p.evaluate<Array<Record<string, unknown>>>(`window.__searchBodies`);
      expect(retryBodies.length).toBe(2);
      expect(retryBodies[0]!.first_in).toBe(renovationId);
      expect("first_in" in retryBodies[1]!).toBe(false);
      expect(await p.evaluate<string | null>(`sessionStorage.getItem("atom.focus")`)).toBeNull();
      expect(await p.until(`document.querySelector(".banner.info")?.textContent?.trim() === "Focus ended because that folder is no longer available."`)).toBe(true);

      // Close ⌘K and verify non-Focus search omits first_in.
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
      await p.evaluate(`window.__searchBodies = [];`);
      await pressFindKey(p);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await setInput(p, ".find-input", "Budget");
      expect(await p.until(`document.getElementById("find-group-atoms") !== null`)).toBe(true);
      const plainBodies = await p.evaluate<Array<Record<string, unknown>>>(`window.__searchBodies`);
      expect(plainBodies.length).toBeGreaterThanOrEqual(1);
      expect("first_in" in plainBodies.at(-1)!).toBe(false);
      expect(await p.evaluate<boolean>(`document.getElementById("find-group-inside") === null`)).toBe(true);
    } finally {
      await p.evaluate(`if (window.__origFetchFocusViews) { window.fetch = window.__origFetchFocusViews; delete window.__origFetchFocusViews; delete window.__searchBodies; }`);
    }
    expect(insideNoteId).not.toBe(outsideNoteId);
  }, 45_000);

  test("SelectionBar and UndoToast follow Focus --page-start inset", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".view-switch") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length >= 2`)).toBe(true);

    // Multi-select two rows: with Info open, count shows in the panel and no bar floats.
    const rows = await p.evaluate<string[]>(`[...document.querySelectorAll(".atoms-list-row")].slice(0, 2).map(r => r.getAttribute("data-list-id"))`);
    expect(rows.length).toBe(2);
    expect(await clickWhen(p, `document.querySelector('[data-list-id="${rows[0]}"]')`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-list-id="${rows[1]}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true, ctrlKey: true }))`);
    expect(await p.until(`document.querySelector(".atoms-info-pane .inspector-name")?.textContent?.trim() === "2 selected" && document.querySelector(".atoms-selection-bar") === null && [...document.querySelectorAll(".atoms-info-pane .list button.row")].some(b => b.textContent?.trim() === "Move to Bin")`)).toBe(true);
    // Multi-select actions stack as full-width single-line rows with Move to Bin last.
    const multiRows = await p.evaluate<{ labels: string[]; singleLine: boolean }>(`(() => {
      const btns = [...document.querySelectorAll(".atoms-info-pane .list button.row")];
      const labels = btns.map(b => b.textContent?.trim() ?? "");
      const singleLine = btns.every(b => {
        const title = b.querySelector(".row-title");
        if (!title || !title.firstChild) return false;
        const range = document.createRange();
        range.selectNodeContents(title);
        return range.getClientRects().length === 1 && b.getBoundingClientRect().height <= 48;
      });
      return { labels, singleLine };
    })()`);
    expect(multiRows.singleLine).toBe(true);
    expect(multiRows.labels.length).toBeGreaterThanOrEqual(2);
    expect(multiRows.labels.at(-1)).toBe("Move to Bin");

    // Close Info: the floating SelectionBar appears and aligns with .focus-sheet left + 16px.
    expect(await clickWhen(p, `document.querySelector('.top-bar button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-info-pane") === null && document.querySelector(".atoms-selection-bar") !== null`)).toBe(true);
    const selPos = await p.evaluate<{ barLeft: number; expectedLeft: number; footBottom: number; sheetBottom: number }>(`(() => {
      const sheet = document.querySelector(".focus-sheet").getBoundingClientRect();
      const bar = document.querySelector(".atoms-selection-bar").getBoundingClientRect();
      const foot = document.querySelector(".shell-foot").getBoundingClientRect();
      return { barLeft: Math.round(bar.left), expectedLeft: Math.round(sheet.left + 16), footBottom: Math.round(foot.bottom), sheetBottom: Math.round(sheet.bottom) };
    })()`);
    expect(Math.abs(selPos.barLeft - selPos.expectedLeft)).toBeLessThanOrEqual(2);
    // S6: on wide screens inside Focus, .shell-foot rests inside .focus-sheet's lower edge.
    expect(selPos.footBottom).toBeLessThanOrEqual(selPos.sheetBottom);

    // Move one temporary note to Bin and verify UndoToast left edge aligns with .focus-sheet left + 16px.
    const created = await apiReq("POST", `/api/v1/atoms`, {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: renovationId, doc: { name: "ToastProbe.md", type: "atom.file.markdown", text: "hi" } },
    });
    const probeId = String(created.data.id);
    expect(await p.until(`document.querySelector('[data-list-id="${probeId}"]') !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('[data-list-id="${probeId}"]')`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-list-id="${probeId}"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`);
    expect(await p.until(`[...document.querySelectorAll('.atom-menu [role="menuitem"]')].some(e => e.textContent.includes("Move to Bin"))`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.includes("Move to Bin"))`)).toBe(true);
    expect(await p.until(`document.querySelector(".bin-toast") !== null`)).toBe(true);
    const toastPos = await p.evaluate<{ toastLeft: number; expectedLeft: number }>(`(() => {
      const sheet = document.querySelector(".focus-sheet").getBoundingClientRect();
      const toast = document.querySelector(".bin-toast").getBoundingClientRect();
      return { toastLeft: Math.round(toast.left), expectedLeft: Math.round(sheet.left + 16) };
    })()`);
    expect(Math.abs(toastPos.toastLeft - toastPos.expectedLeft)).toBeLessThanOrEqual(2);
  }, 45_000);

  test("open file in Edit mode keeps exact sheet and iframe DOM identity across leaving Focus", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${kitchenId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".view-switch") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll('[role="treeitem"]').length >= 1`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent.includes("Budget Plan.md"))`)).toBe(true);
    expect(await p.until(`document.querySelector('.frame-host > iframe[data-frame-state="shown"]') !== null`)).toBe(true);
    // Focus bar time stays uncut at 1440 (crumbs-host never squeezes atoms-bar-meta).
    expect(
      await p.evaluate<boolean>(`(() => {
        const meta = document.querySelector(".atoms-bar-meta");
        const when = document.querySelector(".atoms-bar-when");
        if (!meta) return false;
        if (when && when.scrollWidth > when.clientWidth + 0.5) return false;
        return meta.scrollWidth <= meta.clientWidth + 0.5;
      })()`),
    ).toBe(true);
    expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Edit")`)).toBe(true);
    expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Done") && document.querySelector('.frame-host > iframe[data-frame-state="shown"]') !== null`)).toBe(true);

    expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);
    await p.evaluate(`(() => {
      window.__sheetFocusViews = document.querySelector(".focus-sheet");
      window.__iframeFocusViews = document.querySelector('.frame-host > iframe[data-frame-state="shown"]');
    })()`);
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
    const same = await p.evaluate<{ sheet: boolean; iframe: boolean; stillEditing: boolean }>(`({
      sheet: document.querySelector(".focus-sheet") === window.__sheetFocusViews,
      iframe: document.querySelector('.frame-host > iframe[data-frame-state="shown"]') === window.__iframeFocusViews,
      stillEditing: [...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Done"),
    })`);
    expect(same).toEqual({ sheet: true, iframe: true, stillEditing: true });
    await p.evaluate(`delete window.__sheetFocusViews; delete window.__iframeFocusViews;`);
  }, 45_000);
});

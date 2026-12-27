// Chrome integration tests for Focus in Atoms: entering and leaving from bar, menu, and ⌥F,
// desk head and lazy neighbour menu with retry, crumbs, announcements, focus placement,
// Explorer subtree scoping, List ArrowLeft boundary, and held/failed load resilience.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { shellOf } from "./shell/files";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Focus Atoms Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-focus-entry-password-123" };

let atom: Started;
let page: Page | null = null;
let origin = "";
let adaId: Id;
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";
let renovationId: Id;
let kitchenId: Id;
let gardenId: Id;
let planFileId: Id;
let focusChunkFile = "";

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

async function signIn(p: Page, base = origin): Promise<void> {
  await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
  await p.go(`${base}/`);
  expect(await p.until(`document.querySelector(".sign-in, .home-title") !== null`)).toBe(true);
  if (await p.evaluate<boolean>(`document.querySelector(".home-title") !== null`)) return;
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
  const built = await shellOf();
  const dec = new TextDecoder();
  for (const [name, file] of built.files) {
    if (name.endsWith(".js") && dec.decode(file.body).includes("Couldn’t load the folders beside this one.")) {
      focusChunkFile = name;
      break;
    }
  }
  expect(focusChunkFile).not.toBe("");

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
  planFileId = String(
    (await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: renovationId, doc: { name: "Plan.md", type: "atom.file.markdown", text: "# Plan\n\nWalls and light.\n" } },
    })).data.id,
  ) as Id;
  await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: kitchenId, doc: { name: "Tiles.md", type: "atom.file.markdown", text: "# Tiles\n" } },
  });

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("Focus in Atoms (Chrome)", () => {
  test("enters and leaves Focus from bar, menu, and ⌥F with scoped Explorer, List, crumbs, title, and announcements", async () => {
    const p = page!;
    await signIn(p);

    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".view-switch") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-explorer") !== null && document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
    expect(await p.until(`document.querySelectorAll('[role="treeitem"]').length >= 2`)).toBe(true);

    // Enter Focus from the bar button.
    expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-head") !== null`)).toBe(true);

    const entered = await p.evaluate<{
      h1Count: number;
      h1Text: string;
      sideBar: boolean;
      searchBtn: boolean;
      crumbCount: number;
      docTitle: string;
      said: string;
      treeLabels: string[];
    }>(`(() => ({
      h1Count: document.querySelectorAll("h1").length,
      h1Text: document.querySelector(".focus-title")?.textContent.trim() ?? "",
      sideBar: document.querySelector(".side-bar") !== null,
      searchBtn: document.querySelector('.top-bar-end button[aria-label="Search"]') !== null,
      crumbCount: document.querySelectorAll(".crumbs .crumb").length,
      docTitle: document.title,
      said: document.querySelector(".shell-said")?.textContent.trim() ?? "",
      treeLabels: [...document.querySelectorAll('[role="treeitem"]')].map(el => el.textContent.trim()),
    }))()`);
    expect(entered.h1Count).toBe(1);
    expect(entered.h1Text).toBe("Renovation");
    expect(entered.sideBar).toBe(false);
    expect(entered.searchBtn).toBe(true);
    expect(entered.crumbCount).toBe(0);
    expect(entered.docTitle).toBe("Renovation – avioos");
    expect(entered.said.replace(/[\u2066-\u2069]/g, "")).toBe("Focus on Renovation");
    expect(entered.treeLabels.some(t => t.includes("Kitchen"))).toBe(true);
    expect(entered.treeLabels.some(t => t.includes("Plan.md"))).toBe(true);
    expect(entered.treeLabels.some(t => t.includes("Garden"))).toBe(false);
    expect(entered.treeLabels.some(t => t.includes("My Atoms"))).toBe(false);
    // M1: entering Focus via the bar button with nothing chosen focuses .focus-title-btn (never body).
    await expectFocus(p, `document.activeElement?.classList.contains("focus-title-btn") === true`, { label: "focus-title-btn focused after entering Focus via button" });

    // Switch to List inside Focus, wait for each arrow key focus move, and verify ArrowLeft stays in Renovation.
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length === 2`)).toBe(true);
    await expectFocus(p, `document.activeElement?.getAttribute("data-view") === "list"`, { label: "List view button focused" });
    await p.evaluate(`document.querySelector(".atoms-list-row")?.focus()`);
    await expectFocus(p, `document.activeElement?.classList.contains("atoms-list-row") === true`, { label: "first list row focused" });
    const firstId = await p.evaluate<string>(`document.activeElement?.getAttribute("data-list-id") ?? ""`);
    await pressKey(p, "ArrowDown", "ArrowDown", 40);
    await expectFocus(p, `(document.activeElement?.getAttribute("data-list-id") ?? "") !== "" && document.activeElement?.getAttribute("data-list-id") !== ${JSON.stringify(firstId)}`, { label: "second list row focused after ArrowDown" });
    await pressKey(p, "ArrowLeft", "ArrowLeft", 37);
    await nextFrames(p, 2);
    expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${renovationId}`);
    expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);

    // Enter subfolder Kitchen -> crumbs start at Renovation, title updates, Escape does not leave Focus.
    await p.evaluate(`document.querySelector('[data-list-id="${kitchenId}"]')?.focus()`);
    await expectFocus(p, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(kitchenId)}`, { label: "Kitchen row focused" });
    await pressKey(p, "Enter", "Enter", 13);
    expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${kitchenId}`)} && document.querySelectorAll(".crumbs .crumb").length === 2`)).toBe(true);
    expect(await p.evaluate<string[]>(`[...document.querySelectorAll(".crumbs .crumb")].map(c => c.textContent.trim())`)).toEqual(["Renovation", "Kitchen"]);
    expect(await p.evaluate<string>(`document.title`)).toBe("Kitchen – Renovation – avioos");
    await pressKey(p, "Escape", "Escape", 27);
    await nextFrames(p, 2);
    expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);

    // Click Renovation crumb -> back to root of Focus with empty crumbs.
    expect(await clickWhen(p, `[...document.querySelectorAll(".crumbs .crumb")].find(c => c.textContent.trim() === "Renovation")`)).toBe(true);
    expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)} && document.querySelectorAll(".crumbs .crumb").length === 0`)).toBe(true);

    // Leave Focus after having moved inside -> new non-Focus step, "Left Focus" announced, Back re-enters Focus.
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector(".side-bar") !== null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector(".shell-said")?.textContent.trim() ?? ""`)).toBe("Left Focus");
    expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${renovationId}`);
    await p.evaluate(`history.back()`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);

    // Enter Focus from the row's "…" menu and leave without moving -> history.back() restores prior place.
    await p.go(`${origin}/atoms/${adaDir}`);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length >= 2`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("Renovation"))?.querySelector(".row-dots-btn")`)).toBe(true);
    expect(await p.until(`document.querySelector('[data-action="focus"]') !== null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('[data-action="focus"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)}`)).toBe(true);
    // M1: entering Focus via row menu focuses .focus-title-btn (never body).
    await expectFocus(p, `document.activeElement?.classList.contains("focus-title-btn") === true`, { label: "focus-title-btn focused after row menu Focus" });
    expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null && (location.pathname === "/atoms" || location.pathname === ${JSON.stringify(`/atoms/${adaDir}`)})`)).toBe(true);

    // On macOS, ⌥F toggles Focus on standing folder (even when a file is chosen!) and focuses .focus-title-btn.
    if (process.platform === "darwin") {
      await p.go(`${origin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".atoms-list-row") !== null`)).toBe(true);
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.classList.contains("focus-title-btn") === true`, { label: "focus-title-btn focused after ⌥F" });
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".side-bar") !== null`)).toBe(true);
      // M2: with a file chosen inside Renovation, ⌥F focuses Renovation (the standing folder).
      const planRow = await clickWhen(p, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("Plan.md"))`);
      expect(planRow).toBe(true);
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-title")?.textContent.trim() === "Renovation"`)).toBe(true);
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null`)).toBe(true);

      await p.evaluate(`document.querySelector('[data-list-id="${planFileId}"]')?.focus()`);
      await expectFocus(p, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(planFileId)}`, { label: "Plan.md row focused" });
      await pressKey(p, "Enter", "Enter", 13);
      expect(await p.until(`document.querySelector(".explorer-content, .app-view") !== null`)).toBe(true);
      // M2: while the shell holds focus on an open file, ⌥F falls back to the standing folder (Renovation).
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-title")?.textContent.trim() === "Renovation"`)).toBe(true);
      await pressKey(p, "f", "KeyF", 70, 1);
      expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null`)).toBe(true);
      // PA7: inside an app's focused iframe, ⌥F does nothing.
      expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
      await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
      await nextFrames(p, 2);
      await pressKey(p, "f", "KeyF", 70, 1);
      await nextFrames(p, 2);
      expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(false);
    }
  }, 45_000);

  test("neighbour menu loads lazily, filters to folders, retries in place, switches in one step, Show in My Atoms leaves Focus, and root is plain heading", async () => {
    const p = page!;
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${renovationId}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector(".focus-title-btn") !== null`)).toBe(true);

    // Watch fetch for parent /children calls; none must happen before pressing the title button.
    await p.evaluate(`(() => {
      window.__parentChildrenReqs = 0;
      window.__origFetchFocusEntry = window.fetch.bind(window);
      window.fetch = (...args) => {
        const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
        if (url.includes(${JSON.stringify(`/api/v1/atoms/${adaDir}/children`)})) window.__parentChildrenReqs++;
        return window.__origFetchFocusEntry(...args);
      };
    })()`);
    try {
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`window.__parentChildrenReqs`)).toBe(0);

      // Open menu -> only folders, Renovation checked, Show in My Atoms present.
      expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`)).toBe(true);
      expect(await p.until(`document.querySelector(".atom-menu") !== null && document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]').length === 2`)).toBe(true);
      expect(await p.evaluate<number>(`window.__parentChildrenReqs`)).toBeGreaterThanOrEqual(1);
    } finally {
      await p.evaluate(`if (window.__origFetchFocusEntry) { window.fetch = window.__origFetchFocusEntry; delete window.__origFetchFocusEntry; }`);
    }
    const items = await p.evaluate<{ checked: string[]; labels: string[] }>(`(() => ({
      checked: [...document.querySelectorAll('.atom-menu [role="menuitemcheckbox"][aria-checked="true"]')].map(e => e.textContent.trim()),
      labels: [...document.querySelectorAll('.atom-menu [role="menuitem"], .atom-menu [role="menuitemcheckbox"]')].map(e => e.textContent.trim()),
    }))()`);
    expect(items.checked).toEqual(["Renovation"]);
    expect(items.labels).toEqual(["Garden", "Renovation", "Show in My Atoms"]);

    // Choose Garden -> one step, focuses .focus-title-btn, Back returns to Renovation.
    expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]')].find(e => e.textContent.trim() === "Garden")`)).toBe(true);
    expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${gardenId}`)} && document.querySelector(".focus-title")?.textContent.trim() === "Garden"`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("focus-title-btn") === true`, { label: "focus-title-btn focused after neighbour switch" });
    await p.evaluate(`history.back()`);
    expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)} && document.querySelector(".focus-title")?.textContent.trim() === "Renovation"`)).toBe(true);

    // Block parent children -> open menu -> agreed failure wording + Try again -> retry while blocked -> unblock and retry in place.
    await p.send("Network.enable");
    await p.evaluate(`(() => {
      window.__saidLog = [];
      const host = document.querySelector(".shell-said");
      const obs = new MutationObserver(() => {
        const text = host?.textContent?.trim() ?? "";
        if (text) window.__saidLog.push(text);
      });
      if (host) obs.observe(host, { childList: true, subtree: true, characterData: true });
      window.__stopSaidObs = () => obs.disconnect();
    })()`);
    try {
      await p.send("Network.setBlockedURLs", { urls: [`*/api/v1/atoms/${adaDir}/children*`] });
      try {
        expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`)).toBe(true);
        expect(await p.until(`document.querySelector(".atom-menu")?.textContent.includes("Couldn’t load the folders beside this one.") === true`)).toBe(true);
        const failLabels = await p.evaluate<string[]>(`[...document.querySelectorAll('.atom-menu [role="menuitem"]')].map(e => e.textContent.trim())`);
        expect(failLabels).toEqual(["Couldn’t load the folders beside this one.", "Try again", "Show in My Atoms"]);
        await expectFocus(
          p,
          `document.activeElement?.closest(".atom-menu") !== null && document.activeElement?.textContent.trim() === "Try again"`,
          { label: "Try again focused after initial failure" },
        );
        expect(await p.until(`window.__saidLog.length >= 2`)).toBe(true);
        expect(await p.evaluate<string[]>(`window.__saidLog.slice(-2)`)).toEqual([
          "Loading…",
          "Couldn’t load the folders beside this one.",
        ]);

        // Retry while still blocked -> menu stays open, focus stays on Try again (never body), announces loading + failure once.
        await p.evaluate(`window.__saidLog = []`);
        expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.trim() === "Try again")`)).toBe(true);
        expect(await p.until(`window.__saidLog.length >= 2`)).toBe(true);
        expect(await p.evaluate<string[]>(`window.__saidLog`)).toEqual([
          "Loading…",
          "Couldn’t load the folders beside this one.",
        ]);
        expect(await p.evaluate<boolean>(`document.querySelector(".atom-menu") !== null`)).toBe(true);
        await expectFocus(
          p,
          `document.activeElement?.closest(".atom-menu") !== null && document.activeElement?.textContent.trim() === "Try again"`,
          { label: "Try again focused after failed retry" },
        );
      } finally {
        await p.send("Network.setBlockedURLs", { urls: [] });
      }
      await p.evaluate(`window.__saidLog = []`);
      expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.trim() === "Try again")`)).toBe(true);
      expect(await p.until(`document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]').length === 2`)).toBe(true);
      await expectFocus(
        p,
        `document.activeElement?.closest(".atom-menu") !== null && document.activeElement?.getAttribute("aria-checked") === "true" && document.activeElement?.textContent.trim() === "Renovation"`,
        { label: "checked item focused after retry" },
      );
      expect(await p.until(`window.__saidLog.length >= 2`)).toBe(true);
      expect(await p.evaluate<string[]>(`window.__saidLog`)).toEqual(["Loading…", "2 folders"]);
    } finally {
      await p.evaluate(`window.__stopSaidObs?.(); delete window.__stopSaidObs; delete window.__saidLog;`);
    }

    // Show in My Atoms -> leaves Focus to parent (canonical /atoms for My Atoms) with Renovation chosen.
    expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.trim() === "Show in My Atoms")`)).toBe(true);
    expect(await p.until(`document.querySelector(".side-bar") !== null && (location.pathname === "/atoms" || location.pathname === ${JSON.stringify(`/atoms/${adaDir}`)})`)).toBe(true);
    expect(await p.until(`history.state?.chosen === ${JSON.stringify(renovationId)}`)).toBe(true);
    expect(await p.until(`document.querySelector('[aria-selected="true"][data-tree-id="${renovationId}"], [aria-selected="true"][data-list-id="${renovationId}"], [aria-selected="true"][data-col-id="${renovationId}"], [aria-current="true"][data-live-id="${renovationId}"], [data-live-id="${renovationId}"][aria-selected="true"]') !== null`)).toBe(true);

    // Root folder (My Atoms) has no parent -> plain h1, no menu button.
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(adaDir)}, ${JSON.stringify(adaId)}]))`);
    await p.go(`${origin}/atoms/${adaDir}`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".focus-title-btn") !== null`)).toBe(false);
    expect(await p.evaluate<string>(`document.querySelector("h1.focus-title")?.textContent.trim() ?? ""`)).toBe("My Atoms");
  }, 45_000);

  test("handles /roots failure, blocked Focus chunk, and held requests without trapping the user or flashing missing sidebar", async () => {
    const p = page!;
    await p.send("Network.enable");

    // 1) Cold load into Focus with /roots blocked -> sidebar + failure banner shown (never trapped).
    await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
    await p.send("Network.setBlockedURLs", { urls: ["*/api/v1/roots*"] });
    try {
      await p.go(`${origin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".banner.failure") !== null && document.querySelector(".side-bar") !== null`)).toBe(true);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] });
    }

    // 2a) Clicking Focus with the Focus chunk blocked -> failure banner shown, sidebar intact, no hang.
    await p.evaluate(`sessionStorage.removeItem("atom.focus"); history.replaceState({}, "", "/");`);
    await p.send("Network.setCacheDisabled", { cacheDisabled: true });
    try {
      await p.go(`${origin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
      await p.send("Network.setBlockedURLs", { urls: [`*${focusChunkFile}*`] });
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
      expect(await p.until(`document.querySelector(".banner.failure") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".side-bar") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(false);

      // 2b) Cold load into Focus with Focus chunk blocked -> falls back to full Atoms with sidebar + banner.
      await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
      await p.go(`${origin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".banner.failure") !== null && document.querySelector(".side-bar") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(false);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] });
      await p.send("Network.setCacheDisabled", { cacheDisabled: false });
    }

    // 3) Entering Focus from a folder row with child request held -> never a frame missing both sidebar and Focus sheet.
    await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
    await p.go(`${origin}/atoms/${adaDir}`);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length >= 2`)).toBe(true);
    await p.evaluate(`(() => {
      window.__sawBareFrame = false;
      const check = () => {
        const hasSide = document.querySelector(".side-bar") !== null;
        const hasFocus = document.querySelector(".focus-desk.focus-on") !== null;
        if (!hasSide && !hasFocus) window.__sawBareFrame = true;
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      window.__stopFrameObs = () => { check(); obs.disconnect(); };
    })()`);
    await p.send("Network.setBlockedURLs", { urls: [`*/api/v1/atoms/${kitchenId}/children*`] });
    try {
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("Renovation"))?.querySelector(".row-dots-btn")`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-action="focus"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-action="focus"]')`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await nextFrames(p, 2);
      const sawBare = await p.evaluate<boolean>(`(() => { window.__stopFrameObs(); return window.__sawBareFrame; })()`);
      expect(sawBare).toBe(false);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] });
    }
  }, 45_000);

  test("late Focus chunk after leaving Atoms does not pull the user back or store atom.focus", async () => {
    const p = page!;
    let holdChunk = false;
    let markHeld: (() => void) | null = null;
    const releaseRef: { fn: (() => void) | null } = { fn: null };
    let markDelivered: (() => void) | null = null;

    const armGate = () => {
      holdChunk = true;
      const held = new Promise<void>(resolve => { markHeld = resolve; });
      const delivered = new Promise<void>(resolve => { markDelivered = resolve; });
      return {
        held,
        delivered,
        release: () => {
          const fn = releaseRef.fn;
          releaseRef.fn = null;
          fn?.();
        },
      };
    };

    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        const isAsset = u.pathname.endsWith(".js") || u.pathname.endsWith(".css");
        if (u.pathname === `/${focusChunkFile}` && holdChunk) {
          holdChunk = false;
          const gate = new Promise<void>(resolve => { releaseRef.fn = resolve; });
          markHeld?.();
          await gate;
          const outHeaders = new Headers(res.headers);
          outHeaders.set("cache-control", "no-store");
          const body = await res.arrayBuffer();
          markDelivered?.();
          return new Response(body, { status: res.status, headers: outHeaders });
        }
        if (isAsset) {
          const outHeaders = new Headers(res.headers);
          outHeaders.set("cache-control", "no-store");
          return new Response(res.body, { status: res.status, headers: outHeaders });
        }
        return res;
      },
    });
    const proxyOrigin = `http://localhost:${proxy.port}`;

    const verifyLateChunkIgnored = async (trigger: () => Promise<void>) => {
      const gate = armGate();
      await p.evaluate(`sessionStorage.removeItem("atom.focus"); history.replaceState({}, "", "/");`);
      await p.go(`${proxyOrigin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
      await trigger();
      await gate.held;
      expect(await clickWhen(p, `[...document.querySelectorAll(".side-bar a, .side-bar button")].find(el => el.textContent.trim() === "Home")`)).toBe(true);
      expect(await p.until(`location.pathname === "/" && document.querySelector(".home-title") !== null`)).toBe(true);
      gate.release();
      await gate.delivered;
      await nextFrames(p, 4);
      const after = await p.evaluate<{
        path: string;
        hasHome: boolean;
        hasFocus: boolean;
        stored: string | null;
        said: string;
      }>(`(() => ({
        path: location.pathname,
        hasHome: document.querySelector(".home-title") !== null,
        hasFocus: document.querySelector(".focus-desk.focus-on") !== null,
        stored: sessionStorage.getItem("atom.focus"),
        said: document.querySelector(".shell-said")?.textContent ?? "",
      }))()`);
      expect(after.path).toBe("/");
      expect(after.hasHome).toBe(true);
      expect(after.hasFocus).toBe(false);
      expect(after.stored).toBeNull();
      expect(after.said.includes("Focus on")).toBe(false);
    };

    try {
      await signIn(p, proxyOrigin);
      await verifyLateChunkIgnored(async () => {
        expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
      });
      if (process.platform === "darwin") {
        await verifyLateChunkIgnored(async () => {
          await pressKey(p, "f", "KeyF", 70, 1);
        });
      }
    } finally {
      releaseRef.fn?.();
      proxy.stop(true);
    }
  }, 45_000);

  test("with motion on, focus lands on the right row across Show in My Atoms, row menu Focus, and ⌥F", async () => {
    const p = page!;
    await p.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".sign-in, .home-title") !== null`)).toBe(true);
    if (await p.evaluate<boolean>(`document.querySelector(".sign-in") !== null`)) {
      await signIn(p, origin);
    }

    const waitTransitionDone = async () => {
      await p.until(`!document.documentElement.hasAttribute("data-move")`);
      await nextFrames(p, 2);
    };

    try {
      // 1 & 2. "Show in My Atoms" in Columns, List, Tiles, and Explorer -> Renovation row focused (never body, never wrong row).
      for (const view of ["columns", "list", "tiles", "explorer"] as const) {
        await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(renovationId)}, ${JSON.stringify(adaId)}]))`);
        await p.go(`${origin}/atoms/${renovationId}`);
        expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector('.view-switch-btn[data-view="${view}"]') !== null`)).toBe(true);
        const sel = `[data-tree-id="${renovationId}"], [data-list-id="${renovationId}"], [data-col-id="${renovationId}"], [role="option"][data-live-id="${renovationId}"]`;
        expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="${view}"]')`)).toBe(true);
        expect(await p.until(`document.querySelector('.view-switch-btn[data-view="${view}"]')?.getAttribute("aria-pressed") === "true" && document.querySelector(".focus-title-btn") !== null`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`)).toBe(true);
        expect(await p.until(`[...document.querySelectorAll('.atom-menu [role="menuitem"]')].some(e => e.textContent.trim() === "Show in My Atoms")`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent.trim() === "Show in My Atoms")`)).toBe(true);
        expect(await p.until(`document.querySelector(".side-bar") !== null && history.state?.chosen === ${JSON.stringify(renovationId)}`)).toBe(true);
        await waitTransitionDone();
        await expectFocus(
          p,
          `document.activeElement?.matches(${JSON.stringify(sel)}) === true`,
          { label: `Renovation row focused after Show in My Atoms in ${view} with motion on` },
        );
      }

      // 3. Row menu Focus in Columns (with Renovation chosen) -> first row inside Renovation focused (never body).
      await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
      await p.go(`${origin}/atoms`);
      expect(await p.until(`document.querySelector('.view-switch-btn[data-view="columns"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-col-id="${renovationId}"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-col-id="${renovationId}"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-col-id="${renovationId}"]')?.classList.contains("selected") === true`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-col-id="${renovationId}"]')?.closest(".col-row-wrap")?.querySelector(".row-dots-btn")`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-action="focus"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-action="focus"]')`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)}`)).toBe(true);
      await waitTransitionDone();
      await expectFocus(
        p,
        `document.activeElement?.hasAttribute("data-col-id") === true && document.activeElement?.getAttribute("data-col-id") !== ${JSON.stringify(renovationId)}`,
        { label: "first row inside Renovation focused after row menu Focus in Columns with motion on" },
      );

      // 4. ⌥F with folder chosen in Columns (macOS) -> first row inside Renovation focused (never body).
      if (process.platform === "darwin") {
        await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
        await p.go(`${origin}/atoms`);
        expect(await p.until(`document.querySelector('[data-col-id="${renovationId}"]') !== null`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector('[data-col-id="${renovationId}"]')`)).toBe(true);
        expect(await p.until(`document.querySelector('[data-col-id="${renovationId}"]')?.classList.contains("selected") === true`)).toBe(true);
        await pressKey(p, "f", "KeyF", 70, 1);
        expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)}`)).toBe(true);
        await waitTransitionDone();
        await expectFocus(
          p,
          `document.activeElement?.hasAttribute("data-col-id") === true && document.activeElement?.getAttribute("data-col-id") !== ${JSON.stringify(renovationId)}`,
          { label: "first row inside Renovation focused after Alt/Opt+F in Columns with motion on" },
        );

        // ⌥F with Renovation chosen in List while standing in My Atoms enters Focus on Renovation (not My Atoms).
        await p.evaluate(`sessionStorage.removeItem("atom.focus")`);
        await p.go(`${origin}/atoms`);
        expect(await p.until(`document.querySelector('.view-switch-btn[data-view="list"]') !== null`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
        expect(await p.until(`document.querySelector('[data-list-id="${renovationId}"]') !== null`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector('[data-list-id="${renovationId}"]')`)).toBe(true);
        expect(await p.until(`document.querySelector('[data-list-id="${renovationId}"]')?.getAttribute("aria-selected") === "true"`)).toBe(true);
        await pressKey(p, "f", "KeyF", 70, 1);
        expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && location.pathname === ${JSON.stringify(`/atoms/${renovationId}`)}`)).toBe(true);
        await waitTransitionDone();
        expect(await p.evaluate<string>(`document.querySelector("h1.focus-title")?.textContent?.trim() ?? ""`)).toBe("Renovation");
      }

      // 5. List in Renovation -> open Plan.md -> enter Focus via Focus button -> Leave Focus -> history.back() -> Plan.md row focused.
      await p.evaluate(`sessionStorage.removeItem("atom.focus"); history.replaceState({}, "", "/");`);
      await p.go(`${origin}/atoms/${renovationId}`);
      expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector('.view-switch-btn[data-view="list"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-list-id="${planFileId}"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-list-id="${planFileId}"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-list-id="${planFileId}"]')?.getAttribute("aria-selected") === "true" && history.state?.chosen === ${JSON.stringify(planFileId)}`)).toBe(true);
      await p.evaluate(`document.querySelector('[data-list-id="${planFileId}"]')?.focus()`);
      await expectFocus(p, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(planFileId)}`, { label: "Plan.md row focused before Enter" });
      await pressKey(p, "Enter", "Enter", 13);
      expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null && document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await waitTransitionDone();

      await expectFocus(p, `document.activeElement?.matches(".focus-title-btn") === true`, { label: "the title focused after Focus is pressed with a file open" });

      // Verify computed view-transition-name during data-move="focus".
      const vtNames = await p.evaluate<{ frame: string; topBar: string }>(`(() => {
        document.documentElement.dataset.move = "focus";
        try {
          const host = document.querySelector(".frame-host");
          const bar = document.querySelector(".focus-sheet .top-bar");
          return {
            frame: host ? getComputedStyle(host).viewTransitionName : "",
            topBar: bar ? getComputedStyle(bar).viewTransitionName : "",
          };
        } finally {
          delete document.documentElement.dataset.move;
        }
      })()`);
      expect(vtNames).toEqual({ frame: "focus-frame", topBar: "none" });

      expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector(".side-bar") !== null`)).toBe(true);
      await waitTransitionDone();
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector('[data-list-id="${planFileId}"]') !== null && !history.state?.open`)).toBe(true);
      await waitTransitionDone();
      await expectFocus(
        p,
        `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(planFileId)}`,
        { label: "Plan.md row focused after Back from leaving Focus" },
      );

      // 6. With a file open, leaving Focus by a new step (after a reload there is no step to go back to) focuses the title too.
      await pressKey(p, "Enter", "Enter", 13);
      expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null && document.querySelector(".atoms-bar-actions .button.quiet") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await waitTransitionDone();
      await p.evaluate(`window.__beforeReload = true; location.reload()`);
      expect(await p.until(`window.__beforeReload === undefined && document.querySelector(".focus-desk.focus-on .focus-leave") !== null && document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".focus-leave")`)).toBe(true);
      expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector(".side-bar") !== null`)).toBe(true);
      await waitTransitionDone();
      await expectFocus(p, `document.activeElement?.matches("h1, h1 *") === true`, { label: "the title focused after leaving Focus by a new step with a file open" });
    } finally {
      await p.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
    }
  }, 60_000);
});

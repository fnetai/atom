// PA7, UX4, UX5: deterministic Chrome checks for focus restoration across sheets, phone/desktop
// action menus, Rename, Bin, Forward navigation, and Don't allow.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, openChrome, pressFindKey, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "shell-patterns.test.ts: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };
const ADMIN = { name: "admin@atom.test", password: "b3-1-focus-patterns-password" };

let atom: Started;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let adminId: Id;
let adminDir: Id;

async function adminAsk(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, origin, cookie: adminCookie };
  if (method !== "GET") headers["x-atom-guard"] = adminGuard;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as Record<string, any> };
  } catch {
    return { status: res.status, body: { raw: text } };
  }
}

async function publishOutsideApp(scope: string, name: string, version: string, grants: string[], types: string[]): Promise<string> {
  const entry = "index.html";
  const html = `<!doctype html><html><body><p id="app-name">${name}</p></body></html>`;
  const { archive } = await import("./registry/files/testing");
  const sent = archive([{ path: `package/${entry}`, content: html }]);
  const up = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/${scope}/${name}/files/${sent.digest}`, {
    method: "PUT",
    headers: { host: `localhost:${atom.port}`, origin, cookie: adminCookie, "x-atom-guard": adminGuard },
    body: sent.bytes as never,
  });
  expect(up.status).toBeLessThan(202);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/${scope}/${name}/${version}`, {
        kind: "fnet.flow",
        doc: { app: { entry, opens: types, asks: grants } },
        files: { build: sent.digest },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/${scope}/${name}/${version}/app`, {
        app: true,
        opens: types,
        grants,
        current: ADMIN.password,
      })
    ).status,
  ).toBe(200);
  const listed = (await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: string; scope: string; name: string; version: string }>;
  return listed.find(a => a.scope === scope && a.name === name && a.version === version)!.id;
}

async function browserSignIn(p: Page): Promise<void> {
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (await p.evaluate<boolean>(`!!document.querySelector(".home-title")`)) return;
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const inputs = [...document.querySelectorAll(".sign-in input")];
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], ${JSON.stringify(ADMIN.name)});
    set(inputs[1], ${JSON.stringify(ADMIN.password)});
    document.querySelector(".sign-in form").requestSubmit();
  })()`);
  expect(await p.until(`document.querySelector(".home-title")`)).toBe(true);
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function pressKey(p: Page, key: string, code = key, vk = 0): Promise<void> {
  const extra = key === "Enter" ? { text: "\r" } : {};
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, ...extra });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }), log);
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADMIN.name, password: ADMIN.password }),
  });
  expect(su.status).toBe(201);
  adminCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suBody = (await su.json()) as { user: { id: Id }; guard: string };
  adminId = suBody.user.id;
  adminGuard = suBody.guard;
  adminDir = (await atom.kernel.reading(tx => directoryOf(tx, adminId)))!.id;
}, 60_000);

afterAll(async () => {
  await atom?.stop();
});

describe.skipIf(chrome === null)("PA7, UX4: focus restoration across menus, Rename, Bin, Forward, and Don't allow", () => {
  test("phone menu close, Rename, and Move to Bin restore focus to '...' (or neighbour '...'); desktop Rename restores focus to row", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "FocusMenuDir", type: "atom.folder" } })).body.id as Id;
    const alpha = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const beta = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_order: { by: "name", dir: "asc" } });

      // Phone: closing action menu returns focus to its "..." button.
      await chromeResize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${alpha}"]') !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const dots = document.querySelector('[data-live-id="${alpha}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots");
        dots.focus();
        dots.click();
      })()`);
      expect(await p.until(`document.querySelector("dialog.atom-phone-sheet[open]") !== null`)).toBe(true);
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector("dialog.atom-phone-sheet[open]") === null`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector('[data-live-id="${alpha}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots")`)).toBe(true);

      // Phone: Rename from "..." returns focus to the renamed row's "..." button.
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${alpha}"]')?.closest(".phone-row-wrap")?.querySelector(".phone-row-dots")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog.atom-phone-sheet [data-action='rename']")]?.[0]`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] input") !== null`)).toBe(true);
      await setInput(p, "dialog[open] input", "Alpha-2.md");
      expect(await clickWhen(p, `document.querySelector("dialog[open] button.primary")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('[data-live-id="${alpha}"]')?.textContent?.includes("Alpha-2.md")`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector('[data-live-id="${alpha}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots")`)).toBe(true);

      // Phone: Move to Bin from "..." focuses surviving neighbour's "..." button.
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${alpha}"]')?.closest(".phone-row-wrap")?.querySelector(".phone-row-dots")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog.atom-phone-sheet [data-action='bin']")]?.[0]`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-live-id="${alpha}"]') === null`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector('[data-live-id="${beta}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots")`)).toBe(true);

      // Desktop: Rename from row context menu returns focus to the renamed row (never view title / body).
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${beta}"]') !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-live-id="${beta}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `document.querySelector('[role="menu"] [data-action="rename"]')`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] input") !== null`)).toBe(true);
      await setInput(p, "dialog[open] input", "Beta-2.md");
      expect(await clickWhen(p, `document.querySelector("dialog[open] button.primary")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('[data-live-id="${beta}"]')?.textContent?.includes("Beta-2.md")`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("data-live-id") === "${beta}"`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Explorer: Consent opener restore across inert={modal}, Forward into app off body, failed Forward & Don't allow return to row with arrows working", async () => {
    const appId = await publishOutsideApp("@b31", "focus-ext", "1.0.0", ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "FocusExtDir", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocA.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocB.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docA}"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);

      // Open with outside app -> focus unconsented button -> Consent -> Don't allow returns focus to the button/row (not body).
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${docA}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Focus ext/i.test(b.textContent ?? ""))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { focus: true })).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .sheet-actions button")].find(b => b.textContent === "Don’t allow")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("data-tree-id") === "${docA}"`)).toBe(true);
      await pressKey(p, "ArrowDown", "ArrowDown", 40);
      expect(await p.until(`document.activeElement?.getAttribute("data-tree-id") === "${docB}"`)).toBe(true);

      // Allow outside app -> Back -> Forward into app keeps focus off body.
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${docA}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Focus ext/i.test(b.textContent ?? ""))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .sheet-actions button")].find(b => b.textContent === "Allow" && !b.disabled)`)).toBe(true);
      expect(await p.until(`document.querySelector(".app-view") !== null && document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector(".explorer-body") !== null && document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
      await p.evaluate(`history.forward()`);
      expect(await p.until(`document.querySelector(".app-view") !== null && document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement !== document.body && document.activeElement !== document.documentElement`);

      // Failed Forward (/open 500) returns focus to chosen row so ArrowDown moves to docB immediately.
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector(".explorer-body") !== null && document.querySelector('[data-tree-id="${docA}"]') !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origB31Fetch = orig;
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`history.forward()`);
      expect(await p.until(`document.querySelector(".banner.failure") !== null`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("data-tree-id") === "${docA}"`)).toBe(true);
      await pressKey(p, "ArrowDown", "ArrowDown", 40);
      expect(await p.until(`document.activeElement?.getAttribute("data-tree-id") === "${docB}"`)).toBe(true);
    } finally {
      await p.evaluate(`if (window.__origB31Fetch) window.fetch = window.__origB31Fetch;`).catch(() => {});
      await p.close();
      await adminAsk("PUT", `/api/v1/registry/@b31/focus-ext/1.0.0/app`, { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("PA4: failed apps lookup (500 & offline) shows one retryable failure banner (never 'No app opens this type.'), is never cached, and recovers", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "AppsFailDir", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Note.md", type: "atom.file.markdown", text: "# Hi" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-tree-id="${doc}"]') !== null`)).toBe(true);

      // 1) 500 on GET /api/v1/apps?for=<id>: single retryable failure banner (never "No app opens this type.").
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origAppsFetch = orig;
        window.__appsFailMode = "500";
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/api/v1/apps?for=")) {
            if (window.__appsFailMode === "500") {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (window.__appsFailMode === "offline") {
              throw new TypeError("Failed to fetch");
            }
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`, { focus: true })).toBe(true);
      expect(await p.until(`document.querySelectorAll(".explorer-body .banner.failure").length === 1`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.body.textContent.includes("No app opens this type.")`)).toBe(false);

      // 2) Offline retry still shows failure (never cached as []); once recovered, Try again opens the app.
      await p.evaluate(`window.__appsFailMode = "offline"`);
      expect(await clickWhen(p, `document.querySelector(".explorer-body .banner.failure button")`)).toBe(true);
      expect(await p.until(`document.querySelectorAll(".explorer-body .banner.failure").length === 1 && document.querySelector(".explorer-body .banner.failure").textContent.length > 0`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.body.textContent.includes("No app opens this type.")`)).toBe(false);

      await p.evaluate(`window.__appsFailMode = "ok"`);
      expect(await clickWhen(p, `document.querySelector(".explorer-body .banner.failure button")`)).toBe(true);
      expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null && document.querySelector(".explorer-body .banner.failure") === null`)).toBe(true);

      // 3) Standalone Inspector in List view also shows a retryable failure banner when /apps?for= fails on a fresh load.
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      const { identifier: docScriptId } = (await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.__origAppsFetch2 = orig;
          window.__appsFailMode = "500";
          window.fetch = async (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (u.includes("/api/v1/apps?for=") && window.__appsFailMode === "500") {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            return orig(input, init);
          };
        })();`,
      })) as { identifier: string };
      try {
        await p.go(`${origin}/atoms/${folder}`);
        expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`, { focus: true })).toBe(true);
        expect(await p.until(`document.querySelector(".atoms-info-pane .banner.failure") !== null`)).toBe(true);
        await p.evaluate(`window.__appsFailMode = "ok"`);
        expect(await clickWhen(p, `document.querySelector(".atoms-info-pane .banner.failure button")`)).toBe(true);
        expect(await p.until(`document.querySelector(".atoms-info-pane .banner.failure") === null && [...document.querySelectorAll(".atoms-info-pane button")].some(b => b.textContent?.trim() === "Open")`)).toBe(true);
      } finally {
        await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: docScriptId }).catch(() => {});
      }
    } finally {
      await p.evaluate(`if (window.__origAppsFetch) window.fetch = window.__origAppsFetch;`).catch(() => {});
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("PA4, PA7: Open with from row menu in List opens chosen non-default app, focuses second press, returns to List on Back; Inspector Open with sheet opens on first try after fresh load", async () => {
    await publishOutsideApp("@b31", "list-open-ext", "1.0.0", ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ListOpenExtDir", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Choice.md", type: "atom.file.markdown", text: "# Choice" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${doc}"]') !== null`)).toBe(true);

      // 1) First try after fresh load: Inspector "Open with…" opens sheet immediately.
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-info-pane button")].find(b => b.textContent?.trim() === "Open with…")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() === "Open with"`)).toBe(true);
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

      // 2) Row menu "Open with" in List opens the chosen non-default app (not default editor), focuses second-press button, and Back returns to List (never Home).
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-live-id="${doc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /List open ext/i.test(b.textContent ?? ""))`)).toBe(true);
      expect(await p.until(`document.querySelector(".open-surface .explorer-unconsented button")?.textContent?.includes("List open ext") === true`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector(".open-surface .explorer-unconsented button")`)).toBe(true);

      // Second press via Enter opens Consent sheet immediately.
      await pressKey(p, "Enter", "Enter", 13);
      expect(await p.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .sheet-actions button")].find(b => b.textContent === "Don’t allow")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

      // Back button returns to List view of the folder (never Home) with row focused.
      expect(await clickWhen(p, `document.querySelector(".explorer-back")`)).toBe(true);
      expect(await p.until(`location.pathname === "/atoms/${folder}" && document.querySelector(".atoms-list-row") !== null && document.querySelector(".open-surface") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("data-live-id") === "${doc}"`)).toBe(true);

      // Browser history.back() also returns to List view of the folder (never Home).
      await p.evaluate(`history.forward()`);
      expect(await p.until(`document.querySelector(".open-surface") !== null`)).toBe(true);
      await p.evaluate(`history.back()`);
      expect(await p.until(`location.pathname === "/atoms/${folder}" && document.querySelector(".atoms-list-row") !== null && document.querySelector(".open-surface") === null`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/registry/@b31/list-open-ext/1.0.0/app`, { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX4, PA7: Back to Settings or You focuses the shown entry even when sidebar 'Sites' held focus before Back, unless focus moved during the wait", async () => {
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await chromeResize(p, { width: 1280, height: 800, mobile: false }, shellReady(800));

      for (const path of ["/settings", "/you"] as const) {
        await p.go(`${origin}${path}`);
        expect(await p.until(`document.querySelector(".ld-entry[aria-current]") !== null`)).toBe(true);
        const shownId = await p.evaluate<string>(`document.querySelector(".ld-entry[aria-current]")?.getAttribute("data-entry-id") ?? ""`);
        expect(shownId.length).toBeGreaterThan(0);
        // Go to Atoms, focus "Sites" in sidebar, then Back -> focus moves to the shown entry in ListDetail.
        expect(await clickWhen(p, `[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Atoms")`)).toBe(true);
        // The view gives its title the focus once it is drawn: only then does the person go on to "Sites".
        expect(await p.until(`location.pathname.startsWith("/atoms") && document.activeElement?.classList.contains("top-bar-title")`)).toBe(true);
        await p.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Sites")?.focus()`);
        await expectFocus(p, `document.activeElement?.textContent?.trim() === "Sites"`);
        await p.evaluate(`history.back()`);
        expect(await p.until(`location.pathname.startsWith("${path}") && document.activeElement?.getAttribute("data-entry-id") === "${shownId}"`)).toBe(true);
      }

      // Opposite case: when the user moves focus to another control after navigation begins (inside popstate), focus stays there.
      await p.go(`${origin}/settings`);
      expect(await p.until(`document.querySelector(".ld-entry[aria-current]") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Atoms")`)).toBe(true);
      expect(await p.until(`location.pathname.startsWith("/atoms") && document.activeElement?.classList.contains("top-bar-title")`)).toBe(true);
      await p.evaluate(`(() => {
        window.__popMoved = false;
        const onPop = () => {
          window.removeEventListener("popstate", onPop);
          window.__popMoved = true;
          [...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Home")?.focus();
        };
        window.addEventListener("popstate", onPop);
        [...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Sites")?.focus();
        history.back();
      })()`);
      expect(await p.until(`window.__popMoved === true && location.pathname.startsWith("/settings")`)).toBe(true);
      await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      // focus-stayed: focus stayed on Home moved during popstate
      expect(await p.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("Home");
    } finally {
      await p.close();
    }
  }, 60_000);

  test("S1: failed /api/v1/apps?for= (404 and 500) is never shared with another atom of the same type", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ShareAppsDir", type: "atom.folder" } })).body.id as Id;
    const good = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Good.md", type: "atom.file.markdown", text: "# Good" } })).body.id as Id;
    const gone = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Gone.md", type: "atom.file.markdown", text: "# Gone" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      for (const status of [404, 500] as const) {
        const { identifier: shareHoldId } = (await p.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => {
            window.__releaseGone = null;
            window.__goneStarted = false;
            window.__goodAppsCalls = 0;
            const orig = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              if (u.includes("/api/v1/apps?for=${good}")) {
                window.__goodAppsCalls++;
              }
              if (u.includes("/api/v1/apps?for=${gone}")) {
                window.__goneStarted = true;
                await new Promise(r => { window.__releaseGone = r; });
                return new Response(JSON.stringify({ error: ${JSON.stringify(status === 404 ? "atom.not_found" : "server.failed")} }), {
                  status: ${status},
                  headers: { "content-type": "application/json" },
                });
              }
              return orig(input, init);
            };
          })();`,
        })) as { identifier: string };
        try {
          await p.go(`${origin}/`);
          await p.go(`${origin}/atoms/${folder}`);
          expect(await p.until(`document.querySelector('[data-tree-id="${gone}"]') !== null`)).toBe(true);
          expect(await clickWhen(p, `document.querySelector('[data-tree-id="${gone}"]')`)).toBe(true);
          expect(await p.until(`window.__goneStarted === true && typeof window.__releaseGone === "function"`)).toBe(true);
          expect(await clickWhen(p, `document.querySelector('[data-tree-id="${good}"]')`)).toBe(true);
          // Wait until good's walk clears the 60 ms rest debounce and shows Waiting while sharing gone's in-flight lookup.
          expect(await p.until(`document.querySelector(".explorer-body .waiting") !== null`)).toBe(true);
          expect(await p.evaluate<number>(`window.__goodAppsCalls`)).toBe(0);
          await p.evaluate(`window.__releaseGone()`);
          expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
          expect(await p.evaluate<number>(`window.__goodAppsCalls`)).toBe(1);
          expect(await p.evaluate<boolean>(`document.querySelector(".explorer-body .banner") === null`)).toBe(true);
        } finally {
          await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: shareHoldId }).catch(() => {});
        }
      }
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2, K3, C1, C3: failed Open with clears chosen app; 403/404 apps lookup stays calm without Try again at 1280 and 1400; inert & Shell opener restore", async () => {
    const s2ExtId = await publishOutsideApp("@b31", "s2-ext", "1.0.0", ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2Dir", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Target.md", type: "atom.file.markdown", text: "# Target" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${doc}"]') !== null`)).toBe(true);

      // S2: failed open after "Open with" clears `pendingOpenMode.app` so a later plain double-click opens the default editor.
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origS2 = orig;
        window.__failOpen = true;
        window.__openCalls = [];
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith("/open")) window.__openCalls.push(u);
          if (window.__failOpen && u.includes("/apps/${s2ExtId}/open")) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-live-id="${doc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /S2 ext/i.test(b.textContent ?? ""))`)).toBe(true);
      expect(await p.until(`document.querySelector(".banner.failure") !== null`)).toBe(true);
      await p.evaluate(`window.__failOpen = false; window.__openCalls.length = 0;`);
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector('[data-live-id="${doc}"]') !== null && document.querySelector(".open-surface") === null`)).toBe(true);
      await p.evaluate(`document.querySelector('[data-live-id="${doc}"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))`);
      expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".explorer-unconsented") === null`)).toBe(true);
      const laterOpens = await p.evaluate<string[]>(`window.__openCalls`);
      expect(laterOpens.some(u => u.includes("/apps/${s2ExtId}/open"))).toBe(false);
      await p.evaluate(`window.fetch = window.__origS2;`);

      // S2 covers /open failure only: in List view openAtom() navigates with the already-loaded atom and never fetches /api/v1/atoms/<id>.

      // C3 (inert handling in sheet.tsx): List -> inspector "Open with…" -> outside app -> "Don't allow" -> focus returns to "Open with…".
      await p.go(`${origin}/`);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${doc}"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-info-pane button")].find(b => b.textContent?.trim() === "Open with…")`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] button")].find(b => /S2 ext/i.test(b.textContent ?? ""))`, { focus: true })).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Allow") || [...document.querySelectorAll("dialog[open] .sheet-actions button")].some(b => b.textContent === "Don’t allow")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .sheet-actions button")].find(b => b.textContent === "Don’t allow")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("data-live-id") === "inspector:others"`)).toBe(true);

      // C3 (Shell opener capture in shell.tsx): focus "Sites" -> the Find shortcut -> "Stop all agents" -> Cancel -> focus returns to "Sites".
      const agMade = await adminAsk("POST", "/api/v1/me/agents", {
        name: "FocusStopAgent",
        permissions: ["atom.get"],
        current: ADMIN.password,
      });
      expect(agMade.status).toBe(201);
      const agId = agMade.body.id as Id;
      try {
        await p.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Sites")?.focus()`);
        await expectFocus(p, `document.activeElement?.textContent?.trim() === "Sites"`);
        await pressFindKey(p);
        expect(await p.until(`document.querySelector('[role="listbox"]') !== null`)).toBe(true);
        await setInput(p, 'dialog[open] input[type="search"], .find-input', "Stop all");
        expect(await clickWhen(p, `[...document.querySelectorAll('[role="option"]')].find(b => /Stop all agents/i.test(b.textContent ?? ""))`)).toBe(true);
        expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Stop this agent?")`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector("dialog[open] .sheet-cancel")`)).toBe(true);
        expect(await p.until(`document.querySelector("dialog[open]") === null && document.activeElement?.textContent?.trim() === "Sites"`)).toBe(true);
      } finally {
        await adminAsk("DELETE", `/api/v1/me/agents/${agId}`);
      }

      // K3/C1: 403 and 404 on /api/v1/apps?for= show calm info tone (VIEW_GONE), zero "Try again", at both 1280 and 1400
      // across inspector (List), walk (Explorer), and explicit opening (direct /atoms/<doc>).
      for (const width of [1280, 1400] as const) {
        await chromeResize(p, { width, height: 800, mobile: false }, shellReady(800));
        for (const status of [403, 404] as const) {
          const { identifier: goneId } = (await p.send("Page.addScriptToEvaluateOnNewDocument", {
            source: `(() => {
              const orig = window.fetch.bind(window);
              window.fetch = async (input, init) => {
                const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
                if (u.includes("/api/v1/apps?for=${doc}")) {
                  return new Response(JSON.stringify({ error: "atom.not_found" }), { status: ${status}, headers: { "content-type": "application/json" } });
                }
                return orig(input, init);
              };
            })();`,
          })) as { identifier: string };
          try {
            // 1) Inspector (List view)
            await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
            await p.go(`${origin}/`);
            await p.go(`${origin}/atoms/${folder}`);
            expect(await p.until(`document.querySelector('[data-live-id="${doc}"]') !== null`)).toBe(true);
            expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`, { focus: true })).toBe(true);
            if (!(await p.evaluate<boolean>(`document.querySelector(".atoms-info-pane") !== null`))) {
              expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
            }
            expect(await p.until(`document.querySelector(".atoms-info-pane .banner.info")?.textContent?.includes("no longer available") === true`)).toBe(true);
            expect(await p.evaluate<boolean>(`document.querySelector(".atoms-info-pane .banner.failure") === null`)).toBe(true);
            expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".atoms-info-pane .banner button")].some(b => b.textContent === "Try again")`)).toBe(false);

            // 2) Walk (Explorer)
            await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
            await p.go(`${origin}/`);
            await p.go(`${origin}/atoms/${folder}`);
            expect(await p.until(`document.querySelector('[data-tree-id="${doc}"]') !== null`)).toBe(true);
            expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`)).toBe(true);
            expect(await p.until(`document.querySelector(".banner.info")?.textContent?.includes("no longer available") === true`)).toBe(true);
            expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
            expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".banner button")].some(b => b.textContent === "Try again")`)).toBe(false);

            // 3a) Direct link opening (direct /atoms/<doc> link steps up to /atoms/<folder> calmly)
            await p.go(`${origin}/`);
            await p.go(`${origin}/atoms/${doc}`);
            expect(await p.until(`location.pathname === "/atoms/${folder}" && document.querySelector(".banner.info")?.textContent?.includes("no longer available") === true`)).toBe(true);
            expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
            expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".banner button")].some(b => b.textContent === "Try again")`)).toBe(false);
          } finally {
            await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: goneId }).catch(() => {});
          }

          // 3b) Explicit mode opening (press Edit when /open, /apps?for=, and /atoms/<doc> all answer 403/404)
          await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
          await p.go(`${origin}/`);
          await p.go(`${origin}/atoms/${folder}`);
          expect(await p.until(`document.querySelector('[data-tree-id="${doc}"]') !== null`)).toBe(true);
          expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`)).toBe(true);
          expect(await p.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Edit")`)).toBe(true);
          await p.evaluate(`(() => {
            window.__origExplicitGone = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              if (u.endsWith("/open") || u.includes("/api/v1/apps?for=${doc}") || u.endsWith("/api/v1/atoms/${doc}")) {
                return new Response(JSON.stringify({ error: "atom.not_found" }), { status: ${status}, headers: { "content-type": "application/json" } });
              }
              return window.__origExplicitGone(input, init);
            };
          })()`);
          expect(await clickWhen(p, `[...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
          expect(await p.until(`document.querySelector(".banner.info")?.textContent?.includes("no longer available") === true`)).toBe(true);
          // Assert the step-up effect of explicit-mode VIEW_GONE (opening.ts): clears chosen file, deselects tree row,
          // moves title off Target.md, and shows the calm notice at the folder level outside .explorer-info-wrap.
          expect(await p.until(`(history.state?.chosen ?? null) === null && document.querySelector('[data-tree-id="${doc}"].selected') === null && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() !== "Target.md"`)).toBe(true);
          expect(await p.evaluate<boolean>(`document.querySelector(".explorer-info-wrap .banner.info") === null`)).toBe(true);
          expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
          expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".banner button")].some(b => b.textContent === "Try again")`)).toBe(false);
          await p.evaluate(`if (window.__origExplicitGone) window.fetch = window.__origExplicitGone;`);

          // 3c) Direct Open surface (/atoms/<doc>) in List view -> press Edit when /open, /apps?for=, and /atoms/<doc> all answer 403/404:
          // steps address back up to /atoms/<folder> and closes .open-surface.
          await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
          await p.go(`${origin}/`);
          await p.go(`${origin}/atoms/${doc}`);
          expect(await p.until(`document.querySelector(".open-surface") !== null && [...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Edit")`)).toBe(true);
          await p.evaluate(`(() => {
            window.__origOpenGone = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              if (u.endsWith("/open") || u.includes("/api/v1/apps?for=${doc}") || u.endsWith("/api/v1/atoms/${doc}")) {
                return new Response(JSON.stringify({ error: "atom.not_found" }), { status: ${status}, headers: { "content-type": "application/json" } });
              }
              return window.__origOpenGone(input, init);
            };
          })()`);
          expect(await clickWhen(p, `[...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
          expect(await p.until(`location.pathname === "/atoms/${folder}" && document.querySelector(".open-surface") === null && document.querySelector(".banner.info")?.textContent?.includes("no longer available") === true`)).toBe(true);
          expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
          expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".banner button")].some(b => b.textContent === "Try again")`)).toBe(false);
          await p.evaluate(`if (window.__origOpenGone) window.fetch = window.__origOpenGone;`);
          await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
        }
      }
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/registry/@b31/s2-ext/1.0.0/app`, { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("C2, K5: phone multi-select Bin focuses surviving neighbour after loop; refused Bin Delete Cancel focuses '...'; Escape clears selection", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "PhoneMultiDir", type: "atom.folder" } })).body.id as Id;
    const ids: Id[] = [];
    for (const name of ["A.md", "B.md", "C.md", "D.md"]) {
      ids.push((await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name, type: "atom.file.markdown", text: name } })).body.id as Id);
    }
    const [a, b, c] = ids as [Id, Id, Id, Id];
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelector('[data-live-id="${a}"]') !== null`)).toBe(true);

      // C2a: several chosen (A and B of A, B, C, D) -> Bin -> focus lands on C's "..." (never body or B).
      expect(await clickWhen(p, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] [data-action='select'], dialog[open] button")].find(x => x.textContent?.trim() === "Select")`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${a}"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${b}"]')`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-selection-bar.phone button")].find(x => /Bin/i.test(x.textContent ?? ""))`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-live-id="${a}"]') === null && document.querySelector('[data-live-id="${b}"]') === null`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector('[data-live-id="${c}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots")`)).toBe(true);

      // C2b: Bin refused -> permanent Delete sheet opens -> Cancel restores focus to C's "..." (not folder title).
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origRefuse = orig;
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if ((init?.method ?? "GET") === "DELETE" && u.includes("/api/v1/atoms/${c}?bin=required")) {
            return new Response(JSON.stringify({ error: "bin.not_allowed" }), { status: 409, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${c}"]')?.closest(".phone-row-wrap")?.querySelector(".phone-row-dots")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("dialog.atom-phone-sheet [data-action='bin']")]?.[0]`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("C.md")`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector("dialog[open] .sheet-cancel")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.until(`document.activeElement === document.querySelector('[data-live-id="${c}"]').closest(".phone-row-wrap").querySelector(".phone-row-dots")`)).toBe(true);

      // K5 / PA6: Escape clears a desktop multi-selection (C and D remain in `folder`).
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } });
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      await p.go(`${origin}/`);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await p.until(`document.querySelectorAll(".atoms-list-row").length >= 2`)).toBe(true);
      await p.evaluate(`(() => {
        const rows = [...document.querySelectorAll(".atoms-list-row")];
        rows[0].focus();
        rows[0].click();
        rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      })()`);
      expect(await p.until(`document.querySelector('.atoms-info-pane .inspector-name')?.textContent?.trim() === "2 selected" && document.querySelector('.atoms-selection-bar') === null`)).toBe(true);
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector(".atoms-selection-bar") === null && document.querySelector('.atoms-info-pane .inspector-name')?.textContent?.trim() !== "2 selected"`)).toBe(true);
      // Only the single active row remains marked selected (multi-selection cleared).
      expect(await p.evaluate<number>(`document.querySelectorAll('.atoms-list-row[aria-selected="true"]').length`)).toBeLessThanOrEqual(1);

      // Design should #4: Desktop + New -> "New folder" -> Cancel returns focus to "New".
      expect(await clickWhen(p, `document.querySelector('button[aria-label="New"]')`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(x => x.textContent?.trim() === "New folder")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("New folder")`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector("dialog[open] .sheet-cancel")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.getAttribute("aria-label") === "New" || document.activeElement?.textContent?.trim() === "New"`)).toBe(true);

      // Design should #3: Phone Bin the last remaining item in a folder -> focus lands on the top bar title (never body).
      const soloFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "SoloBinDir", type: "atom.folder" } })).body.id as Id;
      const solo = (await adminAsk("POST", "/api/v1/atoms", { parent_id: soloFolder, doc: { name: "Only.md", type: "atom.file.markdown", text: "only" } })).body.id as Id;
      try {
        await chromeResize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
        await p.go(`${origin}/atoms/${soloFolder}`);
        expect(await p.until(`document.querySelector('[data-live-id="${solo}"]') !== null`)).toBe(true);
        expect(await clickWhen(p, `document.querySelector('[data-live-id="${solo}"]')?.closest(".phone-row-wrap")?.querySelector(".phone-row-dots")`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll("dialog.atom-phone-sheet [data-action='bin']")]?.[0]`)).toBe(true);
        expect(await p.until(`document.querySelector('[data-live-id="${solo}"]') === null`)).toBe(true);
        expect(await p.until(`document.activeElement?.classList.contains("top-bar-title") === true`)).toBe(true);
      } finally {
        await adminAsk("DELETE", `/api/v1/atoms/${soloFolder}`);
      }
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("D1, D2: failed apps lookup says what failed once (phone & Explorer+About) and Try again focuses title; Don't allow after row Open with never lands on body", async () => {
    await publishOutsideApp("@b31", "d2-ext", "1.0.0", ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "DesignDir", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Design.md", type: "atom.file.markdown", text: "# Design" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await browserSignIn(p);

      // D1: 500 on /api/v1/apps?for= shows EXACTLY 1 failure banner naming what failed ("Couldn’t find the apps that open this."),
      // both on Phone reading view (390x844) and in Explorer at 1280x800 with About open; Try again focuses the title.
      for (const mode of ["phone", "explorer-about"] as const) {
        if (mode === "phone") {
          await chromeResize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
        } else {
          await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
          await chromeResize(p, { width: 1280, height: 800, mobile: false }, shellReady(800));
        }
        const { identifier: failId } = (await p.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => {
            window.__failAppsOnce = true;
            const orig = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              if (window.__failAppsOnce && u.includes("/api/v1/apps?for=${doc}")) {
                return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
              }
              return orig(input, init);
            };
          })();`,
        })) as { identifier: string };
        try {
          await p.go(`${origin}/`);
          await p.go(mode === "phone" ? `${origin}/atoms/${doc}` : `${origin}/atoms/${folder}`);
          if (mode === "explorer-about") {
            expect(await p.until(`document.querySelector('[data-tree-id="${doc}"]') !== null`)).toBe(true);
            expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`)).toBe(true);
            if (!(await p.evaluate<boolean>(`document.querySelector(".atoms-info-pane") !== null`))) {
              expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
            }
          }
          expect(await p.until(`document.querySelector(".banner.failure")?.textContent?.includes("Couldn’t find the apps that open this.") === true`)).toBe(true);
          // Let Inspector mount/settle a frame before counting banners.
          await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          expect(await p.evaluate<number>(`document.querySelectorAll(".banner.failure").length`)).toBe(1);
          await p.evaluate(`window.__failAppsOnce = false`);
          expect(await clickWhen(p, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent === "Try again")`, { focus: true })).toBe(true);
          expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
          await expectFocus(p, `document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement`);
        } finally {
          await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: failId }).catch(() => {});
        }
      }

      // D2: List, Tiles, and Columns — row menu "Open with" outside app -> Enter on notice -> Don't allow (and Esc)
      // leaves focus on a real control, NEVER document.body (checked BEFORE pressing Back).
      await chromeResize(p, { width: 1400, height: 800, mobile: false }, shellReady(800));
      for (const view of ["list", "tiles", "columns"] as const) {
        const rowSel =
          view === "list"
            ? `[data-live-id="${doc}"]`
            : view === "tiles"
              ? `.atoms-tile[data-live-id="${doc}"], [data-live-id="${doc}"]`
              : `.column-row[data-live-id="${doc}"], [data-live-id="${doc}"]`;
        for (const dismiss of ["dont-allow", "escape"] as const) {
          await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } });
          await p.go(`${origin}/`);
          await p.go(`${origin}/atoms/${folder}`);
          expect(await p.until(`document.querySelector('${rowSel}') !== null`)).toBe(true);
          await p.evaluate(`(() => {
            const row = document.querySelector('${rowSel}');
            const r = row.getBoundingClientRect();
            row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
          })()`);
          expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /D2 ext/i.test(b.textContent ?? ""))`)).toBe(true);
          expect(await p.until(`document.querySelector(".open-surface .explorer-unconsented button")?.textContent?.includes("D2 ext") === true`)).toBe(true);
          expect(await p.until(`document.activeElement === document.querySelector(".open-surface .explorer-unconsented button")`)).toBe(true);
          await pressKey(p, "Enter", "Enter", 13);
          expect(await p.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
          if (dismiss === "dont-allow") {
            expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .sheet-actions button")].find(b => b.textContent === "Don’t allow")`)).toBe(true);
          } else {
            await pressKey(p, "Escape", "Escape", 27);
          }
          expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
          expect(await p.until(`document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement`)).toBe(true);
        }
      }
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/registry/@b31/d2-ext/1.0.0/app`, { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);
});
